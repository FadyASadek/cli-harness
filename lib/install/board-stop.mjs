import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const BOARD_STOP_TIMEOUT_MS = 15_000;

// The installed copy may be damaged, so the installer's own board command stops the server.
export function stopInstalledBoard({ paths, sourceRoot, env = process.env }) {
  if (!fs.existsSync(paths.app)) {
    return { invoked: false, stopped: false, output: "" };
  }
  const boardCliPath = path.join(sourceRoot, "live-board", "board-cli.mjs");

  const outcome = spawnSync(process.execPath, [boardCliPath, "stop"], {
    env,
    stdio: "pipe",
    timeout: BOARD_STOP_TIMEOUT_MS,
    windowsHide: true,
    encoding: "utf8",
  });

  if (outcome.error) {
    const err = new Error(`Failed to run board-cli stop: ${outcome.error.message}`);
    err.code = "ERR_BOARD_STOP_FAILED";
    throw err;
  }
  if (outcome.status !== 0) {
    const detail = (outcome.stderr || outcome.stdout || `exit code ${outcome.status}`).trim();
    const err = new Error(`board-cli stop failed (${detail}). Aborting before modifying app/.`);
    err.code = "ERR_BOARD_STOP_FAILED";
    throw err;
  }

  return {
    invoked: true,
    stopped: true,
    output: (outcome.stdout || "").trim(),
  };
}
