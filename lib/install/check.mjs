import fs from "node:fs";
import path from "node:path";

import { loadConfig, resolveTier } from "../config.mjs";
import { expandHome, harnessPaths } from "../paths.mjs";
import { loadDriver } from "../worker-driver.mjs";
import { parseBlock } from "./block.mjs";
import { compilePolicy, compileRuleBlock } from "./compiler.mjs";
import {
  canonicalPathKey,
  decodeUtf8Exact,
  pathEntryExists,
  readExistingFileInfo,
  resolveRealTarget,
  sha256Bytes,
} from "./fs-ops.mjs";
import { indexManifestEntries, isSkillManagedInManifest, loadManifest } from "./manifest.mjs";
import { findInterruptedRuns } from "./recovery.mjs";
import {
  DEFAULT_SOURCE_ROOT,
  listAppSourceFiles,
  listSourceSkills,
  loadCatalog,
  verifySourceTree,
} from "./sources.mjs";

function checkConfigEntry(paths, env) {
  if (!fs.existsSync(paths.config)) {
    return { status: "drift", path: paths.config, detail: "missing config.json" };
  }
  try {
    const { config } = loadConfig(env);
    for (const tier of Object.keys(config.tiers)) loadDriver(resolveTier(config, tier).workerId, env);
    return { status: "ok", path: paths.config, detail: "valid config.json" };
  } catch (err) {
    return { status: "drift", path: paths.config, detail: err.message };
  }
}

function checkAppEntries({ sourceRoot, paths, manifestIndex }) {
  const entries = [];
  const expectedKeys = new Set();

  for (const { relPath, fullPath } of listAppSourceFiles(sourceRoot)) {
    const targetPath = path.join(paths.app, ...relPath.split("/"));
    const realTarget = resolveRealTarget(targetPath);
    const key = canonicalPathKey(realTarget.realPath);
    expectedKeys.add(key);

    if (!realTarget.exists) {
      entries.push({ status: "drift", path: targetPath, detail: "missing app file" });
      continue;
    }
    const existing = readExistingFileInfo(realTarget.realPath);
    const sourceHash = sha256Bytes(fs.readFileSync(fullPath));
    if (existing.sha256 !== sourceHash) {
      const manifestEntry = manifestIndex.filesByKey.get(key)?.entry;
      const detail =
        manifestEntry && existing.sha256 !== manifestEntry.sha256
          ? "locally modified app file"
          : "outdated app file";
      entries.push({ status: "drift", path: targetPath, detail });
    } else {
      entries.push({ status: "ok", path: targetPath, detail: "up to date" });
    }
  }

  for (const [key, record] of manifestIndex.filesByKey.entries()) {
    if (record.entry.category !== "app" || expectedKeys.has(key)) continue;
    if (fs.existsSync(record.storedPath)) {
      entries.push({ status: "drift", path: record.storedPath, detail: "obsolete app file from older version" });
    }
  }
  return entries;
}

function checkSingleBlockFile({ targetPath, comment, expectedHash, label }) {
  const realTarget = resolveRealTarget(targetPath);
  if (!realTarget.exists) {
    return { status: "drift", path: targetPath, detail: `missing ${label} file` };
  }
  let text;
  try {
    text = decodeUtf8Exact(readExistingFileInfo(realTarget.realPath).bytes, targetPath);
  } catch (err) {
    return { status: "drift", path: targetPath, detail: err.message };
  }

  let parsed;
  try {
    parsed = parseBlock(text, { comment });
  } catch (err) {
    return { status: "drift", path: targetPath, detail: err.message };
  }

  if (!parsed.found) {
    return { status: "drift", path: targetPath, detail: `${label} block missing` };
  }
  if (!parsed.intact) {
    return { status: "drift", path: targetPath, detail: `${label} block edited by hand` };
  }
  if (parsed.actualHash !== expectedHash) {
    return { status: "drift", path: targetPath, detail: `${label} block outdated` };
  }
  return { status: "ok", path: targetPath, detail: "up to date" };
}

function checkPolicyAndRuleEntries({ sourceRoot, adapters, manifest, flags, env }) {
  const entries = [];
  const seenTargets = new Set();

  for (const adapter of adapters) {
    const rawInstruction =
      adapter.id === "generic" ? (flags.genericFile ?? manifest.genericFile) : adapter.instructionFile;
    if (rawInstruction) {
      const instructionPath = path.resolve(expandHome(rawInstruction, env));
      const key = canonicalPathKey(resolveRealTarget(instructionPath).realPath);
      if (!seenTargets.has(key)) {
        seenTargets.add(key);
        const compiled = compilePolicy({ sourceRoot, orchestrator: adapter, env });
        entries.push(
          checkSingleBlockFile({
            targetPath: instructionPath,
            comment: "html",
            expectedHash: compiled.hash,
            label: `${adapter.displayName} policy`,
          }),
        );
      }
    } else if (adapter.id === "generic") {
      entries.push({ status: "drift", path: harnessPaths(env).manifest, detail: "the generic orchestrator has no instruction file" });
    }

    for (const ruleBlock of adapter.ruleBlocks) {
      const rulePath = path.resolve(expandHome(ruleBlock.file, env));
      const key = canonicalPathKey(resolveRealTarget(rulePath).realPath);
      if (seenTargets.has(key)) continue;
      seenTargets.add(key);

      if (!manifest.codexRulesEnabled && !flags.allowCodexRules) {
        entries.push({ status: "skip", path: rulePath, detail: "Codex sandbox rules not enabled" });
        continue;
      }
      const compiled = compileRuleBlock({ sourceRoot, orchestrator: adapter, ruleBlock, env });
      entries.push(
        checkSingleBlockFile({
          targetPath: rulePath,
          comment: ruleBlock.comment,
          expectedHash: compiled.hash,
          label: `${adapter.displayName} rules`,
        }),
      );
    }
  }
  return entries;
}

