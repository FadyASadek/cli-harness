import fs from "node:fs";
import path from "node:path";

import { isSameOrInside } from "./path-scope.mjs";

export const WORKSPACE_WALK_MAX_ENTRIES = 5_000;
const SKIPPED_DIRS = new Set(["node_modules", ".git", "target", ".venv", "dist", "build"]);

// Returns null when the folder cannot be read completely or holds more than maxEntries.
export function collectWorkspaceEntries(canonicalRoot, canonicalExcludes, maxEntries) {
  const entries = [];
  const queue = [canonicalRoot];
  while (queue.length > 0) {
    const dir = queue.shift();
    let dirEntries;
    try {
      dirEntries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of dirEntries) {
      if (entry.isDirectory() && SKIPPED_DIRS.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      if (canonicalExcludes.some((excluded) => isSameOrInside(fullPath, excluded))) continue;
      entries.push(fullPath);
      if (entries.length > maxEntries) return null;
      if (entry.isDirectory()) queue.push(fullPath);
    }
  }
  return entries.sort();
}
