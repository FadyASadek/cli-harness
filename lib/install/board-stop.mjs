import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const BOARD_STOP_TIMEOUT_MS = 15_000;

export function stopInstalledBoard({ paths, env = process.env }) {
  const boardCliPath = path.join(paths.app, "live-board", "board-cli.mjs");
  let stat;
  try {
    stat = fs.statSync(boardCliPath);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return { invoked: false, stopped: false, output: "" };
    }
    throw err;
  }
  if (!stat.isFile()) {
    return { invoked: false, stopped: false, output: "" };
  }

  const outcome = spawnSync(process.execPath, [boardCliPath, "stop"], {
    env,
    stdio: "pipe",
    timeout: BOARD_STOP_TIMEOUT_MS,
    windowsHide: true,
    encoding: "utf8",
  });

  if (outcome.error) {
    const err = new Error(`Failed to run installed board-cli stop: ${outcome.error.message}`);
    err.code = "ERR_BOARD_STOP_FAILED";
    throw err;
  }
  if (outcome.status !== 0) {
    const detail = (outcome.stderr || outcome.stdout || `exit code ${outcome.status}`).trim();
    const err = new Error(`Installed board-cli stop failed (${detail}). Aborting before modifying app/.`);
    err.code = "ERR_BOARD_STOP_FAILED";
    throw err;
  }

  return {
    invoked: true,
    stopped: true,
    output: (outcome.stdout || "").trim(),
  };
}
