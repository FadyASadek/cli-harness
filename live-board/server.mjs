import fs from "node:fs";
import http from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { currentHostId, queryProcesses as defaultQueryProcesses } from "../lib/process-table.mjs";
import { listRuns, pruneRuns, sweepRuns } from "../lib/run-records.mjs";
import { createStateCollector } from "./lib/board-state.mjs";
import { computePageCsp, STRICT_API_CSP } from "./lib/csp.mjs";
import { isPidAlive } from "./lib/lock-file.mjs";
import { BOARD_APP_ID, BOARD_VERSION, probeBoardHealth, resolveBoardPort } from "./lib/server-health.mjs";
import {
  getCurrentProcessStartId,
  removeServerStateIfOwned,
  writeServerState,
} from "./lib/server-state.mjs";

const BIND_HOST = "127.0.0.1";
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
const DEFAULT_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_PAGE_ACTIVE_WINDOW_MS = 30_000;
const ORPHAN_CONFIRM_MS = 5_000;
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_INDEX_PATH = join(MODULE_DIR, "index.html");
const ALLOWED_API_FETCH_SITES = new Set(["same-origin", "none"]);

const BASE_SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
};

function isFiniteNumber(candidate) {
  return typeof candidate === "number" && Number.isFinite(candidate);
}

function sendResponse(res, method, { statusCode, contentType, body, csp = STRICT_API_CSP, extraHeaders = {} }) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
  res.writeHead(statusCode, {
    ...BASE_SECURITY_HEADERS,
    "Content-Security-Policy": csp,
    "Content-Type": contentType,
    "Content-Length": payload.length,
    ...extraHeaders,
  });
  if (method === "HEAD") {
    res.end();
    return;
  }
  res.end(payload);
}

function isAllowedHostHeader(hostHeader, boundPort) {
  if (typeof hostHeader !== "string" || hostHeader.length === 0) return false;
  const normalized = hostHeader.trim().toLowerCase();
  return normalized === `127.0.0.1:${boundPort}` || normalized === `localhost:${boundPort}`;
}

function isAllowedFetchSite(headers, isApiRoute) {
  const raw = headers["sec-fetch-site"];
  if (raw === undefined) return true;
  if (typeof raw !== "string") return false;
  const normalized = raw.trim().toLowerCase();
  if (isApiRoute) return ALLOWED_API_FETCH_SITES.has(normalized);
  return normalized !== "cross-site";
}

function hasUnsafePathCharacters(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.startsWith("/")) return true;
  if (rawPath.includes("\0") || rawPath.includes("\\") || rawPath.includes("..")) return true;
  return /%2e|%5c|%00/i.test(rawPath);
}

function extractSafePathname(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.startsWith("/")) return null;
  const queryIndex = rawUrl.indexOf("?");
  const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
  if (hasUnsafePathCharacters(rawPath)) return null;
  try {
    return new URL(rawUrl, "http://127.0.0.1").pathname;
  } catch {
    return null;
  }
}

function isResponseClosed(req, res) {
  return Boolean(res.destroyed || res.writableEnded || res.closed || req.socket?.destroyed);
}

function createIndexLoader(indexPath) {
  let cached = null;
  return function loadIndex() {
    let stat;
    try {
      stat = fs.statSync(indexPath);
    } catch {
      cached = null;
      return null;
    }
    if (!stat.isFile()) {
      cached = null;
      return null;
    }
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached;
    }
    try {
      const buffer = fs.readFileSync(indexPath);
      const csp = computePageCsp(buffer.toString("utf8"));
      cached = { mtimeMs: stat.mtimeMs, size: stat.size, buffer, csp };
      return cached;
    } catch {
      cached = null;
      return null;
    }
  };
}

function hasMissingLocalRelay(env, localHostId) {
  for (const record of listRuns(env)) {
    if (record.status !== "running" || record.hostId !== localHostId || record.terminateRefused) continue;
    if (isFiniteNumber(record.relayMissingSince)) return true;
    if (!Number.isInteger(record.relayPid) || record.relayPid <= 0) return true;
    if (!isPidAlive(record.relayPid)) return true;
  }
  return false;
}

