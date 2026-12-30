import fs from "node:fs";
import path from "node:path";

import { expandHome, harnessPaths } from "../paths.mjs";
import { makeUsageError } from "./args.mjs";
import { insertBlock, parseBlock, replaceBlock, withBlockFilePath } from "./block.mjs";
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
import {
  appForceFlagForRelPath,
  buildConfigFromSelection,
  DEFAULT_SOURCE_ROOT,
  listAppSourceFiles,
  listSourceSkills,
  loadCatalog,
  verifySourceTree,
} from "./sources.mjs";

function formatKnownIds(map) {
  return [...map.keys()].sort().join(", ");
}

function validatePresetFitsWorker(args, catalog) {
  if (!args.preset || !args.worker) return;
  const preset = catalog.presetById.get(args.preset);
  const namesModels = Object.values(preset.tiers).some((tier) => tier.model);
  if (namesModels && preset.worker !== args.worker) {
    throw makeUsageError(
      `Preset "${args.preset}" names models of worker "${preset.worker}", so it does not fit --worker ${args.worker}. Pass only one of them.`,
    );
  }
}

export function validateExplicitChoices(args, catalog) {
  if (args.orchestrators) {
    for (const id of args.orchestrators) {
      if (!catalog.orchestratorById.has(id)) {
        throw makeUsageError(
          `Unknown orchestrator "${id}". Valid orchestrators: ${formatKnownIds(catalog.orchestratorById)}`,
        );
      }
    }
  }
  if (args.worker && !catalog.workerById.has(args.worker)) {
    throw makeUsageError(
      `Unknown worker "${args.worker}". Valid workers: ${formatKnownIds(catalog.workerById)}`,
    );
  }
  if (args.preset && !catalog.presetById.has(args.preset)) {
    throw makeUsageError(
      `Unknown preset "${args.preset}". Valid presets: ${formatKnownIds(catalog.presetById)}`,
    );
  }
  validatePresetFitsWorker(args, catalog);
  if (args.genericFile && args.orchestrators && !args.orchestrators.includes("generic")) {
    throw makeUsageError('Option --generic-file requires "generic" to be included in --orchestrators.');
  }
}

export function resolveInstallSelections({ args, catalog, existingManifest, configExists }) {
  validateExplicitChoices(args, catalog);

  const orchestrators =
    args.orchestrators ??
    (existingManifest?.orchestrators?.length > 0 ? [...existingManifest.orchestrators] : null);

  if (args.genericFile && orchestrators && !orchestrators.includes("generic")) {
    throw makeUsageError('Option --generic-file requires "generic" to be included in --orchestrators.');
  }

  const genericFile =
    args.genericFile ??
    (orchestrators?.includes("generic") ? existingManifest?.genericFile ?? null : null);

  const needsConfigChoice = !configExists || args.forceConfig;
  const preset = args.preset ? catalog.presetById.get(args.preset) : null;
  const workerId = args.worker ?? preset?.worker ?? null;

  const missing = [];
  if (!orchestrators || orchestrators.length === 0) missing.push("orchestrators");
  if (orchestrators?.includes("generic") && !genericFile) missing.push("genericFile");
  if (needsConfigChoice && !preset && !workerId) missing.push("presetOrWorker");

  return {
    orchestrators,
    genericFile,
    preset,
    workerId,
    needsConfigChoice,
    missing,
  };
}

function planManagedFile({ targetPath, realTarget, desiredBytes, manifestEntry, forceOverwrite, meta }) {
  const desiredHash = sha256Bytes(desiredBytes);
  if (!realTarget.exists) {
    return {
      ...meta,
      action: "create",
      targetPath,
      realPath: realTarget.realPath,
      reason: meta.createReason,
      bytes: desiredBytes,
      sha256: desiredHash,
      created: true,
    };
  }

  const existing = readExistingFileInfo(realTarget.realPath);
  if (existing.sha256 === desiredHash) {
    return {
      ...meta,
      action: "skip",
      targetPath,
      realPath: realTarget.realPath,
      reason: "up to date",
      sha256: existing.sha256,
      created: manifestEntry?.created ?? false,
      keepInManifest: true,
    };
  }

  const matchesManifest = manifestEntry && existing.sha256 === manifestEntry.sha256;
  if (matchesManifest || forceOverwrite) {
    return {
      ...meta,
      action: "update",
      targetPath,
      realPath: realTarget.realPath,
      reason: matchesManifest ? meta.upgradeReason : meta.forceReason,
      bytes: desiredBytes,
      sha256: desiredHash,
      originalMode: existing.mode,
      originalSha256: existing.sha256,
      created: manifestEntry?.created ?? false,
    };
  }

  return {
    ...meta,
    action: "skip",
    targetPath,
    realPath: realTarget.realPath,
    reason: manifestEntry ? meta.modifiedReason : meta.untrackedReason,
    sha256: existing.sha256,
    created: manifestEntry?.created ?? false,
    keepInManifest: Boolean(manifestEntry),
    locallyModified: true,
  };
}

