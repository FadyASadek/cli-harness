import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

function resolveFromPath(names) {
  const pathEnv = process.env.PATH || process.env.Path || "";
  const dirs = pathEnv.split(delimiter).filter(Boolean);
  const found = [];
  for (const dir of dirs) {
    for (const name of names) {
      found.push(join(dir, name));
    }
  }
  return found;
}

function getPlatformBrowserCandidates() {
  const envOverride = process.env.CLI_HARNESS_BROWSER ? [process.env.CLI_HARNESS_BROWSER] : [];
  if (process.platform === "win32") {
    return [
      ...envOverride,
      join(process.env.ProgramFiles || "C:\\Program Files", "Google\\Chrome\\Application\\chrome.exe"),
      join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Google\\Chrome\\Application\\chrome.exe"),
      join(process.env.LocalAppData || "", "Google\\Chrome\\Application\\chrome.exe"),
      join(process.env.ProgramFiles || "C:\\Program Files", "Microsoft\\Edge\\Application\\msedge.exe"),
      join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft\\Edge\\Application\\msedge.exe"),
      join(process.env.LocalAppData || "", "Chromium\\Application\\chrome.exe"),
    ].filter(Boolean);
  }
  if (process.platform === "darwin") {
    return [
      ...envOverride,
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ].filter(Boolean);
  }
  return [
    ...envOverride,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
    "/snap/bin/chromium",
    ...resolveFromPath(["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"]),
  ].filter(Boolean);
}

export function findBrowserExecutable() {
  for (const candidate of getPlatformBrowserCandidates()) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function removeDirWithRetries(dir) {
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      // Browser child processes on Windows can release profile locks slightly after exit.
      Atomics.wait(sleepBuf, 0, 0, 120);
    }
  }
}

class CdpConnection {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.sessionListeners = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", (err) => reject(err.error || new Error("WebSocket error")), { once: true });
      ws.addEventListener("message", (event) => {
        const msg = JSON.parse(String(event.data));
        if (msg.id !== undefined) {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
          else entry.resolve(msg.result);
          return;
        }
        const key = msg.sessionId || "";
        const listeners = this.sessionListeners.get(key);
        if (listeners) {
          for (const fn of listeners) fn(msg.method, msg.params || {});
        }
      });
      ws.addEventListener("close", () => {
        for (const entry of this.pending.values()) {
          entry.reject(new Error(`CDP socket closed during ${entry.method}`));
        }
        this.pending.clear();
      });
    });
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify(payload));
    });
  }

  onSessionEvent(sessionId, listener) {
    const key = sessionId || "";
    if (!this.sessionListeners.has(key)) this.sessionListeners.set(key, new Set());
    this.sessionListeners.get(key).add(listener);
    return () => {
      const set = this.sessionListeners.get(key);
      if (set) set.delete(listener);
    };
  }

  close() {
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) this.ws.close();
  }
}

// The first start on a fresh CI machine reads the whole browser from a cold disk.
const BROWSER_START_LIMIT_MS = 60_000;

