import { createInterface } from "node:readline";

const MAX_PROMPT_ATTEMPTS = 5;

function parseSelectionTokens(rawLine, items) {
  const tokens = rawLine
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (tokens.length === 0) return null;

  const selected = [];
  const seen = new Set();
  for (const token of tokens) {
    let matched = null;
    if (/^\d+$/.test(token)) {
      const index = Number(token) - 1;
      if (index >= 0 && index < items.length) {
        matched = items[index].id;
      }
    } else {
      const byId = items.find((item) => item.id === token);
      if (byId) matched = byId.id;
    }
    if (!matched) return null;
    if (!seen.has(matched)) {
      seen.add(matched);
      selected.push(matched);
    }
  }
  return selected;
}

export function createPromptSession({ stdin, stdout }) {
  const rl = createInterface({ input: stdin, terminal: false });
  const queuedLines = [];
  let pendingResolve = null;
  let closed = false;

  rl.on("line", (line) => {
    if (pendingResolve) {
      const resolve = pendingResolve;
      pendingResolve = null;
      resolve(line);
    } else {
      queuedLines.push(line);
    }
  });

  rl.on("close", () => {
    closed = true;
    if (pendingResolve) {
      const resolve = pendingResolve;
      pendingResolve = null;
      resolve(null);
    }
  });

  function askLine(question) {
    stdout.write(question);
    if (queuedLines.length > 0) {
      return Promise.resolve(queuedLines.shift());
    }
    if (closed) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      pendingResolve = resolve;
    });
  }

  async function promptOrchestrators(orchestrators) {
    const ordered = [...orchestrators].sort((a, b) => a.id.localeCompare(b.id));
    stdout.write("Select orchestrators (comma-separated numbers or IDs):\n");
    for (let idx = 0; idx < ordered.length; idx += 1) {
      stdout.write(`  ${idx + 1}. ${ordered[idx].id} (${ordered[idx].displayName})\n`);
    }

    for (let attempt = 0; attempt < MAX_PROMPT_ATTEMPTS; attempt += 1) {
      const answer = await askLine("Orchestrators: ");
      if (answer === null) return null;
      const chosen = parseSelectionTokens(answer, ordered);
      if (chosen && chosen.length > 0) return chosen;
      stdout.write("Invalid selection. Enter numbers or IDs separated by commas.\n");
    }
    return null;
  }

  async function promptGenericFile() {
    for (let attempt = 0; attempt < MAX_PROMPT_ATTEMPTS; attempt += 1) {
      const answer = await askLine("Path to generic Markdown instruction file: ");
      if (answer === null) return null;
      const trimmed = answer.trim();
      if (trimmed.length > 0 && !/[\x00-\x1f\x7f]/.test(trimmed)) {
        return trimmed;
      }
      stdout.write("Please enter a valid file path.\n");
    }
    return null;
  }

  async function promptPreset(presets) {
    stdout.write("Select a preset (model names in presets are examples and age quickly):\n");
    for (let idx = 0; idx < presets.length; idx += 1) {
      stdout.write(`  ${idx + 1}. ${presets[idx].id} — ${presets[idx].displayName} [worker: ${presets[idx].worker}]\n`);
    }

    for (let attempt = 0; attempt < MAX_PROMPT_ATTEMPTS; attempt += 1) {
      const answer = await askLine("Preset: ");
      if (answer === null) return null;
      const chosen = parseSelectionTokens(answer, presets);
      if (chosen && chosen.length === 1) return chosen[0];
      stdout.write("Invalid selection. Enter one preset number or ID.\n");
    }
    return null;
  }

  async function confirm(question) {
    const answer = await askLine(`${question} [y/N]: `);
    if (answer === null) return false;
    const normalized = answer.trim().toLowerCase();
    return normalized === "y" || normalized === "yes";
  }

  function close() {
    if (!closed) {
      closed = true;
      rl.close();
    }
  }

  return {
    promptOrchestrators,
    promptGenericFile,
    promptPreset,
    confirm,
    close,
  };
}