function planObsoleteEntry({ storedPath, entry, forceRemove, reasonPrefix }) {
  const realTarget = resolveRealTarget(storedPath);
  if (!realTarget.exists) {
    return null;
  }
  const existing = readExistingFileInfo(realTarget.realPath);
  const unchanged = existing.sha256 === entry.sha256;
  if (unchanged || forceRemove) {
    return {
      category: entry.category,
      relPath: entry.relPath ?? null,
      orchestratorId: entry.orchestratorId ?? null,
      skillName: entry.skillName ?? null,
      action: "remove",
      targetPath: storedPath,
      realPath: realTarget.realPath,
      reason: unchanged ? `removed in new version (${reasonPrefix})` : `forced removal of modified obsolete file (${reasonPrefix})`,
      originalMode: existing.mode,
      originalSha256: existing.sha256,
    };
  }
  return {
    category: entry.category,
    relPath: entry.relPath ?? null,
    orchestratorId: entry.orchestratorId ?? null,
    skillName: entry.skillName ?? null,
    action: "skip",
    targetPath: storedPath,
    realPath: realTarget.realPath,
    reason: `locally modified; kept despite removal in new version (${reasonPrefix})`,
    sha256: existing.sha256,
    created: entry.created,
    keepInManifest: true,
    locallyModified: true,
  };
}

function planAppItems({ sourceRoot, paths, manifestIndex, flags }) {
  const items = [];
  const plannedAppKeys = new Set();

  for (const { relPath, fullPath } of listAppSourceFiles(sourceRoot)) {
    const targetPath = path.join(paths.app, ...relPath.split("/"));
    const realTarget = resolveRealTarget(targetPath);
    const key = canonicalPathKey(realTarget.realPath);
    plannedAppKeys.add(key);

    const desiredBytes = fs.readFileSync(fullPath);
    const manifestEntry = manifestIndex.filesByKey.get(key)?.entry ?? null;
    const forceOverwrite = appForceFlagForRelPath(relPath, flags);

    items.push(
      planManagedFile({
        targetPath,
        realTarget,
        desiredBytes,
        manifestEntry,
        forceOverwrite,
        meta: {
          category: "app",
          relPath,
          orchestratorId: null,
          skillName: null,
          createReason: "new app file",
          upgradeReason: "upgrade app file",
          forceReason: "forced overwrite of modified app file",
          modifiedReason: "locally modified app file kept (delete it and install again to replace it)",
          untrackedReason: "existing untracked app file kept",
        },
      }),
    );
  }

  for (const [key, record] of manifestIndex.filesByKey.entries()) {
    if (record.entry.category !== "app" || plannedAppKeys.has(key)) continue;
    const forceRemove = appForceFlagForRelPath(record.entry.relPath ?? "", flags);
    const obsolete = planObsoleteEntry({
      storedPath: record.storedPath,
      entry: record.entry,
      forceRemove,
      reasonPrefix: "app",
    });
    if (obsolete) items.push(obsolete);
  }
  return items;
}

