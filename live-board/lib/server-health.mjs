import fs from "node:fs";
import http from "node:http";

import { DEFAULT_CONFIG, loadConfig } from "../../lib/config.mjs";

const DEFAULT_PROBE_TIMEOUT_MS = 1_500;
const MAX_HEALTH_BYTES = 64 * 1024;

export const BOARD_APP_ID = "cli-harness-board";
export const BOARD_VERSION = JSON.parse(
  fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
).version;

function parseEnvPortOverride(rawPort) {
  if (rawPort === undefined || rawPort === null || String(rawPort).trim() === "") return null;
  const trimmed = String(rawPort).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new RangeError(`Invalid CLI_HARNESS_PORT: ${String(rawPort)}`);
  }
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(`Invalid CLI_HARNESS_PORT: ${String(rawPort)}`);
  }
  return port;
}

export function resolveBoardPort(env = process.env) {
  try {
    return loadConfig(env).config.board.port;
  } catch (err) {
    if (err?.code === "ERR_INVALID_CONFIG") {
      return parseEnvPortOverride(env?.CLI_HARNESS_PORT) ?? DEFAULT_CONFIG.board.port;
    }
    throw err;
  }
}

export function probeBoardHealth(port, { timeoutMs = DEFAULT_PROBE_TIMEOUT_MS } = {}) {
  return new Promise((resolveProbe) => {
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      resolveProbe(outcome);
    };

    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/api/health",
        method: "GET",
        agent: false,
        headers: {
          Host: `127.0.0.1:${port}`,
          Connection: "close",
        },
      },
      (res) => {
        const chunks = [];
        let totalLen = 0;
        res.on("data", (chunk) => {
          totalLen += chunk.length;
          if (totalLen <= MAX_HEALTH_BYTES) chunks.push(chunk);
        });
        res.on("end", () => {
          if (res.statusCode !== 200) {
            finish({ status: "foreign", reason: `HTTP ${res.statusCode} on /api/health` });
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (parsed?.app === BOARD_APP_ID && Number.isInteger(parsed.pid) && parsed.pid > 0) {
              finish({
                status: BOARD_APP_ID,
                pid: parsed.pid,
                version: typeof parsed.version === "string" ? parsed.version : null,
                startId:
                  typeof parsed.startId === "number" && Number.isFinite(parsed.startId)
                    ? parsed.startId
                    : null,
              });
              return;
            }
          } catch {
            // Non-JSON payload indicates another service owns the port.
          }
          finish({ status: "foreign", reason: "unexpected /api/health payload" });
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish({ status: "timeout", reason: "health check timed out" });
    });

    req.on("error", (err) => {
      if (err?.code === "ECONNREFUSED") {
        finish({ status: "unused" });
        return;
      }
      finish({ status: "foreign", reason: err?.code || err?.message || "connection error" });
    });

    req.end();
  });
}
