#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function loadConfig(argv, env) {
  let config = {};
  const rawConfig = env.MOCK_WORKER_CONFIG;
  if (typeof rawConfig === "string" && rawConfig.trim().length > 0) {
    const trimmed = rawConfig.trim();
    const text = trimmed.startsWith("{") ? trimmed : fs.readFileSync(trimmed, "utf8");
    config = JSON.parse(text);
  }

  const parsedArgs = parseKnownArgs(argv);
  return {
    mode: parsedArgs.mode ?? env.MOCK_WORKER_MODE ?? config.mode ?? "text",
    exitCode: Number(parsedArgs.exitCode ?? env.MOCK_WORKER_EXIT_CODE ?? config.exitCode ?? 0),
    delayMs: Number(parsedArgs.delayMs ?? env.MOCK_WORKER_DELAY_MS ?? config.delayMs ?? 0),
    readStdin: parseBool(parsedArgs.readStdin ?? env.MOCK_WORKER_READ_STDIN ?? config.readStdin, false),
    stdout: env.MOCK_WORKER_STDOUT ?? config.stdout ?? null,
    stderr: env.MOCK_WORKER_STDERR ?? config.stderr ?? null,
    sessionId: env.MOCK_WORKER_SESSION_ID ?? config.sessionId ?? null,
    logFile: parsedArgs.logFile ?? env.MOCK_WORKER_LOG_FILE ?? config.logFile ?? null,
    lastMessageFile:
      parsedArgs.lastMessageFile ?? env.MOCK_WORKER_LAST_MESSAGE_FILE ?? config.lastMessageFile ?? null,
    logLines: parseJsonOrArray(env.MOCK_WORKER_LOG_LINES, config.logLines ?? []),
    periodMs: Number(env.MOCK_WORKER_PERIOD_MS ?? config.periodMs ?? 50),
    periodCount: Number(env.MOCK_WORKER_PERIOD_COUNT ?? config.periodCount ?? 0),
    touchFiles: parseJsonOrArray(
      parsedArgs.touchFile ? JSON.stringify([parsedArgs.touchFile]) : env.MOCK_WORKER_TOUCH_FILES,
      config.touchFiles ?? [],
    ),
    spawnChild: parseChildConfig(parsedArgs.spawnChild ?? env.MOCK_WORKER_SPAWN_CHILD ?? config.spawnChild),
    ignoreSigterm: parseBool(
      parsedArgs.ignoreSigterm ?? env.MOCK_WORKER_IGNORE_SIGTERM ?? config.ignoreSigterm,
      false,
    ),
    pidsFile: parsedArgs.pidsFile ?? env.MOCK_WORKER_PIDS_FILE ?? config.pidsFile ?? null,
    echoInvocation: parseBool(env.MOCK_WORKER_ECHO_INVOCATION ?? config.echoInvocation, false),
    versionText: env.MOCK_WORKER_VERSION ?? config.versionText ?? "1.0.0-mock",
    promptArg: parsedArgs.promptArg,
  };
}

function parseBool(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  const normalized = String(value).trim().toLowerCase();
  return normalized !== "0" && normalized !== "false";
}

function parseJsonOrArray(envRaw, fallback) {
  if (typeof envRaw === "string" && envRaw.trim().length > 0) {
    return JSON.parse(envRaw);
  }
  return Array.isArray(fallback) ? fallback : [];
}

function parseChildConfig(raw) {
  if (!raw || raw === "0" || raw === "false") return null;
  if (typeof raw === "object") return raw;
  if (typeof raw === "string" && raw.trim().startsWith("{")) return JSON.parse(raw);
  return { count: 1, delayMs: 60_000, ignoreSigterm: false };
}

function parseKnownArgs(argv) {
  const found = { promptArg: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--log-file" && argv[index + 1]) found.logFile = argv[++index];
    else if (arg === "-o" && argv[index + 1]) found.lastMessageFile = argv[++index];
    else if (arg.startsWith("--print=")) found.promptArg = arg.slice("--print=".length);
    else if (arg === "--mock-mode" && argv[index + 1]) found.mode = argv[++index];
    else if (arg === "--mock-exit" && argv[index + 1]) found.exitCode = argv[++index];
    else if (arg === "--mock-delay-ms" && argv[index + 1]) found.delayMs = argv[++index];
    else if (arg === "--mock-read-stdin") found.readStdin = true;
    else if (arg === "--mock-ignore-sigterm") found.ignoreSigterm = true;
    else if (arg === "--mock-spawn-child") found.spawnChild = true;
    else if (arg === "--mock-touch" && argv[index + 1]) found.touchFile = argv[++index];
    else if (arg === "--mock-pids-file" && argv[index + 1]) found.pidsFile = argv[++index];
  }
  return found;
}

function readAllStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", () => resolve(""));
  });
}

