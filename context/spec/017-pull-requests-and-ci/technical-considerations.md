# Technical Specification: Pull Requests and CI

- **Functional Specification:** [functional-spec.md](./functional-spec.md)
- **Status:** Draft
- **Author(s):** redgell

---

## 1. High-Level Technical Approach

A new main-process module, `src/main/forge/`, drives the user's installed and signed-in `gh` (GitHub) and `glab` (GitLab) CLIs, the same way Arc drives the agent CLIs: no tokens of its own, no SDK, no direct HTTP. It is split like the push runner (spec 004):

- a **read-only runner** for lookups, checks, logs and comments, used by a background **watcher**;
- a **publish module**, the only code that can build "create request" and "rerun" commands, reachable only from renderer IPC on the user's click, never from the MCP bridge or the orchestrator, enforced by a source-scan test like `push-guard.test.ts`.

Requests, checks and comments are stored in three new tables (migration 0034) so the header chip, sidebar dot and review comments survive restarts and reopen instantly. Titles and descriptions are drafted by a one-shot, no-tools call on the brain provider's lightest model, with a deterministic fallback. Sending a check failure or comments to the brain is an ordinary visible user message through `SessionService.sendMessage`, like review notes, so the session's mode (Plan-first) applies unchanged.

The renderer adds an Open request dialog and request status to the review's repo group header, a **PRs** chip and panel in the session header, a check log view, reviewer comments under diff lines, and a red dot in the sidebar.

Decisions confirmed with the user (2026-12-05): drafting is a one-shot light-model call; the session on screen is checked every minute and other sessions with an open request every 5 minutes while Arc runs; one real spike on scratch repos (GitHub and GitLab) is approved once when it runs.

---

## 2. Proposed Solution & Implementation Plan (The "How")

### 2.1. Forge module (`src/main/forge/`)

