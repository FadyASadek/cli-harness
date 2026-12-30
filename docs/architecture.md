# Architecture

CLi-Harness is a set of Node.js scripts without dependencies. Nothing runs permanently except the board server, and only after a session opened it.

```mermaid
flowchart LR
    policy["policy/policy.md<br/>one shared policy"] --> compiler["Installer<br/>and compiler"]
    compiler --> instructions["Marked block in<br/>CLAUDE.md or AGENTS.md"]
    instructions --> orchestrator["Orchestrator<br/>Claude Code, Codex, OpenCode, other"]
    orchestrator -- "brief + tier" --> relay["bin/relay.mjs"]
    config["config.json<br/>worker + tiers"] --> relay
    drivers["workers/*.json"] --> relay
    relay -- "one process tree<br/>per run" --> worker["Worker CLI<br/>in its own worktree"]
    relay --> result["result.json + logs"]
    result --> orchestrator
    relay --> records["Run records"]
    orchestrator -- "board-cli.mjs" --> sessions["Session records<br/>+ checklists"]
    records --> board["Live board<br/>127.0.0.1"]
    sessions --> board
    board -- "ends proven orphans only" --> worker
```

## Parts

| Part | Job |
| --- | --- |
| `bin/relay.mjs`, `lib/relay/` | Starts one worker for one brief, watches it, ends it when it hangs, writes `result.json` |
| `lib/` | Shared core: configuration, worker drivers, process table, run and session records |
| `live-board/` | Local page and its command line. Reads records, checklists, and the session files of known tools |
| `install.mjs`, `lib/install/` | Installs, checks, upgrades, and removes everything; writes the policy into each instruction file |
| `orchestrators/<id>/` | Where a tool keeps its instructions and skills, and how to recognize its session |
| `workers/<id>.json` | How to call a CLI and read its output. See [workers.md](workers.md) |
| `presets/<id>.json` | Example worker and models for the four tiers |
| `skills/` | Delegation and three review guards |

## When a worker is ended

| Situation | Action |
| --- | --- |
| It still writes output, log lines, or files | Never ended, however long it runs |
| No output, no log line, and no file change for `stallMinutes` (20) | Ended by its relay, with its child processes |
| File changes cannot be watched | Stall ending is off for that run |
| `--timeout` was given | Ended at that limit |
| Its relay is gone | Ended by the board or by the next relay |
| It runs longer than `longRunMinutes` (90) | A badge on the board, nothing else |
| It was started by hand | Never touched |

Time in which the computer sleeps does not count as silence.

Before an orphan is ended, its relay must be missing in two checks at least 5 seconds apart, and the live process must have the recorded PID and
exact start time. macOS reports start times in whole seconds, so there the process must also carry the run ID or lead its own process group.
A run recorded on another computer or in another container is only displayed.

On Linux, file activity comes from `git status` and file times every 30 seconds, or from a walk of up to 5,000 entries outside git.
Windows and macOS report changes directly.

## Files

Everything lives in `~/.cli-harness`, or in the folder that `CLI_HARNESS_HOME` names.

| Path | Content |
| --- | --- |
| `app/` | Installed code |
| `config.json` | Your worker, tiers, watchdog, and board settings |
| `workers/` | Your own worker definitions |
| `runs/` | One record and one output folder per run |
| `sessions/`, `status/` | Board sessions and their checklists |
| `backups/` | Copies of every file the installer changed |
| `install-manifest.json` | What was installed, with hashes, for upgrade and uninstall |

`CLI_HARNESS_PORT` overrides the board port of the configuration.

## How the installer changes files

It compares each file with the version it showed you in the plan, and stops if the file changed in the meantime. It writes a journal and
backups before the first change, and undoes everything when a step fails. If the installer itself is killed, the next run finds the journal and undoes the
unfinished changes first. Files you edited after the interruption are kept.
