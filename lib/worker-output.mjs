import { StringDecoder } from "node:string_decoder";

const MAX_TAIL_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const FORBIDDEN_PATH_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function toBuffer(chunk) {
  if (typeof chunk === "string") return Buffer.from(chunk, "utf8");
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  throw new TypeError("output parser chunk must be a string or Uint8Array");
}

function appendBoundedTail(previousBuffer, nextBuffer, maxBytes) {
  const combined = previousBuffer.length === 0 ? nextBuffer : Buffer.concat([previousBuffer, nextBuffer]);
  if (combined.length <= maxBytes) return combined;
  let start = combined.length - maxBytes;
  while (start < combined.length && (combined[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return Buffer.from(combined.subarray(start));
}

function getByPath(record, dottedPath) {
  let current = record;
  for (const segment of dottedPath.split(".")) {
    if (FORBIDDEN_PATH_KEYS.has(segment)) return undefined;
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, segment)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

function matchesWhere(record, where) {
  if (!where) return true;
  for (const [key, expected] of Object.entries(where)) {
    if (getByPath(record, key) !== expected) return false;
  }
  return true;
}

function compileRules(outputConfig) {
  const sessionRule = outputConfig.sessionId
    ? {
        ...outputConfig.sessionId,
        regex: outputConfig.sessionId.pattern ? new RegExp(outputConfig.sessionId.pattern) : null,
      }
    : null;
  const failureRules = (outputConfig.failure || []).map((rule) => ({
    ...rule,
    regex: rule.pattern ? new RegExp(rule.pattern) : null,
  }));
  return {
    format: outputConfig.format,
    messages: outputConfig.messages || [],
    messageJoin: outputConfig.messageJoin || "concat",
    sessionRule,
    failureRules,
  };
}

function createLineScanner(onLine) {
  let decoder = new StringDecoder("utf8");
  let bufferedText = "";
  let bufferedBytes = 0;
  let droppingOversized = false;

  const emitLine = (rawLine) => {
    const cleaned = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (cleaned.length > 0) onLine(cleaned);
  };

  return {
    push(buffer) {
      if (buffer.length === 0) return;
      if (droppingOversized) {
        const newlineAt = buffer.indexOf(0x0a);
        if (newlineAt === -1) return;
        droppingOversized = false;
        this.push(buffer.subarray(newlineAt + 1));
        return;
      }
      if (bufferedBytes + buffer.length > MAX_LINE_BYTES && !buffer.includes(0x0a)) {
        bufferedText = "";
        bufferedBytes = 0;
        decoder = new StringDecoder("utf8");
        droppingOversized = true;
        return;
      }

      const text = decoder.write(buffer);
      let cursor = 0;
      while (cursor < text.length) {
        const newlineAt = text.indexOf("\n", cursor);
        if (newlineAt === -1) {
          const tail = text.slice(cursor);
          const tailBytes = Buffer.byteLength(tail, "utf8");
          if (bufferedBytes + tailBytes > MAX_LINE_BYTES) {
            bufferedText = "";
            bufferedBytes = 0;
            decoder = new StringDecoder("utf8");
            droppingOversized = true;
            return;
          }
          bufferedText += tail;
          bufferedBytes += tailBytes;
          return;
        }
        const segment = text.slice(cursor, newlineAt);
        const segmentBytes = Buffer.byteLength(segment, "utf8");
        if (bufferedBytes + segmentBytes <= MAX_LINE_BYTES) {
          emitLine(bufferedText + segment);
        }
        bufferedText = "";
        bufferedBytes = 0;
        cursor = newlineAt + 1;
      }
    },
    flush() {
      if (droppingOversized) {
        droppingOversized = false;
        bufferedText = "";
        bufferedBytes = 0;
        decoder = new StringDecoder("utf8");
        return;
      }
      const trailing = decoder.end();
      const finalLine = bufferedText + trailing;
      bufferedText = "";
      bufferedBytes = 0;
      if (Buffer.byteLength(finalLine, "utf8") <= MAX_LINE_BYTES) {
        emitLine(finalLine);
      }
    },
  };
}

function parseLastJsonObject(text) {
  try {
    return JSON.parse(text);
  } catch {
    // A hook or plugin may print other lines around the result.
  }
  for (const line of text.split("\n").reverse()) {
    if (!line.trimStart().startsWith("{")) continue;
    try {
      return JSON.parse(line);
    } catch {
      // Not the result line; keep looking further up.
    }
  }
  return null;
}

export function createOutputParser(driver) {
  if (!driver || typeof driver !== "object" || !driver.output || typeof driver.output !== "object") {
    throw new TypeError("createOutputParser expects a worker driver with an output section");
  }
  const rules = compileRules(driver.output);

  let finished = false;
  let cachedSummary = null;
  let stdoutTail = Buffer.alloc(0);
  let jsonBuffer = Buffer.alloc(0);
  let jsonOverflow = false;
  let messageBuffer = Buffer.alloc(0);
  let lastMessage = "";
  let sessionId = null;
  let failure = null;

  const captureSessionFromText = (streamName, line) => {
    const rule = rules.sessionRule;
    if (!rule || sessionId !== null || rule.from !== streamName || !rule.regex || rule.path) return;
    const match = rule.regex.exec(line);
    if (!match) return;
    const extracted = (match[1] ?? match[0] ?? "").trim();
    if (extracted.length > 0) sessionId = extracted;
  };

  const captureFailureFromText = (streamName, line) => {
    if (failure !== null) return;
    for (const rule of rules.failureRules) {
      if (rule.stream !== streamName || !rule.regex) continue;
      const match = rule.regex.exec(line);
      if (match) {
        failure = { status: rule.status, reason: rule.reason, stream: streamName, match: match[0] };
        return;
      }
    }
  };

  const recordMessageText = (text) => {
    if (typeof text !== "string" || text.length === 0) return;
    if (rules.messageJoin === "last") {
      const asBuf = Buffer.from(text, "utf8");
      lastMessage = appendBoundedTail(Buffer.alloc(0), asBuf, MAX_TAIL_BYTES).toString("utf8");
      return;
    }
    const separator = messageBuffer.length > 0 ? "\n" : "";
    const addition = Buffer.from(`${separator}${text}`, "utf8");
    messageBuffer = appendBoundedTail(messageBuffer, addition, MAX_TAIL_BYTES);
  };

  const inspectStructuredRecord = (record) => {
    if (!record || typeof record !== "object" || Array.isArray(record)) return;

    for (const msgRule of rules.messages) {
      if (!matchesWhere(record, msgRule.where)) continue;
      const extracted = getByPath(record, msgRule.path);
      if (typeof extracted === "string") recordMessageText(extracted);
    }

    const sessionRule = rules.sessionRule;
    if (sessionRule && sessionId === null && sessionRule.from === "stdout" && sessionRule.path) {
      if (matchesWhere(record, sessionRule.where)) {
        const extracted = getByPath(record, sessionRule.path);
        if (typeof extracted === "string" && extracted.trim().length > 0) {
          if (sessionRule.regex) {
            const match = sessionRule.regex.exec(extracted);
            if (match) sessionId = (match[1] ?? match[0]).trim() || null;
          } else {
            sessionId = extracted.trim();
          }
        }
      }
    }

    if (failure === null) {
      for (const failRule of rules.failureRules) {
        if (failRule.stream !== "stdout" || !failRule.where) continue;
        if (!matchesWhere(record, failRule.where)) continue;
        if (failRule.notWhere && matchesWhere(record, failRule.notWhere)) continue;
        failure = { status: failRule.status, reason: failRule.reason, stream: "stdout", match: null };
        break;
      }
    }
  };

  const stdoutScanner = createLineScanner((line) => {
    captureSessionFromText("stdout", line);
    captureFailureFromText("stdout", line);
    if (rules.format !== "jsonl") return;
    try {
      inspectStructuredRecord(JSON.parse(line));
    } catch {
      // Non-JSON diagnostic lines in JSONL streams are ignored cleanly.
    }
  });

  const stderrScanner = createLineScanner((line) => {
    captureSessionFromText("stderr", line);
    captureFailureFromText("stderr", line);
  });

  const logScanner = createLineScanner((line) => {
    captureSessionFromText("log", line);
    captureFailureFromText("log", line);
  });

  return {
    pushStdout(chunk) {
      if (finished) return;
      const buf = toBuffer(chunk);
      if (rules.format === "text") {
        stdoutTail = appendBoundedTail(stdoutTail, buf, MAX_TAIL_BYTES);
      } else if (rules.format === "json" && !jsonOverflow) {
        if (jsonBuffer.length + buf.length > MAX_LINE_BYTES) {
          jsonOverflow = true;
          jsonBuffer = Buffer.alloc(0);
        } else {
          jsonBuffer = jsonBuffer.length === 0 ? buf : Buffer.concat([jsonBuffer, buf]);
        }
      }
      stdoutScanner.push(buf);
    },
    pushStderr(chunk) {
      if (finished) return;
      stderrScanner.push(toBuffer(chunk));
    },
    pushLog(chunk) {
      if (finished) return;
      logScanner.push(toBuffer(chunk));
    },
    finish() {
      if (finished) return cachedSummary;
      finished = true;
      stdoutScanner.flush();
      stderrScanner.flush();
      logScanner.flush();

      if (rules.format === "json" && !jsonOverflow && jsonBuffer.length > 0) {
        inspectStructuredRecord(parseLastJsonObject(jsonBuffer.toString("utf8")));
      }

      let finalMessage = "";
      if (rules.format === "text") {
        finalMessage = stdoutTail.toString("utf8").trim();
      } else if (rules.messageJoin === "last") {
        finalMessage = lastMessage.trim();
      } else {
        finalMessage = messageBuffer.toString("utf8").trim();
      }

      cachedSummary = { finalMessage, sessionId, failure };
      return cachedSummary;
    },
  };
}