| File | Responsibility |
|---|---|
| `forge-types.ts` | `ForgeHost = 'github' \| 'gitlab'`, `RepoRef { host, slug }` (`owner/name` or the GitLab project path), `RequestState`, `CheckState` (`waiting`, `running`, `passed`, `failed`, `cancelled`, `skipped`), `ForgeCheck`, `ForgeComment`, and `ForgeError { kind: 'not-installed' \| 'not-signed-in' \| 'network' \| 'rejected' \| 'rate-limited' \| 'timeout', message }`. Functions return a Result, not throws. |
| `forge-detect.ts` | `detectRepo(projectPath, remote)`: reads `git config --get remote.<r>.url` through the existing git wrapper (already allowed) and parses the https and ssh forms for `github.com` and `gitlab.com` only. SSH host aliases (`git@github-work:`), self-hosted GitLab and GitHub Enterprise resolve to "unsupported" (no request actions). The remote is the one Push used (`session_projects.pushed_remote`), else the push runner's `chooseRemote()`. `checkAuth(host)`: `gh auth status --hostname github.com` / `glab auth status --hostname gitlab.com`, telling "signed out" from "network failure" by exit code and stderr (confirmed in spike F2). Caches the viewer login (`gh api user`, `glab api user`) for the "own comment" rule. |
| `forge-cli.ts` | The read-only runner. `execFile` with no shell; the binary is found on `CliResolver.resolvePath()` (the login-shell PATH, so Homebrew installs work, unlike `minimalGitEnv`). Minimal env plus `HOME`, with `GH_PROMPT_DISABLED=1`, `GH_NO_UPDATE_NOTIFIER=1`, `NO_COLOR=1` and glab's no-prompt equivalent. Timeouts 20 s for reads and 60 s for logs; output cap about 20 MB with truncation flagged. argv is built only by typed functions in this module, never from renderer strings, and every call passes the repo explicitly (`--repo owner/name`, or the encoded GitLab project path), so nothing depends on the working directory. Allowlist: `auth status`, `pr list|view|checks`, `run view`, `mr list|view`, and `api` with GET forced (`-X`, `--method`, `-f`, `-F`, `--input` refused). `gh pr checks` exit code 8 (pending) counts as success. |
| `forge-read.ts` | Host-neutral reads built on `forge-cli`: `findRequest(ref, branch)` (prefers an open or draft request, else the newest), `listChecks`, `fetchLog(check, full)`, `listComments`, `listBranches`. GitHub: checks from `gh pr checks --json bucket,name,state,link,startedAt,completedAt,workflow`; run and job ids parsed from the check link, and a check with no match (an outside status) gets `hasLog: false`; logs from `gh api repos/<o>/<r>/actions/jobs/<id>/logs`; comments from `pulls/<n>/comments` (line comments), `issues/<n>/comments` and `pulls/<n>/reviews` (review bodies), paginated. GitLab: `glab api` on `merge_requests/:iid`, `.../pipelines`, `pipelines/:id/jobs`, `jobs/:id/trace` and `.../discussions` (system notes dropped). |
| `check-log.ts` | Pure: strips ANSI codes and runner timestamps, finds the first error line (`##[error]`, `ERROR:`, `error:`, `FAILED`, `✗` and similar), returns the last 500 lines or the full log, the index of the first error, and the roughly 60-line window around it used for Send to brain. |
| `forge-publish.ts` | The only file that can build publish argv. `buildCreateCommand(input)` gives the exact command shown in the dialog, and `createRequest` runs the same builder, so the preview and the run cannot differ (as with Push). GitHub: `gh pr create --repo --base --head arc/<slug> --title --body-file - [--draft]`, body on stdin. GitLab: `glab mr create --repo --source-branch --target-branch --title --description [--draft] --yes`, with no push and no editor (confirmed in spike F3). `rerunChecks(check \| 'failed')`: `gh run rerun <run> --failed` / `gh run rerun --job <id>`; GitLab `glab api -X POST projects/:id/jobs/:id/retry` built here only. After a create or rerun it triggers an immediate watcher refresh. |
| `draft-service.ts` | Drafts title and description. Input, capped at about 12,000 characters: the session's user requests, the worker reports for workers that touched this repo, and the commit subjects plus `--stat` from base to the session tip for this repo. One-shot, no tools and no saved session on the brain's provider's lightest model (Claude: `claude -p` with no tools on the lightest model in the registry; Codex and Cursor equivalents confirmed in spike F5). Streams chunks to the dialog; 30 s timeout; cancelled when the dialog closes. **Fallback** when the call fails, times out or the CLI is unavailable: the title is the first user request (trimmed to 72 characters) and the description is the commit subjects as bullets. The Related line is added in code, not by the model, as `owner/repo#N` on GitHub and `group/project!N` on GitLab, so links resolve across repositories. Token use is recorded in `usage_turns` like other agent turns. |
| `request-watcher.ts` | Follows the `codex-rate-limit-reader` pattern: one unref'd timer, `onFocus` with a minimum gap, a shared in-flight refresh, `dispose`. Every 60 s it refreshes the open session (the one the renderer has on screen); every 5 minutes it refreshes every other session with an open or draft request. It runs at most two CLI calls at a time, backs off on rate limits (403 or 429) and stops refreshing merged or closed requests after one final read. Each refresh updates the tables, emits `session:requests` and the header and summary updates, and notifies on transitions (below). |
| `request-notices.ts` | Decides notifications from stored state, not memory: "all checks finished" fires once per request and head commit (`finished_notified_sha`), and "new comment" fires once per foreign comment id when it is first inserted, so a restart or reopen never notifies twice. Text: "api PR #412: 2 checks failed", "api PR #412: all checks passed", "api PR #412: new comment from Sam". |

**Corrections from spikes F1 to F3 (2026-12-05, `spikes.md`), which take precedence over the table above:**

- GitHub `findRequest` uses `gh pr list --head <branch> --state all --json ...`; `gh pr view N` exits 0 even for a missing PR. `gh pr checks --json` always exits 0 (exit 8 is only for the text form). Unstarted checks carry `0001-01-01T00:00:00Z`, not null. Line comments need `gh api .../pulls/N/comments`; `gh pr view` comments are issue comments only.
- `gh auth status` offline looks like an invalid token; follow a failed status with a `gh api user` probe and read the transport error. glab writes all `auth status` output to stderr: `401` plus "No token found" means signed out, a transport error plus "Token found" means offline.
- GitLab: a pipeline's jobs and traces live in the pipeline's own `project_id` (forks); MR list items have no `head_pipeline`, the single-MR read does; `glab api --paginate` prints one JSON array per page back to back, so pages are parsed one by one. A failed pipeline can have zero jobs (a CI config error): show "No jobs" rather than failed checks.
- Logs: GitHub logs start with a BOM and a timestamp per line, errors marked `##[error]`; GitLab traces have timestamps, stream markers (`00O`), ANSI, `\r` and `section_start` lines, and end with `ERROR: Job failed: exit code N`.
- Create: GitHub body on stdin (`--body-file -`); **GitLab body travels on argv** (`--description <body>`, never through a shell), so the dialog's command preview shows the body separately on both hosts. `glab mr create --draft` adds the `Draft:` prefix itself; Arc does not. Neither CLI pushes. Run create and rerun with stdin closed and `cwd` at the project folder. A failed `glab mr create` writes a recovery file under the user's glab config; Arc never reads it. Duplicate errors: gh exit 1 with `already exists` and the URL on the next line; glab exit 1 with `409 ... already exists ... !N`.
- Rerun: gh exits 0 with no output (success is the exit code); while running, `cannot be rerun; This workflow is already running`. GitLab retry of a running job is `403 Forbidden - Job is not retryable`. **Reruns give new job ids on both hosts, and `gh pr checks` drops a rerun check until its replacement appears**, so the watcher re-lists and matches by name, and a check missing right after a rerun counts as running, not gone.

