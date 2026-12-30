# Security

## Report a problem

Use [private vulnerability reporting](https://github.com/FadyASadek/cli-harness/security/advisories/new) on GitHub. Do not
open a public issue for a vulnerability.

## What to know before you use it

- **Workers act on your files.** The relay starts a coding CLI with your user account. The bundled workers use each CLI's
  normal automatic mode and contain no flag that switches off all permission checks. You can add such a flag in the `args` of a tier; the
  worker can then run any command you can.
- **`--read-only` has two parts.** The relay starts the CLI in its own read-only mode, then compares the worktree before and
  after the run. The comparison reports a change; it does not prevent one, and it does not cover ignored files, git's own
  folder, or anything outside the worktree.
- **The board has no login.** It listens on `127.0.0.1` only, answers read requests only, and refuses foreign host names and
  cross-site requests. Other users of the same computer can still open the port and read session titles, folder paths, and checklists.
- **Run files stay on your disk.** Each run stores the brief and the worker's full output under `~/.cli-harness/runs/`. While the
  board is running, it removes finished runs after 7 days. On macOS and Linux only your user can read them. Keep secrets out of briefs.
- **The Codex rule widens a sandbox.** It lets Codex run the installed relay and board command outside its sandbox. The
  installer asks for this separately, and everything else works without it.
- **No network access of its own.** The harness makes no outgoing requests and sends no telemetry. The CLIs it starts do connect to
  their providers.

Only the latest release receives fixes.
