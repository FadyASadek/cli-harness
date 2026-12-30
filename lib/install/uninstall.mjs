import fs from "node:fs";
import path from "node:path";

import { harnessPaths } from "../paths.mjs";
import { parseBlock, removeBlock, withBlockFilePath } from "./block.mjs";
import { stopInstalledBoard } from "./board-stop.mjs";
import { canonicalPathKey, decodeUtf8Exact, readExistingFileInfo, resolveRealTarget } from "./fs-ops.mjs";
import { loadManifest } from "./manifest.mjs";
import { appForceFlagForRelPath, DEFAULT_SOURCE_ROOT } from "./sources.mjs";
import { executeTransaction, toOperations } from "./transaction.mjs";

function planUninstallBlockEntry(storedPath, entry, flags) {
  const displayPath = entry.targetPath ?? storedPath;
  const realTarget = resolveRealTarget(storedPath);
  if (!realTarget.exists) {
    return {
      category: entry.category,
      orchestratorId: entry.orchestratorId,
      action: "skip",
      targetPath: displayPath,
      realPath: realTarget.realPath,
      storedPath,
      reason: "already removed",
      keepInManifest: false,
    };
  }

  const existing = readExistingFileInfo(realTarget.realPath);
  const text = decodeUtf8Exact(existing.bytes, displayPath);
  const parsed = withBlockFilePath(displayPath, () => parseBlock(text, { comment: entry.comment }));

  if (!parsed.found) {
    return {
      category: entry.category,
      orchestratorId: entry.orchestratorId,
      action: "skip",
      targetPath: displayPath,
      realPath: realTarget.realPath,
      storedPath,
      reason: "cli-harness block already absent",
      keepInManifest: false,
    };
  }

  if (!parsed.intact && !flags.forcePolicy) {
    return {
      category: entry.category,
      orchestratorId: entry.orchestratorId,
      action: "skip",
      targetPath: displayPath,
      realPath: realTarget.realPath,
      storedPath,
      reason: "block edited by hand; kept (use --force-policy to remove)",
      keepInManifest: true,
      locallyModified: true,
    };
  }

  const removed = removeBlock(text, { comment: entry.comment });
  const isOwnFile = entry.created && !fs.lstatSync(storedPath).isSymbolicLink();
  if (isOwnFile && removed.text.length === 0) {
    return {
      category: entry.category,
      orchestratorId: entry.orchestratorId,
      action: "remove",
      targetPath: displayPath,
      realPath: realTarget.realPath,
      storedPath,
      reason: parsed.intact
        ? "delete file created by installer (nothing else added)"
        : "forced delete of file created by installer (--force-policy)",
      originalMode: existing.mode,
      originalSha256: existing.sha256,
      keepInManifest: false,
    };
  }

  return {
    category: entry.category,
    orchestratorId: entry.orchestratorId,
    action: "update",
    targetPath: displayPath,
    realPath: realTarget.realPath,
    storedPath,
    reason: parsed.intact
      ? "remove cli-harness block (outside content preserved byte-for-byte)"
      : "forced removal of hand-edited cli-harness block (--force-policy)",
    bytes: Buffer.from(removed.text, "utf8"),
    originalMode: existing.mode,
    originalSha256: existing.sha256,
    keepInManifest: false,
  };
}

function planUninstallFileEntry(storedPath, entry, flags) {
  const realTarget = resolveRealTarget(storedPath);
  if (!realTarget.exists) {
    return {
      category: entry.category,
      relPath: entry.relPath ?? null,
      action: "skip",
      targetPath: storedPath,
      realPath: realTarget.realPath,
      storedPath,
      reason: "already removed",
      keepInManifest: false,
    };
  }

  const existing = readExistingFileInfo(realTarget.realPath);

  if (entry.category === "config") {
    if (!flags.forceConfig) {
      return {
        category: "config",
        relPath: "config.json",
        action: "skip",
        targetPath: storedPath,
        realPath: realTarget.realPath,
        storedPath,
        reason: "config.json preserved (use --force-config to remove)",
        keepInManifest: true,
      };
    }
    return {
      category: "config",
      relPath: "config.json",
      action: "remove",
      targetPath: storedPath,
      realPath: realTarget.realPath,
      storedPath,
      reason: "remove config.json (--force-config)",
      originalMode: existing.mode,
      originalSha256: existing.sha256,
      keepInManifest: false,
    };
  }

  const unchanged = existing.sha256 === entry.sha256;
  const forced =
    entry.category === "skill"
      ? Boolean(flags.forceSkills)
      : appForceFlagForRelPath(entry.relPath, flags);

  if (unchanged || forced) {
    return {
      category: entry.category,
      relPath: entry.relPath ?? null,
      skillName: entry.skillName ?? null,
      action: "remove",
      targetPath: storedPath,
      realPath: realTarget.realPath,
      storedPath,
      reason: unchanged
        ? `remove installed ${entry.category} file`
        : `forced removal of modified ${entry.category} file`,
      originalMode: existing.mode,
      originalSha256: existing.sha256,
      keepInManifest: false,
    };
  }

  const hint = entry.category === "skill" ? " (use --force-skills to remove)" : "";
  return {
    category: entry.category,
    relPath: entry.relPath ?? null,
    skillName: entry.skillName ?? null,
    action: "skip",
    targetPath: storedPath,
    realPath: realTarget.realPath,
    storedPath,
    reason: `locally modified ${entry.category} file kept${hint}`,
    keepInManifest: true,
    locallyModified: true,
  };
}