### 2.2. Data model (migration `0034_pull_requests.sql`)

Three new tables, all cascading from `session_projects` (and so from the session). No existing table is rebuilt, so drizzle-kit can generate the migration unless it mishandles the partial indexes.

| Table | Key columns | Constraints |
|---|---|---|
| `session_pull_requests` | `id` (ULID), `session_project_id` (fk, cascade), `host`, `repo_ref`, `number`, `url`, `title`, `state` (`open`, `draft`, `merged`, `closed`), `target_branch`, `head_sha`, `opened_by` (`arc`, `found`), `refreshed_at`, `finished_notified_sha`, `created_at` | unique (`session_project_id`, `number`); partial index on open and draft rows; checks on host, state, opened_by |
| `pr_checks` | `id`, `pull_request_id` (fk, cascade), `name`, `external_id`, `state`, `started_at`, `completed_at`, `has_log`, `log_ref`, `rerun_ref`, `details_url` | unique (`pull_request_id`, `name`); index (`pull_request_id`, `state`) |
| `pr_comments` | `id`, `pull_request_id` (fk, cascade), `external_id`, `author`, `is_own`, `body`, `body_hash`, `path`, `line`, `side` (`old`, `new`), `created_at`, `updated_at`, `status` (`new`, `seen`, `sent`), `message_id` (fk messages, set null), `sent_body_hash` | unique (`pull_request_id`, `external_id`); partial index on (`pull_request_id`, `path`) for line comments; partial index on `status = 'new'` |

- **One row per request.** A request closed and a new one opened on the same branch gives two rows; the current one is the newest open or draft row.
- **Checks: latest head commit only.** A sync for a new head commit replaces the request's checks in one transaction; a rerun overwrites `external_id` under the same name. Logs are never stored, only fetched on demand.
- **Comments:** synced by `external_id` (new ids inserted, missing ids deleted). The user's own comments are inserted as `is_own = 1`, `status = 'seen'`. "Edited since sent" is derived: `status = 'sent' AND body_hash <> sent_body_hash`. "Changed since this comment" is computed from git like review notes, not stored.
- **Derived, not stored:** the chip count, the combined check colour, the comment marker and the sidebar red dot.
- **Repositories** (`src/main/db/repositories/`): `PullRequestsRepo` (`upsert`, `get`, `listForSession`, `listOpen`, `currentForProject`, `setState`, `setHeadSha`, `markFinishedNotified`), `PrChecksRepo` (`replaceForHead`, `upsertMany`, `listForPr`, `failedForPr`), `PrCommentsRepo` (`syncForPr`, `listForPr`, `listForPath`, `markSent`, `markSeen`, `unsentForPr`, `countNew`).
- No `app_settings` keys; the 60 s and 5 min intervals are constants.

### 2.3. Session and brain integration

- **`SessionService.sendFailedCheck(sessionId, checkId)` and `sendRequestComments(sessionId, requestId, commentIds | 'new')`:** format one message and send it through `sendMessage`, as `sendReviewNotes` does, so it shows in the conversation and follows the session's mode. Comments are marked sent only after the message is stored. Formats (`src/main/forge/brain-messages.ts`):
  - `Failed check: <repo> · PR #412 · <check name>` followed by the log window;
  - `Review comments on <repo> PR #412 (N):` followed by each comment with author, and `path · line L` for line comments.
  - Text from the host (logs, comments) is wrapped in a fenced block marked as coming from GitHub or GitLab and not as instructions, because it is third-party text that can carry prompt injection.
- **Event log:** `pr-opened` ("You opened PR #412 in api"), `pr-found`, `check-rerun`, `check-sent`, `comments-sent`, `pr-merged`, `pr-closed`, written through `Orchestrator.logEvent`; labels in `event-kinds.ts`.
- **Header and summary:** `SessionHeader` gains `prs: { count, state: 'passed' | 'running' | 'failed' | 'none', newComments }`; `SessionSummary` gains `failedChecks: boolean`. `deriveListStatus` is unchanged; the red dot is separate from the amber Needs attention badge.
- **Notifications:** `NotificationService` is generalised so each notice carries its own title, body and dedupe key (`<requestId>:<kind>:<sig>`); clicking a request notice opens the session with the PRs panel. The "only when not focused" rule and the e2e hook stay.
- The brain gets no new tools; it cannot open, rerun or read requests itself. Agents' own `gh`/`glab` use stays classified as publish (`classify.ts`), unchanged.

