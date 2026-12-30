## Generic orchestrator notes

- Invoke the relay at `node "{{relayPath}}"` and the live board CLI at `node "{{boardCliPath}}"`.
- Add `--session <id>` to every live board command, with one fixed ID that you choose for this conversation.
- Active worker and tier settings live in `{{configPath}}`.
- The generic adapter does not auto-install skills into a tool-specific folder; load guard skills from the
  `app/skills/` folder next to that settings file if your agent supports skill files.
