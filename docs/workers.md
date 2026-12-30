# Workers

A worker is a CLI that takes a brief and edits files without asking questions. One JSON file describes it, so a new CLI needs no code.

## Bundled workers

| ID | CLI | Brief | Read-only mode | Resume |
| --- | --- | --- | --- | --- |
| `opencode` | OpenCode | stdin | no | yes |
| `codex` | Codex CLI | stdin | sandbox | yes |
| `claude` | Claude Code | stdin | plan mode | yes |
| `agy` | Antigravity CLI | argument | plan mode | yes |

The output parsing of `opencode`, `codex`, and `claude` was checked with short runs of OpenCode 2.0.32, Codex CLI 0.180.0, and Claude Code 2.1.358.
A CLI update can change its flags; run the relay with `--dry-run` to see the exact command.

`agy` takes the brief as a command-line argument, so a brief is limited to 30,000 characters, and other users of the computer may see it in the process list.

## Your own worker

1. Copy `workers/custom.example.json` to `~/.cli-harness/workers/<id>.json`. The `id` inside must match the file name.
2. Set `command` and the arguments.
3. Check the command: `node ~/.cli-harness/app/bin/relay.mjs --worker <id> --brief brief.txt --dry-run`
4. Set `"worker": "<id>"` in `config.json`, for all tiers or inside one tier.

The relay builds the command in this order: `baseArgs`, `modelArgs`, `effortArgs`, the arguments of the mode, `logArgs`, `lastMessageArgs`, the `args` of the tier,
`freshArgs` or `resumeArgs`, `prompt.args`.

| Field | Meaning |
| --- | --- |
| `command` | Program on the `PATH`, or a full path |
| `modes.write`, `modes.readOnly` | Arguments for each mode. `readOnly: null` makes the relay refuse `--read-only` |
| `prompt.via` | `stdin` (preferred) or `arg` with the placeholder `{prompt}` |
| `logArgs` | Lets the CLI write a log that counts as activity |
| `lastMessageArgs` | Lets the CLI write its final message to a file |
| `activity.ignoreLogPatterns` | Log lines that repeat while nothing happens, such as a token refresh |
| `output` | Where the final message, the session ID, and errors are in the output: `text`, `json`, or `jsonl` |

A rule in `output.failure` matches either raw text with `pattern` or fields of the JSON output with `where`, not both.

Placeholders: `{model}`, `{effort}`, `{cwd}`, `{logFile}`, `{lastMessageFile}`, `{sessionId}`, `{prompt}`, `{runId}`.

On Windows, the relay reads npm `.cmd` launchers and starts the program behind them. It never uses `cmd.exe`. If it cannot read a launcher, it
exits with code 4; set `command` to the real program.

## Tiers

```json
{
  "worker": "opencode",
  "tiers": {
    "strong": { "worker": "codex", "model": null },
    "standard": { "model": "provider/model-name" },
    "reviewer": { "worker": "claude", "model": null },
    "fast": { "model": "provider/small-model", "args": [] }
  }
}
```

This shows only part of `config.json`. `null` uses the default model of the CLI. `args` are added for that tier only. A flag that skips all permission checks also goes there, at your own risk:
see [SECURITY.md](../SECURITY.md).