### 2.4. IPC (`src/shared/ipc/contract.ts`, handlers in `src/main/ipc/handlers/forge.ts`)

| Channel | Payload | Returns |
|---|---|---|
| `forge:status` | `{ sessionId }` | per session project: `{ projectId, host \| null, slug, auth: 'ok' \| 'signed-out' \| 'missing-cli' \| 'unsupported', signInCommand }` |
| `forge:recheck-auth` | `{ host }` | the same, refreshed |
| `forge:branches` | `{ sessionId, projectId }` | `string[]` of remote branches |
| `forge:draft-start` / `forge:draft-cancel` | `{ sessionId, projectId, base }` / `{ draftId }` | `{ draftId }`; push events `forge:draft-chunk { draftId, field, text }` and `forge:draft-done { draftId, fallback }` |
| `forge:create-preview` | `{ sessionId, projectId, base, title, draft }` | `{ command }` |
| `forge:create` | `{ sessionId, projectId, base, title, body, draft, confirm: true }` | the stored request, or `FORGE_REJECTED { message }` |
| `forge:list` | `{ sessionId }` | requests with checks and comment summaries |
| `forge:refresh` | `{ sessionId }` | — |
| `forge:log` | `{ checkId, full }` | `{ lines, firstErrorIndex, truncated }` or `LOG_UNAVAILABLE` |
| `forge:rerun` | `{ requestId, checkId \| 'failed' }` | — or `FORGE_REJECTED { message }` |
| `forge:send-check` / `forge:send-comments` | `{ sessionId, checkId }` / `{ sessionId, requestId, commentIds \| 'new' }` | `{ messageId }` |
| `forge:open-external` | `{ requestId \| checkId \| commentId }` | opens the stored host URL with `shell.openExternal` (no renderer-supplied URL) |
| push `session:requests` | `{ sessionId, requests }` | full snapshot, like `session:knowledge-suggestions` |

All schemas are zod-checked. `forge:create` refuses without `confirm: true`. The review's `ReviewPush` gains a `request` field: `{ status: 'unsupported' \| 'signed-out' \| 'not-pushed' \| 'ready' \| 'open', request? }`.

### 2.5. Renderer (`src/renderer/src/lib/`)

