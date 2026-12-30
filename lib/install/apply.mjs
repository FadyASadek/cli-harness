import path from "node:path";

import { stopInstalledBoard } from "./board-stop.mjs";
import { canonicalPathKey } from "./fs-ops.mjs";
import { MANIFEST_SCHEMA } from "./manifest.mjs";
import { executeTransaction } from "./transaction.mjs";

function applyCodexRulesGate(items, allowCodexRules) {
  const effectiveItems = [];
  const notices = [];

  for (const item of items) {
    if (item.requiresSeparateApproval && !allowCodexRules) {
      const notice = `Skipped Codex sandbox rules at ${item.targetPath} (pass --allow-codex-rules or confirm separately to apply)`;
      notices.push(notice);
      effectiveItems.push({
        ...item,
        action: "skip",
        reason: notice,
        skippedByCodexGate: true,
        requiresSeparateApproval: false,
      });
    } else {
      effectiveItems.push(item);
    }
  }
  return { effectiveItems, notices };
}

function removeKeyFromRecordMap(recordMap, realPath) {
  const targetKey = canonicalPathKey(realPath);
  for (const storedPath of Object.keys(recordMap)) {
    if (canonicalPathKey(storedPath) === targetKey) {
      delete recordMap[storedPath];
    }
  }
}

function findEntryByCanonicalKey(recordMap, realPath) {
  const targetKey = canonicalPathKey(realPath);
  for (const [storedPath, entry] of Object.entries(recordMap)) {
    if (canonicalPathKey(storedPath) === targetKey) {
      return { storedPath, entry };
    }
  }
  return null;
}

function updateManifestFileEntry(files, item) {
  if (item.action === "create" || item.action === "update") {
    removeKeyFromRecordMap(files, item.realPath);
    files[item.realPath] = {
      category: item.category,
      relPath: item.relPath ?? null,
      orchestratorId: item.orchestratorId ?? null,
      skillName: item.skillName ?? null,
      sha256: item.sha256,
      created: Boolean(item.created),
    };
  } else if (item.action === "remove") {
    removeKeyFromRecordMap(files, item.realPath);
  } else if (item.action === "skip" && item.keepInManifest && !findEntryByCanonicalKey(files, item.realPath)) {
    files[item.realPath] = {
      category: item.category,
      relPath: item.relPath ?? null,
      orchestratorId: item.orchestratorId ?? null,
      skillName: item.skillName ?? null,
      sha256: item.sha256,
      created: Boolean(item.created),
    };
  }
}

function updateManifestBlockEntry(blocks, item) {
  const shouldStore =
    item.action === "create" ||
    item.action === "update" ||
    (item.action === "skip" &&
      item.keepInManifest &&
      !item.skippedByCodexGate &&
      !findEntryByCanonicalKey(blocks, item.realPath));
  if (!shouldStore) return false;

  if (item.action === "create" || item.action === "update") {
    removeKeyFromRecordMap(blocks, item.realPath);
  }
  blocks[item.realPath] = {
    category: item.category,
    orchestratorId: item.orchestratorId,
    comment: item.comment,
    sha256: item.blockHash,
    created: Boolean(item.created),
    targetPath: item.targetPath,
  };
  return item.category === "rule-block";
}

function buildNextManifest(plan, effectiveItems) {
  const now = new Date().toISOString();
  const prev = plan.existingManifest;
  const files = prev ? structuredClone(prev.files) : {};
  const blocks = prev ? structuredClone(prev.blocks) : {};

  const mergedOrchestrators = new Set(prev?.orchestrators ?? []);
  for (const id of plan.orchestrators) {
    mergedOrchestrators.add(id);
  }

  let codexRulesEnabled = Boolean(prev?.codexRulesEnabled);
  for (const item of effectiveItems) {
    if (item.category === "app" || item.category === "config" || item.category === "skill") {
      updateManifestFileEntry(files, item);
    } else if (item.category === "policy" || item.category === "rule-block") {
      if (updateManifestBlockEntry(blocks, item)) {
        codexRulesEnabled = true;
      }
    }
  }

  return {
    schema: MANIFEST_SCHEMA,
    version: plan.version,
    installedAt: prev?.installedAt ?? now,
    updatedAt: now,
    orchestrators: [...mergedOrchestrators],
    genericFile: plan.orchestrators.includes("generic") ? plan.genericFile : prev?.genericFile ?? null,
    codexRulesEnabled,
    files,
    blocks,
    createdDirs: prev?.createdDirs ? [...prev.createdDirs] : [],
  };
}

