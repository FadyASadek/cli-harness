# Brief templates

Delete the sections a task does not need. Replace every `<...>`.

## Implementation

```text
Goal: <one or two sentences: the behavior that should exist afterwards>

Where: <repository part and current state>
You own: <files or folders you may change>
Leave alone: <files of other slices, public contracts, unrelated code>

Contracts:
- <signature, schema, event, or error case that other slices rely on>

Edge cases:
- <boundary values, invalid input, refused roles, concurrent requests, failure and rollback>

Tests: add tests for the behavior and for each edge case above. Assert the stored state, not only the returned value.
Before you finish, run: <real test command>, <real lint command>

Commits: <"do not commit", or: one commit per complete milestone on this branch, in this order: ...>
Never push. Never start another agent.

Report at the end:
1. What changed and why
2. Test commands and their results
3. Commits (hash and subject)
4. Open points: doubts, deviations, decisions you need
```

## Review (use with `--read-only --tier reviewer`)

```text
Do not change any file. Argue against this <plan | diff: git diff main..HEAD>.
Look for: wrong assumptions, missed edge cases, security and permission gaps, races, data loss, contract mismatches.

Report the findings by severity. For each one: file and line, the exact steps that cause the failure, the consequence, and
the smallest fix. Leave out style. Say which areas you checked and found sound.
```

## Resumed run (use with `--resume <id>`)

```text
Continue the same task. Already done: <commits or files>. Uncommitted: <state>.
Correct only this: <finding with file, observed output, and expected behavior>.
Run <test command> again and report the result.
```