export function planUninstall({ env = process.env, flags = {} }) {
  const paths = harnessPaths(env);
  const { exists, manifest } = loadManifest(paths.manifest);

  if (!exists) {
    return {
      mode: "uninstall",
      installed: false,
      version: null,
      paths,
      existingManifest: null,
      items: [],
      counts: { create: 0, update: 0, remove: 0, skip: 0 },
      codexRuleItems: [],
      hasAppChanges: false,
    };
  }

  const items = [];
  for (const [storedPath, entry] of Object.entries(manifest.blocks)) {
    items.push(planUninstallBlockEntry(storedPath, entry, flags));
  }
  for (const [storedPath, entry] of Object.entries(manifest.files)) {
    items.push(planUninstallFileEntry(storedPath, entry, flags));
  }

  const counts = { create: 0, update: 0, remove: 0, skip: 0 };
  for (const item of items) {
    counts[item.action] += 1;
  }
  const hasAppChanges = items.some((item) => item.category === "app" && item.action === "remove");

  return {
    mode: "uninstall",
    installed: true,
    version: manifest.version,
    paths,
    existingManifest: manifest,
    items,
    counts,
    codexRuleItems: [],
    hasAppChanges,
  };
}

function buildRemainingManifest(manifest, items) {
  const nextFiles = {};
  const nextBlocks = {};

  for (const item of items) {
    if (!item.keepInManifest) continue;
    if (item.category === "policy" || item.category === "rule-block") {
      if (manifest.blocks[item.storedPath]) {
        nextBlocks[item.storedPath] = manifest.blocks[item.storedPath];
      }
    } else if (manifest.files[item.storedPath]) {
      nextFiles[item.storedPath] = manifest.files[item.storedPath];
    }
  }

  const remainingCount = Object.keys(nextFiles).length + Object.keys(nextBlocks).length;
  if (remainingCount === 0) {
    return null;
  }

  const hasCodexRule = Object.values(nextBlocks).some((entry) => entry.category === "rule-block");
  return {
    ...manifest,
    updatedAt: new Date().toISOString(),
    codexRulesEnabled: hasCodexRule,
    files: nextFiles,
    blocks: nextBlocks,
  };
}

function collectUninstallCleanupDirs(manifest, paths) {
  const dirs = new Set();
  const backupKey = canonicalPathKey(paths.backups);
  for (const dirPath of manifest.createdDirs ?? []) {
    const resolved = path.resolve(dirPath);
    const key = canonicalPathKey(resolved);
    if (key === backupKey || key.startsWith(`${backupKey}${path.sep}`)) continue;
    dirs.add(resolved);
  }
  return [...dirs];
}

export function applyUninstallPlan({ plan, env = process.env, sourceRoot = DEFAULT_SOURCE_ROOT, onWriteStep = null }) {
  if (!plan.installed) {
    return {
      changed: false,
      installed: false,
      items: [],
      counts: plan.counts,
      notices: ["No CLi-Harness installation found."],
      backupDir: null,
      backupCount: 0,
      boardStopped: false,
      totalWriteSteps: 0,
    };
  }

  const operations = toOperations(plan.items);
  const notices = [];
  for (const item of plan.items) {
    if (item.locallyModified) {
      notices.push(`Kept locally modified item: ${item.targetPath} (${item.reason})`);
    } else if (item.category === "config" && item.keepInManifest) {
      notices.push(`Preserved config.json at ${item.targetPath} (pass --force-config to remove)`);
    }
  }

  const remainingManifest = buildRemainingManifest(plan.existingManifest, plan.items);
  const manifestAction =
    remainingManifest === null
      ? { kind: "remove", path: plan.paths.manifest }
      : { kind: "write", path: plan.paths.manifest, payload: remainingManifest };

  const manifestNeedsChange =
    manifestAction.kind === "remove"
      ? fs.existsSync(plan.paths.manifest)
      : JSON.stringify({ ...plan.existingManifest, updatedAt: "" }) !==
        JSON.stringify({ ...remainingManifest, updatedAt: "" });

  if (operations.length === 0 && !manifestNeedsChange) {
    return {
      changed: false,
      installed: true,
      items: plan.items,
      counts: plan.counts,
      notices,
      backupDir: null,
      backupCount: 0,
      boardStopped: false,
      totalWriteSteps: 0,
    };
  }

  const boardOutcome = plan.hasAppChanges
    ? stopInstalledBoard({ paths: plan.paths, sourceRoot, env })
    : { invoked: false, stopped: false };

  const postRemoveEmptyDirs = collectUninstallCleanupDirs(plan.existingManifest, plan.paths);

  const tx = executeTransaction({
    env,
    paths: plan.paths,
    backupLabel: "uninstall",
    operations,
    runtimeDirs: [],
    manifestAction,
    postRemoveEmptyDirs,
    onWriteStep,
  });

  return {
    changed: true,
    installed: true,
    items: plan.items,
    counts: plan.counts,
    notices,
    backupDir: tx.backupDir,
    backupCount: tx.backupCount,
    boardStopped: boardOutcome.stopped,
    totalWriteSteps: tx.totalWriteSteps,
    manifestRemoved: remainingManifest === null,
  };
}