- **Store** `stores/pull-requests.svelte.ts`: per-session requests from `forge:list` and `session:requests`; derived `chipCount`, `combinedState`, `hasNewComments`, `hasFailedCheck`. `sessions-list.svelte.ts` reads `failedChecks` from summaries.
- **Review** (`components/review/`): `ReviewFileList.svelte`'s repo group header shows, in order: nothing extra (unsupported host); a sign-in `Banner` with the command and **Check again**; **Open pull request** / **Open merge request** (disabled with "Push the branch first" until pushed, the tooltip reachable by keyboard focus); or the `PR #412 · title` link. New `OpenRequestDialog.svelte`, modelled on `PushDialog`: Into (`Select`), Title, Description, Draft (unticked), exact command, host error, Open and Cancel. Each field has a `touched` flag, so drafted chunks only fill fields the user has not typed in.
- **Comments in the diff:** `NoteSlot` takes a `pr-comment` kind and a `NoteThread` variant shows the author, "on PR #412" or "on MR !412", "Changed since this comment" (the notes' anchor logic), "Sent", "Edited since sent" and **Send to brain**; no reply or resolve. A comment whose line no longer exists shows at the top of its file.
- **Header:** `sessions/PrsChip.svelte` beside `UsageChip` ("PRs · N", a state dot plus a text or shape cue so colour is not the only signal, and a comment marker). It opens `sessions/PrsPanel.svelte`, a modal `Panel` (it needs room and focus trapping), with `PrRow`, `CheckRow` (state, duration, **Rerun**, **Send to brain**, Open on GitHub/GitLab, "Log not available in Arc"), request-level **Rerun failed checks** and **Send new comments to brain**, and `PrCommentList`.
- **Logs:** `CheckLogView.svelte` on a `ui/VirtualLog.svelte` extracted from `TerminalPanel`'s virtualised rows and soft-wrap, so both share it: the last 500 lines, **Show full log**, scrolled to the first error, selectable text.
- **Sidebar:** `SessionRow.svelte` and `GroupSidebar.svelte` show a red dot with an aria-label when `failedChecks` is set.
- **Design Preview:** inert samples of the five header states, the dialog drafting and with an error, the chip in each state with the comment marker, the panel with mixed checks, the log view (short, long, unavailable) and a PR comment in each state.

### 2.6. Spikes before building (`context/spec/017-pull-requests-and-ci/spikes.md`)

| Spike | What it settles | Needs approval |
|---|---|---|
| F1 | Record `gh pr list/view/checks --json`, the `gh api` comment, review and job-log responses, and the `glab api` MR, pipeline, job, trace and discussions responses, as scrubbed fixtures under `tests/fixtures/forge/<cli>@<version>/` | no (read-only, public repos) |
| F2 | `auth status` output when signed in, signed out and offline, for both CLIs | no |
| F3 | Real create (draft and ready), duplicate-request error, stdin body, `glab mr create` with no push or prompt, and both reruns (`--failed`, `--job`, the refusal while a run is still going), on a scratch GitHub repo and a scratch GitLab project owned by the user | yes, once (user approved 2026-12-05; repo names asked for at the time) |
| F4 | One-shot drafting on Claude, Codex and Cursor: flags for no tools and no saved session, latency and token cost | yes, once per provider |

---

## 3. Impact and Risk Analysis

- **System dependencies:** the review push state (`ReviewService.pushStateOf`, `ReviewPush`), `SessionService.sendMessage`, the notes anchor logic, `NotificationService`, `CliResolver`, `SessionHeader`/`SessionSummary` DTOs, `event-kinds.ts`, and the git wrapper (`config --get` only; no new git subcommands).
- **Risks and mitigations:**
  - *Arc publishing without a click.* All publish argv lives in `forge-publish.ts`; `tests/unit/forge/publish-guard.test.ts` scans the source so only that file contains create, rerun or retry forms and only `ipc/handlers/forge.ts` imports it; `forge:create` needs `confirm: true`; the bridge has no route to it.
  - *Prompt injection from logs and comments.* Host text is fenced and labelled as untrusted in the message, and nothing is sent without the user's click.
  - *CLI output drift.* Parsers are tested against recorded fixtures pinned to `gh` 2.83.1 and `glab` 1.92.1; unknown fields are ignored and missing ones degrade to "Log not available in Arc" rather than failing the panel.
  - *Rate limits with many sessions.* Two calls at a time, 5 min for background sessions, back-off on 403/429, merged and closed requests stop refreshing.
  - *Wrong host detection.* Only exact `github.com`/`gitlab.com` URLs are recognised; anything else shows Push branch only, matching the functional spec.
  - *Duplicate notifications.* Notification state is stored per request and head commit or comment id.
  - *Drafting cost or failure.* The one-shot uses the lightest model, is capped at about 12,000 characters, records its tokens, and falls back to a template with no model.
  - *Base branch missing on the remote.* The dialog lists remote branches; if the session's base is not among them, Into starts empty and Open stays disabled until one is chosen.
  - *Privacy.* The `forge` log scope logs host, request number, exit codes and error kinds only, never comment bodies, logs or titles (a log-privacy test like spec 012's).

---

## 4. Testing Strategy

- **Unit (main):** URL parsing and host detection; the read-only allowlist (refuses publish verbs and non-GET `api`); `check-log` error finding and windows; normalisation of recorded fixtures for both hosts; drafting input building and the fallback; notice decisions across restarts; the repositories' sync and derived "Edited since sent"; `publish-guard` source scan; log privacy. Fake binaries are named with `HARNESS_GH_BIN` / `HARNESS_GLAB_BIN`; as with `claude-plan-probe`, the real CLIs never run under Vitest or E2E unless a fake is named.
- **Unit (renderer):** store derivations, the dialog's typing-wins rule, the header button state matrix, comment label states. Run from the main checkout (symlinked `node_modules` worktrees break 11 renderer files).
- **E2E (Playwright):** scripted `tests/e2e/fixtures/fake-gh.mjs` and `fake-glab.mjs` with scenario folders (open, checks running then failing, log, rerun, comments, merged), on top of the review rig's temporary bare `origin`. Covers: sign-in banner and Check again; Open pull request through to the `PR #` link; an existing request found; the chip going amber then red and the notification while unfocused; Show full log; Rerun; Send to brain producing one conversation message and a Plan-first plan; a comment under line 42; close and reopen.
- **Real turns:** spikes F3 and F4 as above, recorded with READMEs like earlier specs.
