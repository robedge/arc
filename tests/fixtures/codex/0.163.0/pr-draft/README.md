# Codex one-shot pull request drafting (spec 017, spike F4)

Recorded 2026-12-05 with `codex-cli 0.163.0` (one real run, no retries, cwd an empty scratch folder, the user's real `CODEX_HOME` for login only). `codex exec`, not the app-server, was used.

- `input.txt`, `instruction.txt`, `prompt-combined.txt`: the fixed input; `prompt-combined.txt` is what was piped on stdin.
- `argv.json`: the exact argv. `draft-stream.jsonl`: the raw `--json` stdout (4 lines; there are no text deltas, the whole answer is one `item.completed`). `run.json`: latency, tokens, title, persistence check.
