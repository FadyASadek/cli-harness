import fs from "node:fs";
import { dirname, join, resolve } from "node:path";

const MAX_PARENT_WALK = 20;

function readGitHeadBranch(dotGitPath) {
  let stat;
  try {
    stat = fs.statSync(dotGitPath);
  } catch {
    return null;
  }

  let gitDir = dotGitPath;
  if (stat.isFile()) {
    try {
      const pointer = fs.readFileSync(dotGitPath, "utf8").trim();
      const match = /^gitdir:\s*(.+)$/im.exec(pointer);
      if (!match) return null;
      gitDir = resolve(dirname(dotGitPath), match[1].trim());
    } catch {
      return null;
    }
  }

  try {
    const head = fs.readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    if (head.startsWith("ref: refs/heads/")) {
      return head.slice("ref: refs/heads/".length).trim() || null;
    }
  } catch {
    return null;
  }
  return null;
}

export function detectGitBranch(cwd) {
  if (typeof cwd !== "string" || cwd.trim().length === 0) return null;
  let current = resolve(cwd);
  for (let depth = 0; depth < MAX_PARENT_WALK; depth += 1) {
    const dotGit = join(current, ".git");
    if (fs.existsSync(dotGit)) {
      return readGitHeadBranch(dotGit);
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}