function isStrictlyInside(parentDir, childDir) {
  const rel = path.relative(parentDir, childDir);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function collectDirsUpToBoundary(startDir, boundaryDir, targetSet) {
  let current = path.resolve(startDir);
  const stopAt = path.resolve(boundaryDir);
  while (isStrictlyInside(stopAt, current)) {
    targetSet.add(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function collectRemovedParentDirs(effectiveItems, paths) {
  const dirs = new Set();
  for (const item of effectiveItems) {
    if (item.action !== "remove") continue;
    if (item.category === "app") {
      collectDirsUpToBoundary(path.dirname(item.realPath), paths.app, dirs);
    } else if (item.category === "skill" && item.relPath) {
      const depth = item.relPath.split("/").length;
      let skillRoot = path.dirname(item.realPath);
      for (let i = 1; i < depth; i += 1) {
        skillRoot = path.dirname(skillRoot);
      }
      collectDirsUpToBoundary(path.dirname(item.realPath), skillRoot, dirs);
    }
  }
  return [...dirs];
}

function manifestMatchesExisting(prev, next) {
  if (!prev) return false;
  const normPrev = { ...prev, installedAt: "", updatedAt: "" };
  const normNext = { ...next, installedAt: "", updatedAt: "" };
  return JSON.stringify(normPrev) === JSON.stringify(normNext);
}

export function applyInstallPlan({
  plan,
  env = process.env,
  allowCodexRules = false,
  onWriteStep = null,
}) {
  const { effectiveItems, notices } = applyCodexRulesGate(plan.items, allowCodexRules);
  const operations = [];

  for (const item of effectiveItems) {
    if (item.action === "create") {
      operations.push({ kind: "create", realPath: item.realPath, bytes: item.bytes, mode: 0o600 });
    } else if (item.action === "update") {
      operations.push({
        kind: "update",
        realPath: item.realPath,
        bytes: item.bytes,
        mode: item.originalMode ?? 0o600,
      });
    } else if (item.action === "remove") {
      operations.push({ kind: "remove", realPath: item.realPath });
    }
  }

  for (const item of effectiveItems) {
    if (item.locallyModified) {
      notices.push(`Kept locally modified file: ${item.targetPath} (${item.reason})`);
    } else if (item.foreignSkill) {
      notices.push(`Skipped foreign skill folder: ${item.targetPath}`);
    }
  }

  const nextManifest = buildNextManifest(plan, effectiveItems);
  const counts = { create: 0, update: 0, remove: 0, skip: 0 };
  for (const item of effectiveItems) {
    counts[item.action] += 1;
  }

  if (operations.length === 0 && manifestMatchesExisting(plan.existingManifest, nextManifest)) {
    return {
      changed: false,
      items: effectiveItems,
      counts,
      notices,
      backupDir: null,
      backupCount: 0,
      boardStopped: false,
      totalWriteSteps: 0,
      manifest: plan.existingManifest,
    };
  }

  const hasAppMutations = effectiveItems.some(
    (item) => item.category === "app" && (item.action === "update" || item.action === "remove"),
  );
  const boardOutcome = hasAppMutations
    ? stopInstalledBoard({ paths: plan.paths, env })
    : { invoked: false, stopped: false };

  const runtimeDirs = [
    plan.paths.runs,
    plan.paths.sessions,
    plan.paths.status,
    plan.paths.workers,
  ];
  const postRemoveEmptyDirs = collectRemovedParentDirs(effectiveItems, plan.paths);

  const tx = executeTransaction({
    env,
    paths: plan.paths,
    backupLabel: "install",
    operations,
    runtimeDirs,
    manifestAction: { kind: "write", path: plan.paths.manifest, payload: nextManifest },
    postRemoveEmptyDirs,
    onWriteStep,
  });

  return {
    changed: true,
    items: effectiveItems,
    counts,
    notices,
    backupDir: tx.backupDir,
    backupCount: tx.backupCount,
    boardStopped: boardOutcome.stopped,
    totalWriteSteps: tx.totalWriteSteps,
    manifest: { ...nextManifest, createdDirs: [...new Set([...nextManifest.createdDirs, ...tx.createdDirs])] },
  };
}