function planConfigItem({ paths, selections, manifestIndex, flags }) {
  const realTarget = resolveRealTarget(paths.config);
  const key = canonicalPathKey(realTarget.realPath);
  const manifestEntry = manifestIndex.filesByKey.get(key)?.entry ?? null;

  if (realTarget.exists && !flags.forceConfig) {
    const existing = readExistingFileInfo(realTarget.realPath);
    return {
      category: "config",
      relPath: "config.json",
      orchestratorId: null,
      skillName: null,
      action: "skip",
      targetPath: paths.config,
      realPath: realTarget.realPath,
      reason: "existing config.json preserved (use --force-config to overwrite)",
      sha256: existing.sha256,
      created: manifestEntry?.created ?? false,
      keepInManifest: Boolean(manifestEntry),
    };
  }

  const configObj = buildConfigFromSelection({
    orchestrators: selections.orchestrators,
    workerId: selections.workerId,
    preset: selections.preset,
  });
  const desiredBytes = Buffer.from(`${JSON.stringify(configObj, null, 2)}\n`, "utf8");
  const desiredHash = sha256Bytes(desiredBytes);

  if (!realTarget.exists) {
    return {
      category: "config",
      relPath: "config.json",
      orchestratorId: null,
      skillName: null,
      action: "create",
      targetPath: paths.config,
      realPath: realTarget.realPath,
      reason: selections.preset ? `create from preset "${selections.preset.id}"` : `create for worker "${selections.workerId}"`,
      bytes: desiredBytes,
      sha256: desiredHash,
      created: true,
    };
  }

  const existing = readExistingFileInfo(realTarget.realPath);
  if (existing.sha256 === desiredHash) {
    return {
      category: "config",
      relPath: "config.json",
      orchestratorId: null,
      skillName: null,
      action: "skip",
      targetPath: paths.config,
      realPath: realTarget.realPath,
      reason: "up to date",
      sha256: existing.sha256,
      created: manifestEntry?.created ?? false,
      keepInManifest: true,
    };
  }

  return {
    category: "config",
    relPath: "config.json",
    orchestratorId: null,
    skillName: null,
    action: "update",
    targetPath: paths.config,
    realPath: realTarget.realPath,
    reason: "forced overwrite of config.json (--force-config)",
    bytes: desiredBytes,
    sha256: desiredHash,
    originalMode: existing.mode,
    originalSha256: existing.sha256,
    created: manifestEntry?.created ?? false,
  };
}

function planSingleBlockItem({ targetPath, realTarget, compiled, comment, manifestEntry, flags, meta }) {
  if (!realTarget.exists) {
    const inserted = insertBlock("", compiled.content, { comment });
    return {
      ...meta,
      action: "create",
      targetPath,
      realPath: realTarget.realPath,
      reason: meta.createReason,
      bytes: Buffer.from(inserted.text, "utf8"),
      blockHash: compiled.hash,
      comment,
      created: true,
    };
  }

  const existing = readExistingFileInfo(realTarget.realPath);
  const existingText = decodeUtf8Exact(existing.bytes, targetPath);
  const parsed = parseBlock(existingText, { comment });

  if (!parsed.found) {
    const inserted = insertBlock(existingText, compiled.content, { comment });
    return {
      ...meta,
      action: "update",
      targetPath,
      realPath: realTarget.realPath,
      reason: meta.insertReason,
      bytes: Buffer.from(inserted.text, "utf8"),
      blockHash: compiled.hash,
      comment,
      originalMode: existing.mode,
      originalSha256: existing.sha256,
      created: manifestEntry?.created ?? false,
    };
  }

  if (parsed.intact && parsed.actualHash === compiled.hash) {
    return {
      ...meta,
      action: "skip",
      targetPath,
      realPath: realTarget.realPath,
      reason: "up to date",
      blockHash: compiled.hash,
      comment,
      created: manifestEntry?.created ?? false,
      keepInManifest: true,
    };
  }

  if (parsed.intact || flags.forcePolicy) {
    const replaced = replaceBlock(existingText, compiled.content, { comment });
    return {
      ...meta,
      action: "update",
      targetPath,
      realPath: realTarget.realPath,
      reason: parsed.intact ? meta.upgradeReason : meta.forceReason,
      bytes: Buffer.from(replaced.text, "utf8"),
      blockHash: compiled.hash,
      comment,
      originalMode: existing.mode,
      originalSha256: existing.sha256,
      created: manifestEntry?.created ?? false,
    };
  }

  return {
    ...meta,
    action: "skip",
    targetPath,
    realPath: realTarget.realPath,
    reason: meta.editedReason,
    blockHash: parsed.declaredHash,
    comment,
    created: manifestEntry?.created ?? false,
    keepInManifest: Boolean(manifestEntry),
    locallyModified: true,
  };
}

function resolveInstructionPath(adapter, genericFile, env) {
  if (adapter.id === "generic") {
    return path.resolve(expandHome(genericFile, env));
  }
  if (!adapter.instructionFile) return null;
  return path.resolve(expandHome(adapter.instructionFile, env));
}

