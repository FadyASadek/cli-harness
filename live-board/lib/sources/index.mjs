import fs from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { loadOrchestrators } from "../../../lib/orchestrators.mjs";

const SOURCES_DIR = dirname(fileURLToPath(import.meta.url));
const FALLBACK_BADGE = Object.freeze({ label: "Custom", color: "#64748b" });

let cachedSourcesPromise = null;

function buildOrchestratorBadgeMap() {
  const map = new Map();
  for (const adapter of loadOrchestrators()) {
    map.set(adapter.id, adapter.badge);
  }
  return map;
}

export function resolveOrchestratorBadge(orchestratorId, badgeMap) {
  if (typeof orchestratorId === "string" && badgeMap.has(orchestratorId)) {
    return badgeMap.get(orchestratorId);
  }
  return badgeMap.get("generic") ?? FALLBACK_BADGE;
}

export function loadBadgeMap() {
  return buildOrchestratorBadgeMap();
}

async function discoverSourceModules() {
  const entries = fs.readdirSync(SOURCES_DIR, { withFileTypes: true });
  const modules = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".mjs") || entry.name === "index.mjs") continue;
    const mod = await import(pathToFileURL(join(SOURCES_DIR, entry.name)).href);
    if (typeof mod.id !== "string" || typeof mod.read !== "function") {
      throw new Error(`Invalid board source module ${entry.name}: expected string id and read() function`);
    }
    modules.push({
      id: mod.id,
      priority: typeof mod.priority === "number" ? mod.priority : 0,
      badge: mod.badge ?? null,
      read: mod.read,
    });
  }
  modules.sort((left, right) => right.priority - left.priority || left.id.localeCompare(right.id));
  return modules;
}

export function loadSources() {
  cachedSourcesPromise ??= discoverSourceModules();
  return cachedSourcesPromise;
}
