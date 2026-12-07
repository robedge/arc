# Cursor one-shot pull request drafting (spec 017, spike F4)

Recorded 2026-12-05 with Cursor `agent` 2026.11.13-eacade1, Free tier, model Auto (one real run, no retries, cwd an empty scratch folder).

- `input.txt`, `instruction.txt`, `prompt-combined.txt`: the fixed input; `prompt-combined.txt` was the single prompt argument.
- `argv.json`: the exact argv. `draft-stream.jsonl`: the raw stdout (172 lines: init, a `user` echo of the prompt, thinking events, 165 `assistant` lines, `result`). `run.json`: latency, tokens, title, and the chat files this run left behind.
- Streaming quirk: with `--stream-partial-output` the `assistant` lines that carry `timestamp_ms` are deltas; the last `assistant` line has no `timestamp_ms` and repeats the whole text. `result.result` holds it again. A parser that appends every `assistant` line shows the text twice.