async function routeBoardRequest(req, res, ctx) {
  const method = req.method || "";
  if (method !== "GET" && method !== "HEAD") {
    sendResponse(res, method, {
      statusCode: 405,
      contentType: "text/plain; charset=utf-8",
      body: "Method Not Allowed\n",
      extraHeaders: { Allow: "GET, HEAD" },
    });
    return;
  }

  if (!isAllowedHostHeader(req.headers.host, ctx.boundPort)) {
    sendResponse(res, method, {
      statusCode: 403,
      contentType: "text/plain; charset=utf-8",
      body: "Forbidden: invalid Host header\n",
    });
    return;
  }

  const pathname = extractSafePathname(req.url);
  if (pathname === null) {
    sendResponse(res, method, {
      statusCode: 400,
      contentType: "text/plain; charset=utf-8",
      body: "Bad Request\n",
    });
    return;
  }

  const isApiRoute = pathname.startsWith("/api/");
  if (!isAllowedFetchSite(req.headers, isApiRoute)) {
    sendResponse(res, method, {
      statusCode: 403,
      contentType: "text/plain; charset=utf-8",
      body: "Forbidden: cross-site request refused\n",
    });
    return;
  }

  if (pathname === "/") {
    const loaded = ctx.loadIndex();
    if (!loaded) {
      sendResponse(res, method, {
        statusCode: 503,
        contentType: "text/plain; charset=utf-8",
        body: "Live board page (index.html) is not available.\n",
      });
      return;
    }
    sendResponse(res, method, {
      statusCode: 200,
      contentType: "text/html; charset=utf-8",
      body: loaded.buffer,
      csp: loaded.csp,
    });
    return;
  }

  if (pathname === "/api/health") {
    sendResponse(res, method, {
      statusCode: 200,
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify({
        app: BOARD_APP_ID,
        version: ctx.version,
        pid: process.pid,
        startId: ctx.selfStartId,
      }),
    });
    return;
  }

  if (pathname === "/api/state") {
    if (isResponseClosed(req, res)) return;
    ctx.onPageRequest();
    const state = await ctx.collector.collectState();
    if (isResponseClosed(req, res)) return;
    sendResponse(res, method, {
      statusCode: 200,
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify(state),
    });
    return;
  }

  sendResponse(res, method, {
    statusCode: 404,
    contentType: "text/plain; charset=utf-8",
    body: "Not Found\n",
  });
}

