import fs from "node:fs";
import path from "node:path";

export function canonicalPath(targetPath) {
  const absolute = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(absolute);
  } catch {
    const parent = path.dirname(absolute);
    // A path that does not exist yet still resolves through its nearest existing parent.
    return parent === absolute ? absolute : path.join(canonicalPath(parent), path.basename(absolute));
  }
}

export function isSameOrInside(candidatePath, baseDir, caseInsensitive = process.platform === "win32") {
  const base = caseInsensitive ? baseDir.toLowerCase() : baseDir;
  const candidate = caseInsensitive ? candidatePath.toLowerCase() : candidatePath;
  const relative = path.relative(base, candidate);
  if (relative === "..") return false;
  return !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
