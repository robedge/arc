# Claude one-shot pull request drafting (spec 017, spike F4)

Recorded 2026-12-05 with Claude Code 2.1.334 (the user approved one real run). One call, no retries, cwd an empty scratch folder outside any repository.

- `input.txt`: the fixed session notes (about 1,000 characters: two requests, one worker report, three commit subjects and a `--stat` for a repository called `api`). `instruction.txt`: the drafting instruction (sent as `--system-prompt`). `prompt-combined.txt`: both in one text (used by Codex and Cursor, which have no system prompt flag).
- `argv.json`: the exact argv. The notes are piped on stdin. `settings.json` was `{"disableAllHooks":true}`, as `claude-plan-probe.ts` writes.
- `draft-stream.jsonl`: the raw stdout (66 lines; scrubbed: home, scratch path and the thinking signature blob).
- `run.json`: latency, tokens, title, and the persistence check.
