# Contributing

Thanks for helping. CLi-Harness has no dependencies, so a clone and Node 22 or newer are all you need.

## Run the tests

    node --test
    node scripts/privacy-scan.mjs

The tests use mock workers and a temporary home folder. They never start a real AI CLI and never touch your own
configuration. Browser tests are skipped when no Chrome, Edge, or Chromium is installed.

To try a change by hand, install into an empty folder instead of your home:

    node install.mjs --home <empty folder>

Set `CLI_HARNESS_USER_HOME` to the same folder when you run the installed commands, or they use your real home.

## Add a worker

A worker is one JSON file. Copy `workers/custom.example.json` to `~/.cli-harness/workers/<id>.json` and adjust it. To
propose it for everyone, add it to `workers/` and include:

- the CLI version you tested, and how it takes the brief (stdin is preferred)
- a test with a short captured output sample that finds the final message and the session ID
- `modes.readOnly: null` when the CLI has no read-only mode that it enforces itself

A bundled worker never contains a flag that switches off all permission checks.

## Add an orchestrator

Add `orchestrators/<id>/adapter.json` and a `preamble.md`. If the board should discover its sessions, add a source in
`live-board/lib/sources/`. A source must never open key or credential files.

## Rules for changes

- No new dependencies.
- Tool and model names belong in the JSON files, the board sources, and the documentation, not in core code.
- Code that ends a process needs proof that the process belongs to a recorded run: PID and start time at least.
- Every behavior change comes with a test for the failure case, not only the expected one.
- Commit subjects follow [Conventional Commits](https://www.conventionalcommits.org/).
- Remove private paths, names, tokens, and session IDs from samples and logs.
