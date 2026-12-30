import { readFileSync } from "node:fs";
import http from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { computePageCsp, STRICT_API_CSP } from "../../live-board/lib/csp.mjs";
import { BOARD_APP_ID, BOARD_VERSION } from "../../live-board/lib/server-health.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const PAGE_HTML_PATH = resolve(HERE, "../../live-board/index.html");

const ALLOWED_API_SITES = new Set(["same-origin", "none"]);

export async function startFixtureServer(initialState) {
  let stateProvider = typeof initialState === "function" ? initialState : () => initialState;
  let failureMode = null;
  let stateRequestCount = 0;
  const openSockets = new Set();

  const html = readFileSync(PAGE_HTML_PATH, "utf8");
  const pageCsp = computePageCsp(html);

  const server = http.createServer((req, res) => {
    const port = server.address().port;
    const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    const host = (req.headers.host || "").toLowerCase();

    if (!allowedHosts.has(host)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden host");
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, {
        Allow: "GET, HEAD",
        "Content-Type": "text/plain; charset=utf-8",
      });
      res.end("Method Not Allowed");
      return;
    }

    const parsed = new URL(req.url || "/", `http://${host}`);
    const fetchSite = req.headers["sec-fetch-site"];
    if (parsed.pathname.startsWith("/api/")) {
      if (fetchSite !== undefined && !ALLOWED_API_SITES.has(String(fetchSite).toLowerCase())) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Forbidden fetch site");
        return;
      }
    } else if (String(fetchSite || "").toLowerCase() === "cross-site") {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden cross-site request");
      return;
    }

    const baseHeaders = {
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Security-Policy": STRICT_API_CSP,
    };

    if (parsed.pathname === "/" || parsed.pathname === "/index.html") {
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Security-Policy": pageCsp,
        "Content-Type": "text/html; charset=utf-8",
      });
      res.end(req.method === "HEAD" ? undefined : html);
      return;
    }

    if (parsed.pathname === "/api/health") {
      const body = JSON.stringify({
        app: BOARD_APP_ID,
        version: BOARD_VERSION,
        pid: process.pid,
        startId: 1,
      });
      res.writeHead(200, { ...baseHeaders, "Content-Type": "application/json; charset=utf-8" });
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }

    if (parsed.pathname === "/api/state") {
      stateRequestCount += 1;
      if (failureMode === "destroy") {
        req.socket.destroy();
        return;
      }
      if (failureMode === "http500") {
        res.writeHead(500, { ...baseHeaders, "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "fixture server failure" }));
        return;
      }
      if (failureMode === "badJson") {
        res.writeHead(200, { ...baseHeaders, "Content-Type": "application/json; charset=utf-8" });
        res.end("{not-valid-json");
        return;
      }
      if (failureMode === "hang") return;

      const body = JSON.stringify(stateProvider(stateRequestCount));
      res.writeHead(200, { ...baseHeaders, "Content-Type": "application/json; charset=utf-8" });
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }

    res.writeHead(404, { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  });

  server.on("connection", (socket) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    port,
    baseUrl,
    pageCsp,
    setState(next) {
      stateProvider = typeof next === "function" ? next : () => next;
    },
    setFailure(mode) {
      failureMode = mode;
    },
    getStateRequestCount() {
      return stateRequestCount;
    },
    async close() {
      for (const socket of openSockets) socket.destroy();
      openSockets.clear();
      await new Promise((resolveClose) => server.close(() => resolveClose()));
    },
  };
}
