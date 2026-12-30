import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const IS_WINDOWS = process.platform === "win32";

export function snapshotDir(rootDir) {
  if (!fs.existsSync(rootDir)) {
    return { exists: false, entries: {} };
  }
  const entries = {};

  function walk(currentDir, relPrefix) {
    const dirents = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of dirents) {
      const fullPath = path.join(currentDir, entry.name);
      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const stat = fs.lstatSync(fullPath);

      if (stat.isSymbolicLink()) {
        entries[relPosix] = {
          kind: "symlink",
          target: fs.readlinkSync(fullPath),
        };
      } else if (stat.isDirectory()) {
        const record = { kind: "dir" };
        if (!IS_WINDOWS) record.mode = stat.mode & 0o777;
        entries[relPosix] = record;
        walk(fullPath, relPosix);
      } else if (stat.isFile()) {
        const record = {
          kind: "file",
          bytes: fs.readFileSync(fullPath),
        };
        if (!IS_WINDOWS) record.mode = stat.mode & 0o777;
        entries[relPosix] = record;
      }
    }
  }

  walk(rootDir, "");
  return { exists: true, entries };
}

export function assertSnapshotsEqual(actual, expected, message) {
  assert.deepEqual(actual, expected, message);
}

function copyTree(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyTree(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

export function createFixtureSourceTree(baseDir, options = {}) {
  const {
    version = "0.1.0",
    omitDirs = [],
    extraFiles = {},
    removeRelPaths = [],
    boardCliScript = null,
    compact = false,
  } = options;

  const omitted = new Set(omitDirs);
  const sourceRoot = path.join(baseDir, `fixture-source-${version}`);
  fs.mkdirSync(sourceRoot, { recursive: true });

  fs.writeFileSync(
    path.join(sourceRoot, "package.json"),
    `${JSON.stringify({ name: "cli-harness", version, type: "module" }, null, 2)}\n`,
    "utf8",
  );

  const repoFolders = compact
    ? ["orchestrators", "policy"]
    : ["lib", "workers", "presets", "orchestrators", "policy", "skills"];
  for (const folder of repoFolders) {
    if (omitted.has(folder)) continue;
    copyTree(path.join(REPO_ROOT, folder), path.join(sourceRoot, folder));
  }

  if (compact) {
    if (!omitted.has("lib")) {
      fs.mkdirSync(path.join(sourceRoot, "lib"), { recursive: true });
      fs.writeFileSync(path.join(sourceRoot, "lib", "paths.mjs"), `export const v = "${version}";\n`, "utf8");
    }
    if (!omitted.has("workers")) {
      fs.mkdirSync(path.join(sourceRoot, "workers"), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, "workers", "codex.json"), path.join(sourceRoot, "workers", "codex.json"));
      fs.copyFileSync(path.join(REPO_ROOT, "workers", "claude.json"), path.join(sourceRoot, "workers", "claude.json"));
    }
    if (!omitted.has("presets")) {
      fs.mkdirSync(path.join(sourceRoot, "presets"), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, "presets", "openai.json"), path.join(sourceRoot, "presets", "openai.json"));
      fs.copyFileSync(path.join(REPO_ROOT, "presets", "anthropic.json"), path.join(sourceRoot, "presets", "anthropic.json"));
    }
  }

  if (!omitted.has("bin")) {
    fs.mkdirSync(path.join(sourceRoot, "bin"), { recursive: true });
    fs.writeFileSync(
      path.join(sourceRoot, "bin", "relay.mjs"),
      `#!/usr/bin/env node\nconsole.log("fixture relay ${version}");\n`,
      "utf8",
    );
  }

  if (!omitted.has("live-board")) {
    fs.mkdirSync(path.join(sourceRoot, "live-board"), { recursive: true });
    const defaultBoardCli = [
      "#!/usr/bin/env node",
      'import fs from "node:fs";',
      'import path from "node:path";',
      'if (process.argv[2] === "stop" && process.env.FIXTURE_BOARD_STOP_LOG) {',
      '  fs.mkdirSync(path.dirname(process.env.FIXTURE_BOARD_STOP_LOG), { recursive: true });',
      '  fs.appendFileSync(process.env.FIXTURE_BOARD_STOP_LOG, `${process.env.CLI_HARNESS_USER_HOME || ""}\\n`, "utf8");',
      "}",
      `console.log("fixture board-cli ${version}");`,
      "",
    ].join("\n");
    fs.writeFileSync(
      path.join(sourceRoot, "live-board", "board-cli.mjs"),
      boardCliScript ?? defaultBoardCli,
      "utf8",
    );
  }

  if (!omitted.has("skills")) {
    const delegateSkillDir = path.join(sourceRoot, "skills", "worker-delegate");
    fs.mkdirSync(delegateSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(delegateSkillDir, "SKILL.md"),
      `---\nname: worker-delegate\ndescription: Fixture delegation skill ${version}\n---\n\n# worker-delegate (${version})\n`,
      "utf8",
    );
  }

  for (const relPath of removeRelPaths) {
    const target = path.join(sourceRoot, ...relPath.split("/"));
    fs.rmSync(target, { recursive: true, force: true });
  }

  for (const [relPath, content] of Object.entries(extraFiles)) {
    const target = path.join(sourceRoot, ...relPath.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  }

  return sourceRoot;
}

export function createTempWorkspace(prefix = "cli-harness-install-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const homeDir = path.join(root, "home");
  fs.mkdirSync(homeDir, { recursive: true });
  return {
    root,
    homeDir,
    env: {
      CLI_HARNESS_TEST: "1",
      CLI_HARNESS_USER_HOME: homeDir,
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