function planAdapterInstructionBlock({ adapter, sourceRoot, genericFile, env, manifestIndex, flags, claimedTargets }) {
  const instructionTarget = resolveInstructionPath(adapter, genericFile, env);
  if (!instructionTarget) return null;

  const realTarget = resolveRealTarget(instructionTarget);
  const key = canonicalPathKey(realTarget.realPath);
  if (claimedTargets.has(key)) {
    return {
      category: "policy",
      orchestratorId: adapter.id,
      action: "skip",
      targetPath: instructionTarget,
      realPath: realTarget.realPath,
      reason: `same real target already handled by "${claimedTargets.get(key)}"`,
      deduplicated: true,
    };
  }
  claimedTargets.set(key, adapter.id);

  const compiled = compilePolicy({ sourceRoot, orchestrator: adapter, env });
  const manifestEntry = manifestIndex.blocksByKey.get(key)?.entry ?? null;
  return withBlockFilePath(instructionTarget, () => planSingleBlockItem({
    targetPath: instructionTarget,
    realTarget,
    compiled,
    comment: "html",
    manifestEntry,
    flags,
    meta: {
      category: "policy",
      orchestratorId: adapter.id,
      requiresSeparateApproval: false,
      createReason: `create ${adapter.displayName} instruction file with policy block`,
      insertReason: `insert policy block into ${adapter.displayName} instruction file`,
      upgradeReason: `update ${adapter.displayName} policy block`,
      forceReason: "forced overwrite of hand-edited policy block (--force-policy)",
      editedReason: "policy block edited by hand (use --force-policy to overwrite)",
    },
  }));
}

function planAdapterRuleBlocks({ adapter, sourceRoot, env, manifestIndex, flags, claimedTargets }) {
  const items = [];
  for (const ruleBlock of adapter.ruleBlocks) {
    const ruleTarget = path.resolve(expandHome(ruleBlock.file, env));
    const realTarget = resolveRealTarget(ruleTarget);
    const key = canonicalPathKey(realTarget.realPath);
    if (claimedTargets.has(key)) {
      items.push({
        category: "rule-block",
        orchestratorId: adapter.id,
        action: "skip",
        targetPath: ruleTarget,
        realPath: realTarget.realPath,
        reason: `same real target already handled by "${claimedTargets.get(key)}"`,
        deduplicated: true,
        requiresSeparateApproval: false,
      });
      continue;
    }
    claimedTargets.set(key, adapter.id);

    const compiled = compileRuleBlock({ sourceRoot, orchestrator: adapter, ruleBlock, env });
    const manifestEntry = manifestIndex.blocksByKey.get(key)?.entry ?? null;
    const item = withBlockFilePath(ruleTarget, () => planSingleBlockItem({
      targetPath: ruleTarget,
      realTarget,
      compiled,
      comment: ruleBlock.comment,
      manifestEntry,
      flags,
      meta: {
        category: "rule-block",
        orchestratorId: adapter.id,
        createReason:
          "widens Codex sandbox to allow installed relay and board CLI outside sandbox (requires separate approval)",
        insertReason:
          "widens Codex sandbox to allow installed relay and board CLI outside sandbox (requires separate approval)",
        upgradeReason:
          "updates Codex sandbox rule for installed relay and board CLI (requires separate approval)",
        forceReason:
          "forced overwrite of hand-edited Codex sandbox rule (requires separate approval)",
        editedReason: "Codex rule block edited by hand (use --force-policy to overwrite)",
      },
    }));
    item.requiresSeparateApproval = item.action === "create" || item.action === "update";
    items.push(item);
  }
  return items;
}

function planPolicyAndRuleBlocks({ sourceRoot, adapters, genericFile, env, manifestIndex, flags }) {
  const items = [];
  const claimedTargets = new Map();

  for (const adapter of adapters) {
    const policyItem = planAdapterInstructionBlock({
      adapter,
      sourceRoot,
      genericFile,
      env,
      manifestIndex,
      flags,
      claimedTargets,
    });
    if (policyItem) items.push(policyItem);
    items.push(
      ...planAdapterRuleBlocks({ adapter, sourceRoot, env, manifestIndex, flags, claimedTargets }),
    );
  }
  return items;
}

