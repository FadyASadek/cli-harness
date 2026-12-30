#!/usr/bin/env node
import { isMainModule } from "../lib/paths.mjs";
import { runRelayCli } from "../lib/relay/index.mjs";

function flush(stream) {
  return new Promise((resolve) => {
    stream.write("", () => resolve());
  });
}

if (isMainModule(import.meta.url)) {
  for (const stream of [process.stdout, process.stderr]) {
    // A reader that closes early, such as `head`, must not end the relay and strand its worker.
    stream.on("error", () => {});
  }
  const exitCode = await runRelayCli(process.argv.slice(2));
  // process.exit() drops output that is still queued for a slow pipe reader.
  await Promise.all([flush(process.stdout), flush(process.stderr)]);
  process.exit(exitCode);
}
