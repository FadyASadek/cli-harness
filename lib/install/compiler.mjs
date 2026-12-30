import fs from "node:fs";
import path from "node:path";

import { harnessPaths } from "../paths.mjs";
import { formatBlock } from "./block.mjs";

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const TEMPLATE_TOKEN_RE = /\{\{([^{}]*)\}\}/g;
const ALLOWED_PLACEHOLDERS = new Set(["configPath", "relayPath", "boardCliPath"]);

function makeCompilerError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function toForwardSlashPath(filePath) {
  if (typeof filePath !== "string" || filePath.trim().length === 0 || CONTROL_CHAR_RE.test(filePath)) {
    throw makeCompilerError("ERR_INVALID_PATH", `Invalid path for template rendering: ${String(filePath)}`);
  }
  return path.sep === "\\" ? filePath.replaceAll("\\", "/") : filePath;
}

export function escapeStarlarkString(value) {
  if (typeof value !== "string" || CONTROL_CHAR_RE.test(value)) {
    throw makeCompilerError("ERR_INVALID_PATH", "Starlark string value cannot contain control characters");
  }
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export function renderTemplate(templateText, values, options = {}) {
  if (typeof templateText !== "string") {
    throw new TypeError("renderTemplate expects a string template");
  }
  const { starlark = false } = options;
  return templateText.replace(TEMPLATE_TOKEN_RE, (_, rawName) => {
    const name = rawName.trim();
    if (!ALLOWED_PLACEHOLDERS.has(name)) {
      throw makeCompilerError("ERR_UNKNOWN_PLACEHOLDER", `Unknown policy template placeholder "{{${rawName}}}"`);
    }
    const rawValue = values?.[name];
    if (typeof rawValue !== "string" || rawValue.length === 0) {
      throw makeCompilerError("ERR_MISSING_PLACEHOLDER_VALUE", `Missing value for placeholder "{{${name}}}"`);
    }
    return starlark ? escapeStarlarkString(rawValue) : rawValue;
  });
}

function buildPlaceholderValues(env) {
  const paths = harnessPaths(env);
  return {
    configPath: toForwardSlashPath(paths.config),
    relayPath: toForwardSlashPath(path.join(paths.app, "bin", "relay.mjs")),
    boardCliPath: toForwardSlashPath(path.join(paths.app, "live-board", "board-cli.mjs")),
  };
}

function readUtf8Lf(filePath) {
  return fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
}

function isInsideDir(baseDir, targetPath) {
  const rel = path.relative(baseDir, targetPath);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function compilePolicy({ sourceRoot, orchestrator, env = process.env }) {
  const policyPath = path.join(sourceRoot, "policy", "policy.md");
  if (!fs.existsSync(policyPath)) {
    throw makeCompilerError("ERR_MISSING_POLICY", `Master policy file not found: ${policyPath}`);
  }

  const values = buildPlaceholderValues(env);
  const masterRendered = renderTemplate(readUtf8Lf(policyPath), values).trim();

  const preamblePath = path.join(sourceRoot, "orchestrators", orchestrator.id, "preamble.md");
  let combined = masterRendered;
  if (fs.existsSync(preamblePath)) {
    const preambleRendered = renderTemplate(readUtf8Lf(preamblePath), values).trim();
    if (preambleRendered.length > 0) {
      combined = `${preambleRendered}\n\n${masterRendered}`;
    }
  }

  const content = `${combined}\n`;
  const formatted = formatBlock(content, { comment: "html", eol: "\n" });
  if (orchestrator.maxBytes !== null && orchestrator.maxBytes !== undefined) {
    const blockBytes = Buffer.byteLength(`${formatted.text}\n`, "utf8");
    if (blockBytes > orchestrator.maxBytes) {
      throw makeCompilerError(
        "ERR_POLICY_TOO_LARGE",
        `Compiled policy for "${orchestrator.id}" (${blockBytes} bytes) exceeds maxBytes (${orchestrator.maxBytes})`,
      );
    }
  }

  return { content, hash: formatted.hash };
}

export function compileRuleBlock({ sourceRoot, orchestrator, ruleBlock, env = process.env }) {
  const orchDir = path.resolve(sourceRoot, "orchestrators", orchestrator.id);
  const templatePath = path.resolve(orchDir, ruleBlock.template);
  if (!isInsideDir(orchDir, templatePath)) {
    throw makeCompilerError(
      "ERR_INVALID_TEMPLATE_PATH",
      `Rule template "${ruleBlock.template}" escapes orchestrator directory "${orchestrator.id}"`,
    );
  }
  if (!fs.existsSync(templatePath)) {
    throw makeCompilerError("ERR_MISSING_RULE_TEMPLATE", `Rule template not found: ${templatePath}`);
  }

  const values = buildPlaceholderValues(env);
  const rendered = `${renderTemplate(readUtf8Lf(templatePath), values, { starlark: true }).trim()}\n`;
  const formatted = formatBlock(rendered, { comment: ruleBlock.comment, eol: "\n" });
  return { content: rendered, hash: formatted.hash, comment: ruleBlock.comment };
}
