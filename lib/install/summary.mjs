import path from "node:path";

import { toForwardSlashPath } from "./compiler.mjs";

function formatHomeFlag(homeArg) {
  return homeArg ? ` --home "${homeArg}"` : "";
}

function summarizeWrittenItems(items) {
  const created = items.filter((item) => item.action === "create");
  const updated = items.filter((item) => item.action === "update");
  const removed = items.filter((item) => item.action === "remove");
  const skipped = items.filter((item) => item.action === "skip");
  return { created, updated, removed, skipped };
}

export function formatInstallSummary({ outcome, paths, installScriptPath, homeArg = null }) {
  const lines = [];
  const { created, updated, removed, skipped } = summarizeWrittenItems(outcome.items);
  const homeFlag = formatHomeFlag(homeArg);
  const scriptDisplay = toForwardSlashPath(installScriptPath);
  const boardCliDisplay = toForwardSlashPath(path.join(paths.app, "live-board", "board-cli.mjs"));

  lines.push(outcome.changed ? "CLi-Harness install complete." : "CLi-Harness is already up to date.");
  lines.push(
    `Written: ${created.length} created, ${updated.length} updated, ${removed.length} removed, ${skipped.length} skipped.`,
  );

  const keyTargets = [...created, ...updated].filter((item) => item.category !== "app" && item.category !== "skill");
  if (keyTargets.length > 0) {
    lines.push("Key files updated:");
    for (const item of keyTargets) {
      lines.push(`  - ${item.targetPath} (${item.action})`);
    }
  }

  if (outcome.notices.length > 0) {
    lines.push("Notices:");
    for (const notice of outcome.notices) {
      lines.push(`  - ${notice}`);
    }
  }

  lines.push(
    outcome.backupDir
      ? `Backup: ${outcome.backupDir} (${outcome.backupCount} file(s))`
      : "Backup: none (no existing files were modified)",
  );
  lines.push(`Undo: node "${scriptDisplay}" --uninstall${homeFlag}`);
  lines.push(`Next: node "${scriptDisplay}" --check${homeFlag}`);
  if (homeArg) {
    lines.push(`Note: set CLI_HARNESS_USER_HOME to "${path.resolve(homeArg)}" when you run commands of this copy; otherwise they use your normal home folder.`);
  }
  lines.push(`Board: node "${boardCliDisplay}" open --title "<task title>"`);
  return `${lines.join("\n")}\n`;
}

export function formatUninstallSummary({ outcome, installScriptPath, homeArg = null }) {
  const lines = [];
  const homeFlag = formatHomeFlag(homeArg);
  const scriptDisplay = toForwardSlashPath(installScriptPath);

  if (!outcome.installed) {
    lines.push("No CLi-Harness installation found. Nothing was changed.");
    return `${lines.join("\n")}\n`;
  }

  const { updated, removed, skipped } = summarizeWrittenItems(outcome.items);
  lines.push(outcome.changed ? "CLi-Harness uninstall complete." : "Nothing remained to uninstall.");
  lines.push(
    `Changes: ${removed.length} removed, ${updated.length} restored, ${skipped.length} skipped.`,
  );

  if (outcome.notices.length > 0) {
    lines.push("Notices:");
    for (const notice of outcome.notices) {
      lines.push(`  - ${notice}`);
    }
  }

  lines.push(
    outcome.backupDir
      ? `Backup: ${outcome.backupDir} (${outcome.backupCount} file(s))`
      : "Backup: none",
  );
  lines.push(`Undo: reinstall with node "${scriptDisplay}"${homeFlag} or restore files from the backup folder.`);
  lines.push(`Next: node "${scriptDisplay}" --help`);
  return `${lines.join("\n")}\n`;
}
