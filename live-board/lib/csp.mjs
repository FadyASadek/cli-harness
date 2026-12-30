import { createHash } from "node:crypto";

const STYLE_TAG_RE = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
const SCRIPT_TAG_RE = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;

export const STRICT_API_CSP = [
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join("; ");

function sha256DirectiveValues(htmlText, tagPattern) {
  const hashes = [];
  tagPattern.lastIndex = 0;
  for (const match of htmlText.matchAll(tagPattern)) {
    const normalized = match[1].replaceAll("\r\n", "\n");
    const digest = createHash("sha256").update(normalized, "utf8").digest("base64");
    hashes.push(`'sha256-${digest}'`);
  }
  return hashes.length > 0 ? hashes.join(" ") : "'none'";
}

export function computePageCsp(htmlText) {
  const scriptSrc = sha256DirectiveValues(htmlText, SCRIPT_TAG_RE);
  const styleSrc = sha256DirectiveValues(htmlText, STYLE_TAG_RE);
  return [
    "default-src 'none'",
    `script-src ${scriptSrc}`,
    `style-src ${styleSrc}`,
    "style-src-attr 'none'",
    "connect-src 'self'",
    "img-src 'none'",
    "font-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join("; ");
}
