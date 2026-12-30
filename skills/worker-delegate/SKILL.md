---
name: worker-delegate
description: Hand a coding task to the configured worker CLI through the CLi-Harness relay, then review its diff and land it yourself. Use when the user asks to delegate, dispatch, or run work through a worker, to run several slices in parallel worktrees, or to get a read-only second opinion on a plan or diff. DO NOT USE for a change that takes less time to write than to brief, or when the user wants the code written directly.
license: MIT
---

# worker-delegate

You are the orchestrator. The worker types the code in its own session; you write the brief, judge the result, and land it.
Which CLI and model do the work is set in `~/.cli-harness/config.json`. This skill names tiers only.

If `CLI_HARNESS_WORKER=1` is set, you are the worker. Stop here and do the brief yourself.

## 1. Write the brief

The worker sees the brief and the working folder, and nothing of your conversation. Write the brief to a file outside the
repository. [references/brief-template.md](references/brief-template.md) has templates for an implementation, a review, and a resumed run.

Every brief names the goal, the files the worker owns, what it must leave alone, the edge cases, the real test commands of the project, and
the report you expect. One task per brief.

## 2. Choose the tier

| Tier | Use it for |
| --- | --- |
| `strong` | Security, money, concurrency, cross-cutting changes, complex UI, hard tests |
| `standard` | Well-defined slices, ordinary tests, documentation |
| `reviewer` | Read-only criticism of a plan or a finished diff |
| `fast` | Mechanical edits with an obvious result |

## 3. Dispatch

```bash
node ~/.cli-harness/app/bin/relay.mjs --brief brief.txt --cd ../my-worktree --tier standard --title "Refund endpoint"
```

| Option | Effect |
| --- | --- |
| `--dry-run` | Prints the exact command as JSON and starts nothing |
| `--read-only` | Uses the worker's read-only mode and fails the run if the worktree changed. Refused for workers without such a mode |
| `--resume <id>` | Continues a worker session. The ID is in `result.json` |
| `--worker <id>`, `--model <id>` | Override the config for one run |
| `--stall-min <n>` | Minutes of silence before the worker is ended. `0` turns this off |
| `--timeout <duration>` | A hard limit such as `90m`. There is none by default |

`--help` lists the rest. Start the relay in the background if your tool can, because it returns only when the worker is done.

For parallel slices, give each worker its own `git worktree` and branch, and never two writing workers in one worktree. Run
a `--read-only` review where nobody is writing: it fails when any file changes, whoever changed it.

## 4. Read the result

The relay prints the output folder. `result.json` in it holds `status`, `reason`, `finalMessage`, `touchedFiles`, and `sessionId`.

| Exit code | Meaning | What to do |
| --- | --- | --- |
| 0 | Completed | Review the diff |
| 1 | Failed | Read `reason`, `error`, and `stderr.log` |
| 2 | Refused before the start | Fix the option or the configuration named in the message |
| 3 | Ended after a stall or at `--timeout` | Keep the valid changes in the worktree and continue from there |
| 4 | Worker CLI not found | Install it, or choose another worker |
| 128+N | Interrupted by signal N | Check the worktree before you start again |

## 5. Review and land

The worker's report is a claim. Before you accept it:

1. Read every changed line against the brief, and look for changes nobody asked for.
2. Run the tests yourself.
3. Run the matching guard skill: `clean-code-guard`, `test-guard`, or `docs-guard`.
4. Fix a finding of a few lines yourself. Send anything larger back with `--resume` and a brief that names only the correction.

The relay never commits. A worker commits only if its brief says so. Merging and pushing stay with the user.
