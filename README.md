# CLi-Harness

[![CI](https://github.com/FadyASadek/cli-harness/actions/workflows/ci.yml/badge.svg)](https://github.com/FadyASadek/cli-harness/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933)
![Dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen)

English | [العربية](README.ar.md)

Use one coding agent to plan and review, and other CLIs to write the code. CLi-Harness connects them: it starts workers in parallel
git worktrees, ends the ones that hang, and shows every session on one local page.

It works with Claude Code, Codex, OpenCode, and any agent that reads a Markdown instruction file. Workers can be OpenCode, Codex, Claude Code, Antigravity,
or your own CLI. You choose the tools and models in one config file.

![The live board with example sessions](docs/images/board-en.png)

## What you get

- **One relay for every worker CLI.** Same options, same `result.json`, same exit codes.
- **A watchdog that leaves working agents alone.** A worker is ended only after 20 minutes without output, log lines, or file changes, or when its relay has died.
- **One policy for all orchestrators.** The installer writes it into a marked block of `CLAUDE.md` or `AGENTS.md` and leaves the rest of the file as it was.
- **A live board in English and Arabic** with sessions, workers, checklists, and the questions that wait for you.
- **Four skills:** delegation, and review guards for code, tests, and documentation.
- **No dependencies and no telemetry.** Node.js and git are enough.

## Quick start

You need Node.js 22 or newer, git, and at least one worker CLI that is installed and signed in.

```bash
git clone https://github.com/FadyASadek/cli-harness.git
cd cli-harness
node install.mjs --dry-run
node install.mjs
```

The first install command shows every file it would create or change. The second one asks for your orchestrators and your worker, shows the plan again, and waits for
your confirmation. In PowerShell you can use `./install.ps1` with the same options.

Then restart your agent and give it a task that is worth delegating. Or start a worker yourself:

```bash
echo "Add input validation to the signup form and a test for each rule." > ../brief.txt
node ~/.cli-harness/app/bin/relay.mjs --brief ../brief.txt --cd . --tier standard
```

## Configure

`~/.cli-harness/config.json` sets the worker and the model of each tier:

| Tier | Meant for |
| --- | --- |
| `strong` | Security, money, concurrency, large refactors |
| `standard` | Well-defined slices and ordinary tests |
| `reviewer` | Read-only criticism of plans and diffs |
| `fast` | Mechanical edits |

Start from a preset with `node install.mjs --preset <name>`: `anthropic`, `openai`, `gemini`, `opencode-deepseek`, or `local`. Model names change often, so check them against your
own account. Changes to `config.json` take effect with the next run.

## How it works

```mermaid
flowchart LR
    you([You]) --> orchestrator["Orchestrator<br/>plans and reviews"]
    orchestrator -- "brief + tier" --> relay["Relay + watchdog"]
    relay --> w1["Worker<br/>worktree A"]
    relay --> w2["Worker<br/>worktree B"]
    w1 & w2 -- "diff + result.json" --> orchestrator
    relay --> board["Live board"]
    orchestrator --> board
    board --> you
```

The orchestrator writes a brief and starts the relay. The worker does the task in its own worktree. The orchestrator then reads the diff, runs the tests and the guards, and
reports to you. The relay never commits or pushes.

- [Architecture](docs/architecture.md): parts, files, and the exact rules for ending a worker
- [Workers](docs/workers.md): bundled workers, tiers, and how to add your own CLI

## Update, check, uninstall

```bash
node install.mjs --check
node install.mjs --uninstall
```

To update, run `git pull` and then `node install.mjs` again. Files you changed yourself are kept and listed. `--uninstall` removes the installed files and the marked
blocks, and keeps your `config.json`, run files, and backups. The installer backs up every file before it changes it.

## Security

Workers edit files and run commands with your user account. Read [SECURITY.md](SECURITY.md) before you use the harness on code that matters.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). The guard skills are copied from [guard-skills](https://github.com/amElnagdy/guard-skills), and the relay and the delegation skill are adapted from
[delegate-skills](https://github.com/amElnagdy/delegate-skills), both by Ahmed Nagdy. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