function planSingleSkillFolder({ skill, adapter, skillsDirTarget, realSkillsDir, manifestIndex, flags }) {
  const skillDirPath = path.join(realSkillsDir, skill.name);
  const skillDirTarget = resolveRealTarget(skillDirPath);
  const managed = isSkillManagedInManifest(skillDirTarget.realPath, manifestIndex);

  if (pathEntryExists(skillDirPath) && !managed && !flags.forceSkills) {
    return {
      skippedPrefix: `${canonicalPathKey(skillDirPath)}${path.sep}`,
      plannedKeys: [],
      items: [
        {
          category: "skill",
          orchestratorId: adapter.id,
          skillName: skill.name,
          action: "skip",
          targetPath: path.join(skillsDirTarget, skill.name),
          realPath: skillDirPath,
          reason: `foreign skill folder "${skill.name}" exists (use --force-skills to overwrite)`,
          foreignSkill: true,
        },
      ],
    };
  }

  const plannedKeys = [];
  const items = [];
  for (const file of skill.files) {
    const displayPath = path.join(skillsDirTarget, skill.name, ...file.relPath.split("/"));
    const realFileTarget = resolveRealTarget(path.join(skillDirPath, ...file.relPath.split("/")));
    const fileKey = canonicalPathKey(realFileTarget.realPath);
    plannedKeys.push(fileKey);

    const desiredBytes = fs.readFileSync(file.fullPath);
    const manifestEntry = manifestIndex.filesByKey.get(fileKey)?.entry ?? null;
    items.push(
      planManagedFile({
        targetPath: displayPath,
        realTarget: realFileTarget,
        desiredBytes,
        manifestEntry,
        forceOverwrite: Boolean(flags.forceSkills),
        meta: {
          category: "skill",
          relPath: `${skill.name}/${file.relPath}`,
          orchestratorId: adapter.id,
          skillName: skill.name,
          createReason: `install skill "${skill.name}"`,
          upgradeReason: `upgrade skill "${skill.name}"`,
          forceReason: `forced overwrite of skill "${skill.name}" (--force-skills)`,
          modifiedReason: "locally modified skill file kept (use --force-skills to overwrite)",
          untrackedReason: `existing untracked file in skill "${skill.name}" kept (use --force-skills to overwrite)`,
        },
      }),
    );
  }
  return { skippedPrefix: null, managedPrefix: `${canonicalPathKey(skillDirTarget.realPath)}${path.sep}`, plannedKeys, items };
}

function planObsoleteSkillsInDir({ prefixes, plannedKeysInDir, skippedForeignPrefixes, manifestIndex, flags }) {
  const items = [];
  for (const [key, record] of manifestIndex.filesByKey.entries()) {
    if (record.entry.category !== "skill" || !prefixes.some((prefix) => key.startsWith(prefix))) continue;
    if (plannedKeysInDir.has(key)) continue;
    if (skippedForeignPrefixes.some((prefix) => key.startsWith(prefix))) continue;

    const obsolete = planObsoleteEntry({
      storedPath: record.storedPath,
      entry: record.entry,
      forceRemove: Boolean(flags.forceSkills),
      reasonPrefix: `skill "${record.entry.skillName ?? "unknown"}"`,
    });
    if (obsolete) items.push(obsolete);
  }
  return items;
}

function planSkillItems({ sourceRoot, adapters, env, manifestIndex, flags }) {
  const items = [];
  const sourceSkills = listSourceSkills(sourceRoot);
  const claimedSkillsDirs = new Map();

  for (const adapter of adapters) {
    if (!adapter.skillsDir) continue;
    const skillsDirTarget = path.resolve(expandHome(adapter.skillsDir, env));
    const realSkillsDirTarget = resolveRealTarget(skillsDirTarget);
    const dirKey = canonicalPathKey(realSkillsDirTarget.realPath);

    if (claimedSkillsDirs.has(dirKey)) {
      items.push({
        category: "skill",
        orchestratorId: adapter.id,
        skillName: null,
        action: "skip",
        targetPath: skillsDirTarget,
        realPath: realSkillsDirTarget.realPath,
        reason: `skills folder already handled by "${claimedSkillsDirs.get(dirKey)}"`,
        deduplicated: true,
      });
      continue;
    }
    claimedSkillsDirs.set(dirKey, adapter.id);

    const plannedKeysInDir = new Set();
    const skippedForeignPrefixes = [];
    const prefixes = [`${dirKey}${path.sep}`];
    for (const skill of sourceSkills) {
      const outcome = planSingleSkillFolder({
        skill,
        adapter,
        skillsDirTarget,
        realSkillsDir: realSkillsDirTarget.realPath,
        manifestIndex,
        flags,
      });
      if (outcome.skippedPrefix) skippedForeignPrefixes.push(outcome.skippedPrefix);
      if (outcome.managedPrefix) prefixes.push(outcome.managedPrefix);
      for (const key of outcome.plannedKeys) plannedKeysInDir.add(key);
      items.push(...outcome.items);
    }

    items.push(
      ...planObsoleteSkillsInDir({
        prefixes,
        plannedKeysInDir,
        skippedForeignPrefixes,
        manifestIndex,
        flags,
      }),
    );
  }
  return items;
}

