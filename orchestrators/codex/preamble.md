## Codex notes

- Interactive Codex sessions act as the **orchestrator**. Non-interactive `codex exec` runs (or runs with
  `CLI_HARNESS_WORKER=1`) act as a **worker**: `relay.mjs` and `board-cli.mjs open` refuse nested runs unless
  `--allow-nested` is passed.
- Installed guard and delegation skills live under `~/.agents/skills/`.
- Run `node "{{relayPath}}"` as a long-running command session and wait for it to finish before reading `result.json`.
- Invoke `node "{{relayPath}}"` and `node "{{boardCliPath}}"` directly with forward slashes, with no pipes,
  redirects, or shell variables, so the optional Codex permission rule in `~/.codex/rules/default.rules` matches
  when running outside the sandbox.
- Active worker and tier settings live in `{{configPath}}`.