export function createBoardServer({
  port,
  env = process.env,
  indexPath = DEFAULT_INDEX_PATH,
  queryProcesses = defaultQueryProcesses,
  sweepIntervalMs = DEFAULT_SWEEP_INTERVAL_MS,
  pruneIntervalMs = DEFAULT_PRUNE_INTERVAL_MS,
  pageActiveWindowMs = DEFAULT_PAGE_ACTIVE_WINDOW_MS,
  now = () => Date.now(),
  processCacheTtlMs,
  version = BOARD_VERSION,
  hostId = currentHostId(),
  getSelfStartId = getCurrentProcessStartId,
  runSweep,
  runPrune = ({ currentNow }) => pruneRuns({ env, now: currentNow }),
} = {}) {
  const resolvedPort = port !== undefined ? port : resolveBoardPort(env);
  const collector = createStateCollector({ queryProcesses, env, now, processCacheTtlMs, hostId });
  const loadIndex = createIndexLoader(indexPath);
  const executeSweep =
    runSweep ??
    (() => sweepRuns({ env, query: queryProcesses, now, confirmMs: ORPHAN_CONFIRM_MS, hostId }));

  let boundPort = resolvedPort;
  let selfStartId = null;
  let stateOwner = null;
  let sweepTimer = null;
  let sweepActive = false;
  let lastPageRequestAt = null;
  let lastPruneAt = null;

  async function runMaintenanceSweep() {
    if (sweepActive) return;
    sweepActive = true;
    const currentNow = now();
    try {
      const pageRecentlyAsked =
        lastPageRequestAt !== null && currentNow - lastPageRequestAt <= pageActiveWindowMs;
      if (pageRecentlyAsked || hasMissingLocalRelay(env, hostId)) {
        await executeSweep();
      }
    } catch {
      // Maintenance sweep errors must never interrupt serving board state.
    }
    try {
      if (lastPruneAt === null || currentNow - lastPruneAt >= pruneIntervalMs) {
        runPrune({ currentNow });
        lastPruneAt = currentNow;
      }
    } catch {
      // Best-effort retention pruning.
    } finally {
      sweepActive = false;
    }
  }

  const server = http.createServer((req, res) => {
    if (isResponseClosed(req, res)) return;
    const requestCtx = {
      boundPort,
      version,
      selfStartId,
      loadIndex,
      collector,
      onPageRequest: () => {
        lastPageRequestAt = now();
      },
    };
    routeBoardRequest(req, res, requestCtx).catch(() => {
      if (!res.headersSent && !res.destroyed) {
        sendResponse(res, req.method || "GET", {
          statusCode: 500,
          contentType: "text/plain; charset=utf-8",
          body: "Internal Server Error\n",
        });
      } else {
        res.destroy();
      }
    });
  });

  server.on("close", () => {
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  });

  async function start() {
    selfStartId = await getSelfStartId();
    return new Promise((resolveStart, rejectStart) => {
      const onError = (err) => {
        server.off("listening", onListening);
        rejectStart(err);
      };
      const onListening = () => {
        server.off("error", onError);
        const addr = server.address();
        boundPort = typeof addr === "object" && addr ? addr.port : resolvedPort;

        if (isFiniteNumber(selfStartId)) {
          try {
            writeServerState(
              { pid: process.pid, startId: selfStartId, version, port: boundPort, startedAt: now() },
              env,
            );
            stateOwner = { pid: process.pid, startId: selfStartId };
          } catch {
            stateOwner = null;
          }
        }

        try {
          const initialNow = now();
          runPrune({ currentNow: initialNow });
          lastPruneAt = initialNow;
        } catch {
          // Best-effort initial retention cleanup.
        }

        if (sweepIntervalMs > 0) {
          sweepTimer = setInterval(() => {
            void runMaintenanceSweep();
          }, sweepIntervalMs);
          sweepTimer.unref();
        }
        resolveStart({ port: boundPort, url: `http://${BIND_HOST}:${boundPort}`, startId: selfStartId });
      };

      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(resolvedPort, BIND_HOST);
    });
  }

  function close() {
    return new Promise((resolveClose) => {
      if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
      if (stateOwner) {
        removeServerStateIfOwned(stateOwner, env);
        stateOwner = null;
      }
      if (!server.listening) {
        resolveClose();
        return;
      }
      server.close(() => resolveClose());
      server.closeAllConnections?.();
    });
  }

  return {
    server,
    start,
    close,
    runMaintenanceSweep,
    get port() {
      return boundPort;
    },
    get startId() {
      return selfStartId;
    },
  };
}

function isExecutedDirectly(metaUrl) {
  if (!process.argv[1]) return false;
  return resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(metaUrl)).toLowerCase();
}

async function runCliMain() {
  let port;
  try {
    port = resolveBoardPort(process.env);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  const instance = createBoardServer({ port, env: process.env });
  try {
    await instance.start();
  } catch (err) {
    if (err?.code === "EADDRINUSE" && port > 0) {
      const probe = await probeBoardHealth(port);
      if (probe.status === BOARD_APP_ID && probe.version === BOARD_VERSION) {
        process.exitCode = 0;
        return;
      }
      if (probe.status === BOARD_APP_ID) {
        process.stderr.write(
          `Port ${port} is already in use by ${BOARD_APP_ID} version ${probe.version || "unknown"} (expected ${BOARD_VERSION}).\n`,
        );
        process.exitCode = 1;
        return;
      }
      if (probe.status === "timeout") {
        process.stderr.write(`Port ${port} is already in use and the board server did not answer /api/health.\n`);
        process.exitCode = 1;
        return;
      }
      process.stderr.write(
        `Port ${port} is already in use by another program (not ${BOARD_APP_ID}: ${probe.reason || "unknown"}).\n`,
      );
      process.exitCode = 1;
      return;
    }
    process.stderr.write(`Failed to start board server: ${err?.message || String(err)}\n`);
    process.exitCode = 1;
    return;
  }

  const shutdown = () => {
    void instance.close().then(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (isExecutedDirectly(import.meta.url)) {
  void runCliMain();
}