export async function launchHeadlessBrowser() {
  const executable = findBrowserExecutable();
  if (!executable) return null;

  const userDataDir = mkdtempSync(join(tmpdir(), "cli-harness-cdp-"));
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-sync",
    "--disable-translate",
    "--metrics-recording-only",
    "--mute-audio",
    "--disable-dev-shm-usage",
    "--window-size=1280,900",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "about:blank",
  ];
  if (process.platform === "linux" && process.env.CI) {
    args.push("--no-sandbox");
  }

  const proc = spawn(executable, args, {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let stderrBuf = "";
  let wsUrl = null;
  proc.stderr.on("data", (chunk) => {
    stderrBuf += chunk.toString("utf8");
    const match = stderrBuf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/);
    if (match) wsUrl = match[1];
  });

  const deadline = Date.now() + BROWSER_START_LIMIT_MS;
  const activePortFile = join(userDataDir, "DevToolsActivePort");
  while (!wsUrl && Date.now() < deadline) {
    if (proc.exitCode !== null) {
      removeDirWithRetries(userDataDir);
      throw new Error(`Browser exited early (${proc.exitCode}): ${stderrBuf}`);
    }
    if (existsSync(activePortFile)) {
      try {
        const lines = readFileSync(activePortFile, "utf8").trim().split(/\r?\n/);
        if (lines.length >= 2 && lines[0] && lines[1]) {
          wsUrl = `ws://127.0.0.1:${lines[0].trim()}${lines[1].trim()}`;
          break;
        }
      } catch {
        // File may still be flushing.
      }
    }
    await sleep(50);
  }

  if (!wsUrl) {
    proc.kill();
    removeDirWithRetries(userDataDir);
    throw new Error(`Timed out waiting for DevTools WebSocket. stderr: ${stderrBuf}`);
  }

  const cdp = new CdpConnection(wsUrl);
  await cdp.connect();

  async function newPage(options = {}) {
    const { width = 1280, height = 900, colorScheme = "light", allowedOrigin = null } = options;

    const { browserContextId } = await cdp.send("Target.createBrowserContext");
    const { targetId } = await cdp.send("Target.createTarget", {
      url: "about:blank",
      browserContextId,
      width,
      height,
    });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });

    const exceptions = [];
    const consoleErrors = [];
    const cspViolations = [];
    const externalRequests = [];
    let loadResolvers = [];

    const unsubscribe = cdp.onSessionEvent(sessionId, (method, params) => {
      if (method === "Page.loadEventFired") {
        const pending = loadResolvers;
        loadResolvers = [];
        for (const fn of pending) fn();
      } else if (method === "Runtime.exceptionThrown") {
        const details = params.exceptionDetails || {};
        exceptions.push(details.text || details.exception?.description || "Unknown exception");
      } else if (method === "Runtime.consoleAPICalled") {
        if (params.type === "error") {
          const text = (params.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
          consoleErrors.push(text);
        }
      } else if (method === "Log.entryAdded") {
        const entry = params.entry || {};
        const text = entry.text || "";
        if (entry.source === "security" || /Content Security Policy/i.test(text)) {
          cspViolations.push(text);
        } else if (entry.level === "error") {
          consoleErrors.push(text);
        }
      } else if (method === "Network.requestWillBeSent") {
        const reqUrl = params.request?.url || "";
        if ((reqUrl.startsWith("http://") || reqUrl.startsWith("https://")) && allowedOrigin && !reqUrl.startsWith(allowedOrigin)) {
          externalRequests.push(reqUrl);
        }
      }
    });

    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Page.bringToFront", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);
    await cdp.send("Log.enable", {}, sessionId);
    await cdp.send("Network.enable", {}, sessionId);
    await cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { width, height, deviceScaleFactor: 1, mobile: width <= 480 },
      sessionId,
    );
    await cdp.send(
      "Emulation.setEmulatedMedia",
      { features: [{ name: "prefers-color-scheme", value: colorScheme }] },
      sessionId,
    );

    const page = {
      exceptions,
      consoleErrors,
      cspViolations,
      externalRequests,

      async setViewport(w, h) {
        await cdp.send(
          "Emulation.setDeviceMetricsOverride",
          { width: w, height: h, deviceScaleFactor: 1, mobile: w <= 480 },
          sessionId,
        );
      },

      async setColorScheme(scheme) {
        await cdp.send(
          "Emulation.setEmulatedMedia",
          { features: [{ name: "prefers-color-scheme", value: scheme }] },
          sessionId,
        );
      },

      async goto(url) {
        const loaded = new Promise((resolve) => {
          loadResolvers.push(resolve);
        });
        await cdp.send("Page.navigate", { url }, sessionId);
        await Promise.race([
          loaded,
          sleep(10_000).then(() => {
            throw new Error(`Timed out waiting for navigation to ${url}`);
          }),
        ]);
      },

      async reload() {
        const loaded = new Promise((resolve) => {
          loadResolvers.push(resolve);
        });
        await cdp.send("Page.reload", {}, sessionId);
        await Promise.race([
          loaded,
          sleep(10_000).then(() => {
            throw new Error("Timed out waiting for reload");
          }),
        ]);
      },

      async evaluate(fnOrCode, ...evalArgs) {
        const expression =
          typeof fnOrCode === "function"
            ? `(${fnOrCode.toString()})(${evalArgs.map((a) => JSON.stringify(a)).join(",")})`
            : String(fnOrCode);
        const result = await cdp.send(
          "Runtime.evaluate",
          { expression, returnByValue: true, awaitPromise: true, userGesture: true },
          sessionId,
        );
        if (result.exceptionDetails) {
          throw new Error(
            result.exceptionDetails.exception?.description || result.exceptionDetails.text || "Evaluation error",
          );
        }
        return result.result?.value;
      },

      async waitFor(predicateFn, timeoutMs = 8_000, ...predArgs) {
        const end = Date.now() + timeoutMs;
        let lastErr = null;
        while (Date.now() < end) {
          try {
            const val = await page.evaluate(predicateFn, ...predArgs);
            if (val) return val;
          } catch (err) {
            lastErr = err;
          }
          await sleep(40);
        }
        throw new Error(`waitFor timed out after ${timeoutMs}ms${lastErr ? `: ${lastErr.message}` : ""}`);
      },

      async pressKey(key, code = key) {
        const keyMap = {
          Enter: { keyCode: 13, text: "\r" },
          " ": { keyCode: 32, text: " " },
          ArrowLeft: { keyCode: 37 },
          ArrowUp: { keyCode: 38 },
          ArrowRight: { keyCode: 39 },
          ArrowDown: { keyCode: 40 },
          Home: { keyCode: 36 },
          End: { keyCode: 35 },
        };
        const meta = keyMap[key] || {};
        await cdp.send(
          "Input.dispatchKeyEvent",
          {
            type: "rawKeyDown",
            key,
            code,
            windowsVirtualKeyCode: meta.keyCode || 0,
            nativeVirtualKeyCode: meta.keyCode || 0,
          },
          sessionId,
        );
        if (meta.text) {
          await cdp.send(
            "Input.dispatchKeyEvent",
            {
              type: "char",
              text: meta.text,
              unmodifiedText: meta.text,
              key,
              code,
              windowsVirtualKeyCode: meta.keyCode || 0,
              nativeVirtualKeyCode: meta.keyCode || 0,
            },
            sessionId,
          );
        }
        await cdp.send(
          "Input.dispatchKeyEvent",
          {
            type: "keyUp",
            key,
            code,
            windowsVirtualKeyCode: meta.keyCode || 0,
            nativeVirtualKeyCode: meta.keyCode || 0,
          },
          sessionId,
        );
      },

      async screenshot(outputPath, { fullPage = true } = {}) {
        mkdirSync(dirname(outputPath), { recursive: true });
        const params = { format: "png", captureBeyondViewport: fullPage };
        if (fullPage) {
          const metrics = await cdp.send("Page.getLayoutMetrics", {}, sessionId);
          const contentSize = metrics.cssContentSize || metrics.contentSize;
          const visualVp = metrics.cssVisualViewport || metrics.visualViewport;
          if (contentSize && visualVp) {
            params.clip = {
              x: 0,
              y: 0,
              width: Math.max(1, Math.ceil(visualVp.clientWidth)),
              height: Math.max(1, Math.ceil(contentSize.height)),
              scale: 1,
            };
          }
        }
        const { data } = await cdp.send("Page.captureScreenshot", params, sessionId);
        writeFileSync(outputPath, Buffer.from(data, "base64"));
      },

      async close() {
        unsubscribe();
        try {
          await cdp.send("Target.closeTarget", { targetId });
        } catch {
          // Target may already be closed.
        }
        try {
          await cdp.send("Target.disposeBrowserContext", { browserContextId });
        } catch {
          // Context may already be disposed.
        }
      },
    };

    return page;
  }

  async function close() {
    try {
      await cdp.send("Browser.close");
    } catch {
      // Browser may already be closing.
    }
    cdp.close();
    const exited = await Promise.race([
      new Promise((resolve) => {
        if (proc.exitCode !== null) resolve(true);
        else proc.once("exit", () => resolve(true));
      }),
      sleep(3_000).then(() => false),
    ]);
    if (!exited && proc.exitCode === null) {
      proc.kill();
      await Promise.race([
        new Promise((resolve) => proc.once("exit", () => resolve(true))),
        sleep(2_000),
      ]);
    }
    removeDirWithRetries(userDataDir);
  }

  return { newPage, close, pid: proc.pid };
}