function selectGenericFile(requested, existingManifest, env) {
  const installed = existingManifest?.genericFile ?? null;
  if (!requested || !installed) return requested ?? installed;
  const [requestedKey, installedKey] = [requested, installed].map((file) =>
    canonicalPathKey(path.resolve(expandHome(file, env))),
  );
  if (requestedKey !== installedKey) {
    throw makeUsageError(`The policy is already installed in ${installed}. Run --uninstall before you choose another --generic-file.`);
  }
  return installed;
}

export function planInstall({
  sourceRoot = DEFAULT_SOURCE_ROOT,
  env = process.env,
  selections,
  flags = {},
  catalog = null,
}) {
  verifySourceTree(sourceRoot);
  const paths = harnessPaths(env);
  const resolvedCatalog = catalog ?? loadCatalog(sourceRoot, env);
  const { manifest: existingManifest } = loadManifest(paths.manifest);
  const manifestIndex = indexManifestEntries(existingManifest);

  const orchestrators = [...new Set([...(existingManifest?.orchestrators ?? []), ...selections.orchestrators])];
  const genericFile = selectGenericFile(selections.genericFile, existingManifest, env);
  const adapters = orchestrators.map((id) => {
    const adapter = resolvedCatalog.orchestratorById.get(id);
    if (!adapter) {
      throw makeUsageError(`Unknown orchestrator "${id}".`);
    }
    return adapter;
  });

  const appItems = planAppItems({ sourceRoot, paths, manifestIndex, flags });
  const configItem = planConfigItem({ paths, selections, manifestIndex, flags });
  const blockItems = planPolicyAndRuleBlocks({
    sourceRoot,
    adapters,
    genericFile,
    env,
    manifestIndex,
    flags,
  });
  const skillItems = planSkillItems({
    sourceRoot,
    adapters,
    env,
    manifestIndex,
    flags,
  });

  const items = [...appItems, configItem, ...blockItems, ...skillItems];
  const counts = { create: 0, update: 0, remove: 0, skip: 0 };
  for (const item of items) {
    counts[item.action] += 1;
  }

  const codexRuleItems = items.filter((item) => item.category === "rule-block" && item.requiresSeparateApproval);
  const hasAppChanges = appItems.some((item) => item.action === "update" || item.action === "remove");

  return {
    mode: "install",
    version: resolvedCatalog.version,
    sourceRoot: path.resolve(sourceRoot),
    paths,
    orchestrators,
    genericFile,
    existingManifest,
    items,
    counts,
    codexRuleItems,
    hasAppChanges,
  };
}

function formatPlanLine(item) {
  const tag = item.action.toUpperCase().padEnd(6, " ");
  const linkedTo = canonicalPathKey(item.realPath) === canonicalPathKey(item.targetPath) ? "" : ` -> ${item.realPath}`;
  return `  ${tag} ${item.targetPath}${linkedTo} — ${item.reason}`;
}

export function formatPlan(plan) {
  const lines = [];
  const heading = plan.mode === "uninstall" ? "CLi-Harness uninstall plan:" : `CLi-Harness install plan (v${plan.version}):`;
  lines.push(heading);

  // The files a user edits by hand come last, where a long plan leaves them visible above the prompt.
  const regularItems = plan.items.filter((item) => !item.requiresSeparateApproval);
  const isUserFile = (item) => item.category === "config" || item.category === "policy" || item.category === "rule-block";
  for (const item of [...regularItems.filter((entry) => !isUserFile(entry)), ...regularItems.filter(isUserFile)]) {
    lines.push(formatPlanLine(item));
  }

  if (plan.codexRuleItems && plan.codexRuleItems.length > 0) {
    lines.push("");
    lines.push("Codex sandbox rules (requires separate approval):");
    for (const item of plan.codexRuleItems) {
      lines.push(formatPlanLine(item));
    }
  }

  lines.push("");
  lines.push(
    `Totals: ${plan.counts.create} create, ${plan.counts.update} update, ${plan.counts.remove} remove, ${plan.counts.skip} skip`,
  );
  return `${lines.join("\n")}\n`;
}
