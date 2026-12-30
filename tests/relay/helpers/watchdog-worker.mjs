#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function parseLogFileArg(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--log-file" && argv[index + 1]) {
      return argv[index + 1];
    }
  }
  return null;
}

function loadConfig() {
  const raw = process.env.WATCHDOG_WORKER_CONFIG;
  if (!raw) return {};
  return raw.trim().startsWith("{") ? JSON.parse(raw) : JSON.parse(fs.readFileSync(raw, "utf8"));
}

function writeAtomicJson(filePath, data) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const temp = `${resolved}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(temp, resolved);
}

function spawnChildren(spec) {
  if (!spec) return [];
  const count = Math.max(1, Number(spec.count ?? 1));
  const delayMs = Math.max(100, Number(spec.delayMs ?? 60_000));
  const ignoreSigterm = Boolean(spec.ignoreSigterm);
  const holdPipes = Boolean(spec.holdPipes);
  const script = [
    ignoreSigterm ? 'process.on("SIGTERM", () => {});' : "",
    `const t = setTimeout(() => process.exit(0), ${delayMs});`,
    "t.ref();",
  ].join("\n");

  const children = [];
  for (let index = 0; index < count; index += 1) {
    const child = spawn(process.execPath, ["-e", script], {
      stdio: holdPipes ? ["ignore", "inherit", "inherit"] : "ignore",
      detached: holdPipes,
      windowsHide: true,
      env: process.env,
    });
    if (holdPipes) child.unref();
    children.push(child);
  }
  return children;
}

function applyLogStep(logFile, step) {
  if (!logFile) return;
  const resolved = path.resolve(logFile);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  if (typeof step === "string") {
    fs.appendFileSync(resolved, step, "utf8");
    return;
  }
  if (step && typeof step === "object") {
    if (step.truncate) {
      fs.writeFileSync(resolved, step.text ?? "", "utf8");
    } else {
      fs.appendFileSync(resolved, step.text ?? "", "utf8");
    }
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const cfg = loadConfig();
  const logFile = parseLogFileArg(argv) ?? cfg.logFile ?? null;

  if (cfg.ignoreSigterm) {
    process.on("SIGTERM", () => {});
  }

  const children = spawnChildren(cfg.spawnChild);
  if (cfg.pidsFile) {
    writeAtomicJson(cfg.pidsFile, {
      pid: process.pid,
      ppid: process.ppid,
      childPids: children.map((child) => child.pid).filter(Boolean),
    });
  }

  if (logFile && typeof cfg.initialLogText === "string" && cfg.initialLogText.length > 0) {
    fs.mkdirSync(path.dirname(path.resolve(logFile)), { recursive: true });
    fs.writeFileSync(path.resolve(logFile), cfg.initialLogText, "utf8");
  }

  if (cfg.readyFile) {
    fs.mkdirSync(path.dirname(path.resolve(cfg.readyFile)), { recursive: true });
    fs.writeFileSync(path.resolve(cfg.readyFile), "ready\n", "utf8");
  }

  if (cfg.exitImmediatelyWithPipeHolder) {
    process.exit(Number(cfg.exitCode ?? 0));
  }

  const mode = cfg.mode ?? "silent";
  const intervalMs = Math.max(20, Number(cfg.intervalMs ?? 250));
  const durationMs = Math.max(50, Number(cfg.durationMs ?? 3_000));
  const logSteps = Array.isArray(cfg.logSteps) && cfg.logSteps.length > 0 ? cfg.logSteps : ["active log line\n"];
  let tick = 0;

  await new Promise((resolve) => {
    const startAt = Date.now();
    const timer = setInterval(() => {
      if (cfg.stopFile && fs.existsSync(cfg.stopFile)) {
        clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - startAt >= durationMs) {
        clearInterval(timer);
        resolve();
        return;
      }
      tick += 1;
      if (mode === "stdout-pulse") {
        process.stdout.write(`pulse ${tick}\n`);
      } else if (mode === "stderr-pulse") {
        process.stderr.write(`err pulse ${tick}\n`);
      } else if (mode === "log-pulse") {
        applyLogStep(logFile, logSteps[(tick - 1) % logSteps.length]);
      } else if (mode === "file-pulse" && cfg.pulseFile) {
        const target = path.resolve(cfg.pulseFile);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, `file pulse ${tick}\n`, "utf8");
      }
    }, intervalMs);
  });

  if (cfg.finalStdout !== undefined) {
    process.stdout.write(cfg.finalStdout);
  } else if (mode !== "stdout-pulse" && mode !== "silent") {
    process.stdout.write("completed after activity\n");
  }

  for (const child of children) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Child already exited.
    }
  }
  process.exit(Number(cfg.exitCode ?? 0));
}

main();