function writeAtomicSimple(filePath, payload) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tempPath = `${resolved}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  fs.renameSync(tempPath, resolved);
}

function touchRequestedFiles(files) {
  for (const target of files) {
    const resolved = path.resolve(process.cwd(), target);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, `touched by mock-worker ${process.pid}\n`, "utf8");
  }
}

function writeRequestedLog(logFile, logLines, sessionId) {
  if (!logFile) return;
  const resolved = path.resolve(logFile);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const lines = [...logLines];
  if (sessionId && lines.length === 0) {
    lines.push(`Print mode: conversation=${sessionId}`);
  }
  if (lines.length > 0) {
    fs.appendFileSync(resolved, `${lines.join("\n")}\n`, "utf8");
  }
}

function spawnMockChildren(childSpec) {
  if (!childSpec) return [];
  const count = Math.max(1, Number(childSpec.count ?? 1));
  const delayMs = Math.max(50, Number(childSpec.delayMs ?? 60_000));
  const ignoreTerm = Boolean(childSpec.ignoreSigterm);
  const script = [
    ignoreTerm ? 'process.on("SIGTERM", () => {});' : "",
    `const timer = setTimeout(() => process.exit(0), ${delayMs});`,
    "timer.ref();",
  ].join("\n");

  const children = [];
  for (let index = 0; index < count; index += 1) {
    const child = spawn(process.execPath, ["-e", script], {
      stdio: "ignore",
      windowsHide: true,
      env: process.env,
    });
    children.push(child);
  }
  return children;
}

function emitOutput(config, stdinText, argv) {
  if (config.stderr) {
    process.stderr.write(config.stderr);
  }
  if (config.mode === "silent") return "";

  if (config.stdout !== null) {
    process.stdout.write(config.stdout);
    return config.stdout;
  }

  const body = config.echoInvocation
    ? JSON.stringify({
        argv,
        stdin: stdinText,
        promptArg: config.promptArg,
        cwd: process.cwd(),
        workerEnv: process.env.CLI_HARNESS_WORKER ?? null,
        runId: process.env.CLI_HARNESS_RUN_ID ?? null,
      })
    : `mock completed${stdinText ? `: ${stdinText.trim()}` : ""}`;

  if (config.mode === "json") {
    const payload = {
      session_id: config.sessionId ?? "mock-session-1",
      result: body,
      is_error: config.exitCode !== 0,
    };
    const serialized = `${JSON.stringify(payload)}\n`;
    process.stdout.write(serialized);
    return body;
  }

  if (config.mode === "jsonl") {
    const events = [];
    if (config.sessionId) {
      events.push({ type: "thread.started", thread_id: config.sessionId, sessionID: config.sessionId });
    }
    events.push({
      type: "text",
      sessionID: config.sessionId ?? "mock-session-1",
      part: { text: body },
    });
    const serialized = `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
    process.stdout.write(serialized);
    return body;
  }

  process.stdout.write(`${body}\n`);
  return body;
}

async function runPeriodic(config) {
  const intervalMs = Math.max(10, config.periodMs);
  let tick = 0;
  await new Promise((resolve) => {
    const timer = setInterval(() => {
      tick += 1;
      process.stdout.write(`tick ${tick}\n`);
      if (config.logFile) {
        fs.appendFileSync(path.resolve(config.logFile), `mock tick ${tick}\n`, "utf8");
      }
      if (config.periodCount > 0 && tick >= config.periodCount) {
        clearInterval(timer);
        resolve();
      }
    }, intervalMs);
    if (config.delayMs > 0) {
      setTimeout(() => {
        clearInterval(timer);
        resolve();
      }, config.delayMs);
    }
  });
}

async function main() {
  const argv = process.argv.slice(2);
  if (
    !process.env.MOCK_WORKER_CONFIG &&
    !process.env.MOCK_WORKER_MODE &&
    (argv[0] === "--version" || argv[0] === "changelog")
  ) {
    process.stdout.write(`${process.env.MOCK_WORKER_VERSION || "1.0.0-mock"}\n`);
    process.exit(0);
  }

  const config = loadConfig(argv, process.env);
  if (config.ignoreSigterm) {
    process.on("SIGTERM", () => {
      if (config.logFile) {
        fs.appendFileSync(path.resolve(config.logFile), "ignored SIGTERM\n", "utf8");
      }
    });
  }

  const stdinText = config.readStdin ? await readAllStdin() : "";
  const children = spawnMockChildren(config.spawnChild);

  if (config.pidsFile) {
    writeAtomicSimple(config.pidsFile, {
      pid: process.pid,
      ppid: process.ppid,
      childPids: children.map((child) => child.pid).filter(Boolean),
      argv,
      stdin: stdinText,
      promptArg: config.promptArg,
      runId: process.env.CLI_HARNESS_RUN_ID ?? null,
    });
  }

  touchRequestedFiles(config.touchFiles);
  writeRequestedLog(config.logFile, config.logLines, config.sessionId);

  if (config.mode === "periodic") {
    await runPeriodic(config);
  } else {
    const finalMessage = emitOutput(config, stdinText, argv);
    if (config.lastMessageFile && finalMessage) {
      const resolved = path.resolve(config.lastMessageFile);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      fs.writeFileSync(resolved, finalMessage, "utf8");
    }
    if (config.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, config.delayMs));
    }
  }

  process.exit(Number.isInteger(config.exitCode) ? config.exitCode : 0);
}

main();