function checkSingleSkillInDir({ skill, skillsDirTarget, realSkillsDir, manifestIndex, expectedKeys }) {
  const entries = [];
  const skillDirPath = path.join(realSkillsDir, skill.name);
  const managed = isSkillManagedInManifest(resolveRealTarget(skillDirPath).realPath, manifestIndex);
  if (pathEntryExists(skillDirPath) && !managed) {
    return [
      {
        status: "skip",
        path: path.join(skillsDirTarget, skill.name),
        detail: `foreign skill folder "${skill.name}"`,
      },
    ];
  }

  for (const file of skill.files) {
    const displayPath = path.join(skillsDirTarget, skill.name, ...file.relPath.split("/"));
    const realFilePath = resolveRealTarget(path.join(skillDirPath, ...file.relPath.split("/"))).realPath;
    const fileKey = canonicalPathKey(realFilePath);
    expectedKeys.add(fileKey);

    if (!fs.existsSync(realFilePath)) {
      entries.push({ status: "drift", path: displayPath, detail: `missing skill file (${skill.name})` });
      continue;
    }
    const existing = readExistingFileInfo(realFilePath);
    const sourceHash = sha256Bytes(fs.readFileSync(file.fullPath));
    if (existing.sha256 !== sourceHash) {
      const manifestEntry = manifestIndex.filesByKey.get(fileKey)?.entry;
      const detail =
        manifestEntry && existing.sha256 !== manifestEntry.sha256
          ? `locally modified skill file (${skill.name})`
          : `outdated skill file (${skill.name})`;
      entries.push({ status: "drift", path: displayPath, detail });
    } else {
      entries.push({ status: "ok", path: displayPath, detail: "up to date" });
    }
  }
  return entries;
}

function checkSkillEntries({ sourceRoot, adapters, manifestIndex, env }) {
  const entries = [];
  const sourceSkills = listSourceSkills(sourceRoot);

  const seenDirs = new Set();
  for (const adapter of adapters) {
    if (!adapter.skillsDir) continue;
    const skillsDirTarget = path.resolve(expandHome(adapter.skillsDir, env));
    const realSkillsDir = resolveRealTarget(skillsDirTarget).realPath;
    const dirKey = canonicalPathKey(realSkillsDir);
    if (seenDirs.has(dirKey)) continue;
    seenDirs.add(dirKey);

    const expectedKeys = new Set();
    for (const skill of sourceSkills) {
      entries.push(
        ...checkSingleSkillInDir({ skill, skillsDirTarget, realSkillsDir, manifestIndex, expectedKeys }),
      );
    }

    const dirPrefix = `${dirKey}${path.sep}`;
    for (const [key, record] of manifestIndex.filesByKey.entries()) {
      if (record.entry.category !== "skill" || !key.startsWith(dirPrefix) || expectedKeys.has(key)) continue;
      if (fs.existsSync(record.storedPath)) {
        entries.push({ status: "drift", path: record.storedPath, detail: "obsolete skill file from older version" });
      }
    }
  }
  return entries;
}

export function checkInstall({
  sourceRoot = DEFAULT_SOURCE_ROOT,
  env = process.env,
  flags = {},
  catalog = null,
}) {
  verifySourceTree(sourceRoot);
  const paths = harnessPaths(env);
  const resolvedCatalog = catalog ?? loadCatalog(sourceRoot, env);

  const interrupted = findInterruptedRuns(paths).map(({ journalPath }) => ({
    status: "drift",
    path: journalPath,
    detail: "an earlier run was interrupted; run the installer again",
  }));

  let manifestState;
  try {
    manifestState = loadManifest(paths.manifest);
  } catch (err) {
    const entries = [...interrupted, { status: "drift", path: paths.manifest, detail: err.message }];
    return { ok: false, exitCode: 1, entries, driftCount: entries.length };
  }

  if (!manifestState.exists) {
    const entries = [...interrupted, { status: "drift", path: paths.manifest, detail: "CLi-Harness is not installed" }];
    return { ok: false, exitCode: 1, entries, driftCount: entries.length };
  }

  const manifest = manifestState.manifest;
  const manifestIndex = indexManifestEntries(manifest);
  const orchestratorIds = flags.orchestrators ?? manifest.orchestrators;
  const adapters = [];
  const entries = [...interrupted, checkConfigEntry(paths, env)];

  for (const id of orchestratorIds) {
    const adapter = resolvedCatalog.orchestratorById.get(id);
    if (!adapter) {
      entries.push({ status: "drift", path: paths.manifest, detail: `unknown orchestrator "${id}"` });
    } else {
      adapters.push(adapter);
    }
  }

  entries.push(...checkAppEntries({ sourceRoot, paths, manifestIndex }));
  entries.push(...checkPolicyAndRuleEntries({ sourceRoot, adapters, manifest, flags, env }));
  entries.push(...checkSkillEntries({ sourceRoot, adapters, manifestIndex, env }));

  const driftCount = entries.filter((entry) => entry.status === "drift").length;
  return {
    ok: driftCount === 0,
    exitCode: driftCount === 0 ? 0 : 1,
    entries,
    driftCount,
  };
}

export function formatCheckReport(report) {
  const lines = [];
  for (const entry of report.entries) {
    const tag = entry.status.toUpperCase().padEnd(5, " ");
    lines.push(`${tag} ${entry.path} — ${entry.detail}`);
  }
  lines.push("");
  lines.push(
    report.ok
      ? `Check passed (${report.entries.length} item(s) verified, 0 drift).`
      : `Check failed: ${report.driftCount} drift item(s) detected.`,
  );
  return `${lines.join("\n")}\n`;
}
