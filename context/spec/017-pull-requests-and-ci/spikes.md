# Spike results: Pull Requests and CI (spec 017)

Recorded 2026-12-05 with `gh 2.83.1` and `glab 1.92.1` on macOS. Fixtures live under `tests/fixtures/forge/gh@2.83.1/` and `tests/fixtures/forge/glab@1.92.1/`; each folder's `README.md` lists every file with its exact argv, exit code and stream. Only read commands were run. The user's sign-in and config were not touched: signed-out and offline runs used an empty temporary `GH_CONFIG_DIR` / `GLAB_CONFIG_DIR` and an unreachable proxy.

Later slices (the parsers in `forge-read.ts`, the auth check in `forge-detect.ts`, `check-log.ts` and the fakes) build against these outcomes.

---

## F1 and F2: GitHub (`gh`)

### Commands and shapes

- **Always pass the repo explicitly** (`-R owner/name`, or the path in `api`). Not one command was run from a repository.
- `gh pr list -R <r> --head <branch> --state all --json ...` returns a JSON array, `[]` and exit 0 when the branch has no request. Fields recorded: `number,title,state,isDraft,headRefName,baseRefName,url,mergedAt,closedAt,updatedAt,headRefOid,author`. `state` is `OPEN`, `MERGED` or `CLOSED`; `mergedAt` and `closedAt` are `null` while open. `author` is `{id, is_bot, login, name}`.
- `gh pr view <n> -R <r> --json ...` has `number,title,state,isDraft,headRefName,baseRefName,headRefOid,url,mergedAt,closedAt,mergeStateStatus,reviewDecision,author,comments,reviews,statusCheckRollup`. **`comments` here are issue comments only** (no line comments); `reviews` carry the review body and state, not line comments. Line comments need `api repos/o/r/pulls/N/comments`.
- Surprise: `gh pr view 99999999 -R cli/cli --json number` prints `{"number":99999999}` with exit 0 (gh answers from the argument without asking the host). Any `--json` list that includes another field fails correctly (`GraphQL: Could not resolve to a PullRequest ...`, exit 1). `findRequest` must use `pr list --head`, never `pr view --json number`, to test existence.
- `statusCheckRollup` items are `__typename: "CheckRun"` (`name, status, conclusion, detailsUrl, startedAt, completedAt, workflowName`) or `"StatusContext"` (older commit statuses; seen in listings, not fixtured). `pr checks` is the simpler source.
- `gh pr checks <n> -R <r> --json bucket,name,state,link,startedAt,completedAt,workflow,description,event`: array of `{bucket, name, state, link, startedAt, completedAt, workflow, description, event}`.
  - `bucket` seen: `pass`, `fail`, `pending`, and `skipping` (in a listing of PR 15152; not fixtured). `cancel` not observed. `state` is the raw check state: `SUCCESS`, `FAILURE`, `QUEUED` (others such as `IN_PROGRESS`, `SKIPPED`, `CANCELLED` not observed; map from `bucket` first).
  - An unstarted or pending check has `startedAt` / `completedAt` of `0001-01-01T00:00:00Z` (Go zero time), not null. Treat that value as "no time".
  - `workflow` is `""` and `event` is `""` for checks that are not Actions jobs.
- **Exit codes of `pr checks`**: with `--json` the exit is **0 even when checks failed or are pending** (observed for a failed PR, a failed-and-pending PR and a pending-only PR). Without `--json`, a failed check gives exit 1, and **exit 8 appears only when checks are pending and none failed** (observed: `microsoft/vscode` PR 352118, one pending `license/cla`). A PR with both a failure and a pending check exits 1, not 8. Using `--json` avoids the exit-code juggling; keep "8 counts as success" for any text-mode use.
- Check `link` formats:
  - Actions job: `https://github.com/<o>/<r>/actions/runs/<runId>/job/<jobId>`. Run id and job id come from that regex; the job id is the one `actions/jobs/<id>/logs` takes.
  - Non-Actions check run (CodeQL): `https://github.com/<o>/<r>/runs/<checkRunId>`, no run or job. `api repos/o/r/check-runs/<id>` returns it with `output.title`, `output.summary` and `details_url`; there is no log, so `hasLog: false`.
  - Outside status (Vercel, Socket, CLA bot): any other host (`https://vercel.com/...`, `https://socket.dev/...`, `https://github.com/apps/...`). No log in Arc.
- `gh run view <runId> -R <r> --json jobs,status,conclusion,databaseId,headSha`: jobs have `databaseId` (the job id), `name`, `status`, `conclusion`, `startedAt`, `completedAt`, `url`, `steps`. `api repos/o/r/actions/jobs/<id>` has `run_id`, `workflow_name`, `head_sha`, `run_attempt`, `steps`.
- Comments:
  - `api repos/o/r/pulls/N/comments` (line comments): `id` (numeric), `pull_request_review_id`, `path`, `line` (current line, `null` when outdated), `original_line`, `side`, `start_line`, `diff_hunk`, `commit_id`, `original_commit_id`, `in_reply_to_id` (present on replies only), `user.login`, `body`, `created_at`, `updated_at`, `html_url`, `author_association`, `subject_type`, `position` (`null` when outdated). "Changed since this comment" can be derived from `commit_id` vs the current head and from `line == null`.
  - `api repos/o/r/issues/N/comments`: `id`, `user.login`, `body`, `created_at`, `updated_at`, `html_url`, `author_association`.
  - `api repos/o/r/pulls/N/reviews`: `id`, `user.login`, `body` (may be empty), `state` (`COMMENTED`, `APPROVED`, `CHANGES_REQUESTED`), `submitted_at`, `commit_id`, `html_url`. Empty-body reviews are the wrapper for line comments and should be dropped from the list.
  - Bots appear as ordinary users (`login: "Copilot"`, `copilot-pull-request-reviewer[bot]`); `user.type` is `Bot` for them.
- Viewer: `gh api user` returns the full user object; `login` is the only field needed (`api-user.shape.json` keeps the keys).
- Pagination: `gh api` returns the first page (30 items) only. `Link: <...&page=2>; rel="next", <...>; rel="last"` is in the headers (`-i`). `--paginate` follows it and, for array endpoints, **merges the pages into one valid JSON array** (verified with `per_page=1`: two items, parses as one document). `--paginate --slurp` gives an array of arrays but cannot be combined with `--jq`. Plan: use `--paginate` with `per_page=100`.
- Errors: `api` on a missing resource prints the JSON error body to stdout and `gh: Not Found (HTTP 404)` to stderr, exit 1. `gh pr list --head <missing>` is exit 0 with `[]`; `gh pr view <missing-branch>` is exit 1, `no pull requests found for branch "..."`.
- Log: `gh api repos/o/r/actions/jobs/<jobId>/logs` follows the redirect and prints the whole log as text, exit 0 (273 lines, 22 KB, for a 42-second job). Format:
  - the first line starts with a UTF-8 BOM (`U+FEFF`) before the timestamp;
  - every line has a timestamp prefix `2026-12-04T19:41:09.2287967Z ` (7 fractional digits, `Z`, one space);
  - `##[group]Title` / `##[endgroup]` fold sections, `##[error]...` marks errors (every line of a multi-line error has its own marker), and the failing step ends with `##[error]Process completed with exit code 1.`. In the fixture the first `##[error]` is the first real error line (line 222); the tool output above it (`Vulnerability #1: ...`) has no marker;
  - ANSI escapes are rare (2 lines in this log) and there is no carriage return.
  - A job that does not exist gives HTTP 404 on stderr, exit 1.

### Auth status (F2)

| State | argv | Exit | Stream | Distinguishing text |
|---|---|---|---|---|
| Signed in | `auth status --hostname github.com` | 0 | stdout | `✓ Logged in to github.com account <login> (keyring)` |
| Signed out (empty config) | `auth status` or `auth status --hostname github.com` | 1 | stderr | `You are not logged into any GitHub hosts. To log in, run: gh auth login` |
| Offline, signed in | `auth status --hostname github.com` with the network unreachable | 1 | stderr | `X Failed to log in to github.com account <login> (keyring)` ... `The token in keyring is invalid.` |
| Invalid token (online, `GH_TOKEN` set) | same | 1 | stdout | `X Failed to log in to github.com using token (GH_TOKEN)` ... `The token in GH_TOKEN is invalid.` |

Important and surprising: **`gh auth status` offline is indistinguishable from an invalid token.** It prints "Failed to log in ... The token in keyring is invalid." and says nothing about the network, so exit code and text alone cannot tell "offline" from "token revoked". Rule for `checkAuth`:

1. `You are not logged into any GitHub hosts` (or an empty account list) means `not-signed-in`.
2. `Logged in to` and exit 0 means signed in.
3. `Failed to log in` is ambiguous: follow it with a cheap `gh api user` probe. If the probe also fails, its stderr names the cause: `Get "https://api.github.com/user": proxyconnect tcp: dial tcp 127.0.0.1:9: connect: connection refused` (proxy refused) or `error connecting to <host>` plus `check your internet connection or https://githubstatus.com` (DNS failure, simulated with an unresolvable proxy host; the real api.github.com text was not observable offline). Either is `network`. A probe that fails with HTTP 401 (`HTTP 401` / `Bad credentials`) means the token is invalid, so `not-signed-in`. Treat an unrecognised failure as `network` (retry on the next watcher tick) rather than telling a signed-in user to sign in.

Other commands in the same states:
- Signed out: `gh pr list ...` and `gh api ...` exit **4** with `To get started with GitHub CLI, please run:  gh auth login` and `Alternatively, populate the GH_TOKEN environment variable ...` on stderr (printed twice for `pr list` in this run). Exit 4 is the "needs auth" code.
- Offline: `gh pr list` and `gh api` exit 1 with the transport error on stderr (`Post "https://api.github.com/graphql": proxyconnect tcp: ...` or `error connecting to <host>`).
- Not observed: a signed-in 403/429 rate-limit response (response headers show `X-Ratelimit-Limit/Remaining/Resource` and `Cache-Control: private, max-age=60`; `ETag` is returned, so conditional requests are possible but `gh api` has no built-in support beyond passing headers, which the read-only allowlist refuses).

### Other findings for later slices

- Token scopes shown by `auth status` (`repo`, `workflow`, `read:org`) are not needed by Arc; never parse or store the token line.
- Everything worked with `NO_COLOR=1` and `GH_PROMPT_DISABLED=1`; no prompts, no pager output when stdout is a pipe.

---

## F1 and F2: GitLab (`glab`)

### Commands and shapes

- Project path in `api` is URL-encoded (`gitlab-org%2Fcli`); `-R group/project` works for `glab mr ...`. A numeric project id also works and is **required for pipelines and jobs of a forked MR**, see below.
- `glab api "projects/<p>/merge_requests?source_branch=<b>&state=all"`: array (`[]` and exit 0 when none). Items have `iid`, `state` (`opened`, `merged`, `closed`), `draft`, `title`, `web_url`, `source_branch`, `target_branch`, `sha`, `merged_at`, `closed_at`, `user_notes_count`, `author`, `source_project_id`, `target_project_id`. **The list items do not include `head_pipeline`**; the single-MR response (`merge_requests/<iid>`) does (`head_pipeline.{id, project_id, sha, ref, status, web_url, detailed_status}`) and also `detailed_merge_status` and `diff_refs.head_sha`.
- `glab mr list -R group/project --output json` and `glab mr view <iid> -R ... --output json` return the same MR objects (fixtured); `api` is used for everything so the shapes are uniform.
- `glab api "projects/<p>/merge_requests/<iid>/pipelines"`: newest first; items `{id, iid, project_id, sha, ref, status, source, created_at, updated_at, web_url}`. `status` seen: `success`, `failed`. `source` is `merge_request_event` or `push`.
- **Surprise: pipelines of an MR from a fork live in the fork's project.** `project_id` in the pipeline list (89737520) differs from the MR's `target_project_id` (34675721), and `projects/<target>/pipelines/<id>/jobs` and `projects/<target>/jobs/<id>/trace` return `404 Not found` (`glab: 404 Not found (HTTP 404)` on stderr, `{"message":"404 Not found"}` on stdout, exit 1). Always use the pipeline's own `project_id` for `pipelines/:id/jobs`, `jobs/:id` and `jobs/:id/trace`. Session branches pushed to the same project (the normal Arc case) have equal ids, but the code must not assume it.
- Jobs: `glab api "projects/<pid>/pipelines/<id>/jobs?per_page=100"` returns `{id, status, stage, name, allow_failure, failure_reason (failed only), started_at, finished_at, duration, queued_duration, web_url, pipeline, ...}`. Statuses seen: `success`, `failed`, `skipped`, `manual`. `allow_failure: true` on the `manual` job. `failure_reason` seen: `script_failure`. `duration` is seconds as a float (740.84). The job URL for "Open on GitLab" is `web_url`. Not observed: `running`, `pending`, `created`, `canceled`, `waiting_for_resource`.
- Trace: `glab api "projects/<pid>/jobs/<id>/trace"` prints the raw log as text, exit 0. Format (see `job-trace.txt`):
  - every line has an ISO timestamp prefix and a stream marker, `2026-12-05T02:18:15.269595Z 00O ` (`O` stdout, `E` stderr; the digits are a stream/flag counter; a `+` after `00O` marks a continuation line);
  - ANSI colour codes and `\r` are present (`ESC[0K`, `ESC[0;m`, `ESC[31;1m`), and runner section markers appear as lines `section_start:<unix>:<name>\r ESC[0K` and `section_end:...`;
  - the failure has no single marker. This `go test` job shows `=== FAIL:` and `Error:` blocks, then `ERROR: Job failed: exit code 2` (red, `ESC[31;1mERROR: ...`) as the last line, and `make: *** [...] Error 1` on stderr. `check-log.ts` should accept `ERROR: Job failed` as the final fallback and, before it, the usual markers (`FAIL`, `Error:`, `error:`, `panic`).
- Discussions: `glab api "projects/<p>/merge_requests/<iid>/discussions?per_page=100"` returns `[{id, individual_note, notes: [...]}]`. A note has `id`, `type` (`DiffNote` for line comments, `DiscussionNote` for threaded general comments, `null` for plain notes), `body`, `author.username`, `created_at`, `updated_at`, `system` (true for events like "added 1 commit", "requested review", "assigned"), `resolvable`, `resolved`, and for diff notes `position.{new_path, old_path, new_line, old_line, head_sha, base_sha, start_sha}`. System notes must be dropped (`system == true`); in the fixture 11 of 25 discussions are system-only. A thread's first note is the root and later notes are replies. `updated_at` changes on edit, which gives "Edited since sent". For a comment on a removed line `new_line` is expected to be null with `old_line` set (not observed in this MR).
- Viewer: `glab api user` returns the user object; `username` is the field needed.
- Pagination: header `Link: <...&page=2...>; rel="next"` plus `X-Next-Page`, `X-Page`, `X-Per-Page`, `X-Total`, `X-Total-Pages` (default 20 per page). `glab api` returns **one page unless `--paginate`** is given; with `per_page=100` most MRs fit in one call, but comment-heavy MRs (this one: 25 discussions) need `--paginate`. **`glab api --paginate` does not merge pages: it prints one JSON array per page back to back (`[...][...]`), which is not a single valid JSON document** (verified with `per_page=10` on the discussions, 3 pages). Unlike `gh`, the parser must split concatenated arrays (or request pages itself with `page=N` and read `X-Next-Page` via `-i`).
- Errors: HTTP errors are `glab: 404 Not found (HTTP 404)` on stderr and exit 1.

### Auth status (F2)

All `glab auth status` output goes to **stderr**, stdout is empty in every state.

| State | argv | Exit | Distinguishing text |
|---|---|---|---|
| Signed in | `auth status` (or `--hostname gitlab.com`, identical) | 0 | `✓ Logged in to gitlab.com as <username> (<config path>)` and `✓ Token found: ***` |
| Signed out (empty config, no token env) | `auth status` | 1 | `x gitlab.com: API call failed: GET https://gitlab.com/api/v4/user: 401 {message: 401 Unauthorized}`, `! No token found (checked config file, keyring, and environment variables).`, then `X could not authenticate to one or more of the configured GitLab instances..` |
| Offline, signed in | `auth status` with the network unreachable | 1 | `x gitlab.com: API call failed: Get "https://gitlab.com/api/v4/user": proxyconnect tcp: dial tcp 127.0.0.1:9: connect: connection refused`, **and** `✓ Token found: ***` |
| Offline, signed out | same, empty config | 1 | the same transport error and `! No token found ...` |

Unlike gh, glab separates the cases in text: **`401` and `No token found` mean signed out; a transport error (`Get "https://...": proxyconnect`, `dial tcp`, `lookup ...: no such host`) with `Token found` means network.** Match on `401` / `No token found` first. A signed-in line containing an `x gitlab.com: API call failed` with a non-401 message is `network` (or a server error), not signed out.

Other commands:
- Signed out, `glab api ...` exits 1 with `ERROR` and `Unauthenticated.` (even for a public project; without a token glab does not send the request).
- Offline, `glab api user` exits 1 with `ERROR` and `Get "https://gitlab.com/api/v4/user": proxyconnect tcp: ...`; an unresolvable proxy host gives `... lookup <host>: no such host`.
- The signed-in line prints the config path under the user's home; never show or log that line.
- Unauthenticated HTTP reads (curl, not glab): the public MR list returns 200, `merge_requests/N/discussions` (HEAD) and a job trace return 401. So public projects can be listed anonymously but comments and logs need a token; Arc only reads after a successful `auth status`.

---

## F3: GitHub and GitLab create, duplicate, rerun and retry

Run 2026-12-05 with `gh 2.83.1` and `glab 1.92.1`, once, on two new private scratch repositories both named `arc-forge-scratch` (one on github.com, one on gitlab.com, under the signed-in accounts; logins are recorded as `scratch-owner` in the fixtures). Both repositories are left in place for the user to delete. Every command ran with stdin closed (or the body file) under a 60 s alarm, and every `gh`/`glab` call named the repo explicitly. **Caveat: the working directory was the scratch git clone each time, so "create from a directory that is not the repo" was not observed; Arc must still run create with `cwd` set to the worktree.** Fixtures: files prefixed `f3-` in both fixture folders, listed in their READMEs.

### GitHub

- **Create argv that works:** `gh pr create --repo OWNER/REPO --base main --head arc/f3-scratch --title "<title>" --body-file - --draft`, body on stdin. Exit 0, stdout is exactly one line, the PR URL (`https://github.com/OWNER/REPO/pull/N`), stderr empty, no prompt, no editor, no push (the branch was pushed with `git` first). Without `--draft` the same argv gives a ready PR (`isDraft: false`); with it `isDraft: true`.
- **Body on stdin:** arrives byte for byte, including backticks, double quotes and `$dollar` (`f3-pr-view-draft-body.json`). The exact argv is safe to show in the dialog with `--body-file -` and the body shown separately.
- **Duplicate request:** exit 1, stdout empty, stderr two lines: `a pull request for branch "arc/f3-scratch" into branch "main" already exists:` then the existing PR URL. Match on `already exists` and take the URL from the next line; map it to `FORGE_REJECTED` with that text.
- **`gh run rerun <run> --failed` while a job is still running:** exit 1, stderr `run <id> cannot be rerun; This workflow is already running`, stdout empty. Match on `already running`.
- **After the run completed:** `gh run rerun <run> -R OWNER/REPO --failed` exits 0 with **no output at all** on stdout or stderr. `gh run rerun --job <jobId> -R OWNER/REPO` also exits 0 with no output. Success is the exit code alone; do not parse output.
- **Ids change on rerun.** Rerunning failed jobs gave the run a new attempt and **new job ids for every job** (the `pass` and `slow` jobs got new `databaseId`s too, although only `fail` was rerun). The run id stays the same. After a rerun the watcher must re-list checks rather than reuse job ids.
- **In-progress states (`f3-pr-checks-during-rerun.json`, taken 5 s after `rerun --job`):** `pr checks --json` gives `state: "IN_PROGRESS"`, `bucket: "pending"`, `completedAt: "0001-01-01T00:00:00Z"` (the zero date, not null) for the running job, and `startedAt` set. `run view --json` shows the run `status: "in_progress"`, `conclusion: ""`, and the running job `status: "in_progress"`, `conclusion: ""`, with the step `Run sleep 90` `in_progress`. Text `pr checks` exits 8 while anything is pending. A `queued` state was **not** observed (the runner started within the 5 s).
- **`pr checks` only lists the latest attempt:** while the `slow` job was being rerun in attempt 3, the earlier failed `fail` job was **absent** from `pr checks` (only `slow` and `pass` appeared), although the run's attempts API still lists it. A rerun therefore makes a failed check vanish from the list until its replacement exists; the reducer must treat "check missing after a rerun" as pending, not as removed-and-green. The very first poll after `rerun --failed` (about 6 s later) showed the failed job already completed again, since `exit 1` takes a second.
- **Close and delete:** `gh pr close N -R OWNER/REPO` exits 0 and prints `Closed pull request ...` on **stderr**; `git push origin --delete <branch>...` exits 0.
- **Failed-job log:** `api repos/OWNER/REPO/actions/jobs/<id>/logs` starts with a UTF-8 BOM and every line has an ISO timestamp prefix; the failing step prints `ERROR: something` (`f3-failed-job-log.txt`), useful as the `check-log.ts` fixture alongside F1.

### GitLab

- **Create argv that works:** `glab mr create --repo NAMESPACE/PROJECT --source-branch arc/f3-scratch --target-branch main --title "<title>" --description "<body>" --draft --yes`. Exit 0, stdout is the MR URL on its own line (`https://gitlab.com/NS/P/-/merge_requests/N`), stderr is a blank line, `Creating draft merge request for arc/f3-scratch into main in NS/P`, and a blank line. **No prompt and no editor with `--yes` and stdin closed. It does not push:** with a local-only source branch the call exits 1 with `source_branch: [does not exist]` and the remote branch list was unchanged. So Arc must push first (the existing Push flow), then create.
- **Draft:** `--draft` makes the title `Draft: <title>` and `draft: true` on the MR (the API returns the title with the prefix already; do not add `Draft:` in Arc's own title).
- **Body:** passed as the argv value of `--description`, intact for backticks, quotes and `$`. glab here has no stdin body form that was tested, so the body travels on argv. Arc must pass it as an argv element (never through a shell), and the dialog's argv preview must show the body separately, not inline. Argv size limits were not probed.
- **Duplicate request:** exit 1, stdout empty, stderr: `Failed to create merge request. Created recovery file: <path under glab-cli config>/recover/NS/P/mr.json`, `Run the command again with the '--recover' option to retry.`, then an `ERROR` block ending `409 {message: [Another open merge request already exists for this source branch: !1]}.` Match on `409` or `already exists`, and take the `!N` from the message. **Side effect: every failed create writes a recovery file under the user's glab config directory** (also for the unpushed-branch failure). Arc cannot prevent it and must not read it; mention it in the dialog's error text only if useful.
- **Retry argv:** `glab api -X POST projects/<id-or-encoded-path>/jobs/<jobId>/retry`, exit 0, stdout is the full job JSON of the **new** job (new id, `status: "pending"`, `name`, `stage`, `ref`, `pipeline`, `user`, ...). A retried job gets a new id, like GitHub.
- **Retry of a running job:** exit 1, stdout `{"message":"403 Forbidden - Job is not retryable"}`, stderr `glab: 403 Forbidden - Job is not retryable (HTTP 403)`. The refusal is a 403, not a 4xx text about running; map any 403 on retry to `FORGE_REJECTED` with that message.
- **In-progress states:** the pipeline jobs list (`pipelines/<pid>/jobs`) showed `running`, `success`, `failed` for a live pipeline, and `running` for the retried job a few seconds after the retry (the `retry` response itself said `pending`). A `created` or `pending` row in the list was not caught, but the retry response proves `pending` exists. The list is ordered newest first and, after a retry, contains both the new `fail` job and no row for the old failed `fail` job in the same pipeline.
- **Close and delete:** `glab mr close N --repo NS/P` exits 0, stdout `- Closing merge request...` / `Closed merge request !N.` / URL; `git push origin --delete` exits 0.
- **Failed-job trace:** `jobs/<id>/trace` has an ISO timestamp prefix with stream markers (`00O`, `01O`) and section markers; the failing script line prints `ERROR: something` and the last line is `ERROR: Job failed: exit code 1`.
- **Scratch-config mistake worth knowing:** an unquoted `- echo "ERROR: something"` in `.gitlab-ci.yml` is a YAML mapping, so the first MR pipeline was created as `failed` with **zero jobs** and `failure_reason` only visible through GraphQL (`The pipeline failed due to an error on the CI/CD configuration file.`; the REST pipeline object had `failure_reason: null`). The job list of such a pipeline is `[]`. Arc should show "no jobs" rather than assume a failed pipeline has failed jobs. The config was fixed and the MR re-ran with the real jobs.

### What the tech spec got wrong or left open (amend these)

1. **2.1 `forge-publish` says GitLab "no push and no editor (confirmed in spike F3)": confirmed**, but only with `--yes` and a closed stdin; state that the call must run with stdin closed and `cwd` at the worktree, and that Arc must push first.
2. **GitLab body is on argv, not stdin.** The spec's wording "body on stdin" is GitHub only. The dialog preview for GitLab must keep the body out of the displayed argv line.
3. **GitHub `rerun` success prints nothing.** Any code that waits for output (or treats empty output as failure) is wrong; use the exit code. The refusal text is `cannot be rerun; This workflow is already running` (exit 1).
4. **Job ids are replaced by a rerun on both hosts**, and GitHub `pr checks` omits earlier-attempt jobs while the rerun is queued or running. The "immediate refresh after a rerun" must re-list checks and map by name, not by old job id; a check that disappears right after a rerun means "being rerun".
5. **GitLab retry path.** The F3 calls used the URL-encoded project path (`projects/NS%2FPROJECT/jobs/<id>/retry`), which works; whether the `:id` placeholder of 2.1 expands was not tested, so the builder should encode the path itself.
6. **Every failed `glab mr create` leaves a recovery file** in the user's glab config directory (a side effect outside Arc's own data).
7. **`completedAt` for unfinished GitHub jobs is `0001-01-01T00:00:00Z`, not null**, and `conclusion` is `""`; the parser must treat both as "not finished".
8. **Not observed (still open):** a `queued` GitHub state, a `pending`/`created` GitLab row in the list, running create from outside a repository, `glab mr create --description -` for stdin, argv size limits for a long description.

## F4: one-shot drafting on Claude, Codex and Cursor

Recorded 2026-12-05, one real call per provider as the user approved (no retries, no wrong flag to correct), each from an empty scratch folder outside any repository, 90 s limit, stdin closed except where the notes were piped. Fixtures: `tests/fixtures/claude/2.1.334/pr-draft/`, `tests/fixtures/codex/0.163.0/pr-draft/`, `tests/fixtures/cursor/2026.11.13-eacade1/pr-draft/` (each has the input, exact `argv.json`, raw stream, `run.json` and a README).

The fixed input is `input.txt` (1,028 characters: repository `api`, two user requests, one worker report, three commit subjects, a `--stat`) plus `instruction.txt`: reply as `Title: <one line, at most 72 characters>`, a blank line, then a markdown description. All three providers followed that form exactly on the first try.

| | Claude 2.1.334 | Codex 0.163.0 | Cursor 2026.11.13 (Free) |
|---|---|---|---|
| Model | `haiku` (`claude-haiku-5-5`, the registry's `fast` tier) | `gpt-6-luna` (first `fast` entry of the cached list) | `auto` |
| Wall time / exit | 4.43 s / 0 | 5.08 s / 0 | 5.98 s / 0 |
| Tokens | in 2, cache write 1,512, out 800 (503 of them thinking) | in 16,787 (11,392 cached), out 91, reasoning 0 | in 13,758, cache read 4,224, out 240, reasoning 76 |
| Title drafted | "Rate limit POST /auth/login to 5 attempts per IP per minute" (59) | "Add rate limiting to the login endpoint" (39) | "Add rate limiting to login endpoint" (35) |
| Tools offered | none (`init.tools` is `[]`, no MCP) | not removable (see below), none used | not removable in `ask` mode, none used |
| Session file left | no | no | **yes** (a chat, see below) |
| Text arrives | token by token | **once**, at the end | token by token |

### Claude

Argv (the same flags `claude-plan-probe.ts` already uses, plus streaming; all exist in 2.1.334):

```
claude -p --model haiku --output-format stream-json --verbose --include-partial-messages
  --tools "" --strict-mcp-config --disable-slash-commands --setting-sources project
  --settings <file holding {"disableAllHooks":true}> --system-prompt <instruction> --no-session-persistence
```

The notes go on stdin (closed after the write); the instruction travels as `--system-prompt`. `--tools ""` gives an empty tool list, `--strict-mcp-config` with no `--mcp-config` gives no MCP servers, `--disable-slash-commands` removes skills and commands. `init` still lists built-in agents and a few built-in plugins, but no tools.

- **Persistence:** no file was written. A `find ~/.claude/projects -newer <marker>` showed only this session's own transcripts, and no project folder exists for the scratch cwd (`--no-session-persistence` works; the `init` event even prints a `memory_paths.auto` folder that was never created).
- **Stream shape:** `system/init`, `system/status`, `rate_limit_event`, then `stream_event` lines: `content_block_*` for a **thinking block at index 0** (`thinking_delta`, `signature_delta`; Haiku 5.5 thinks even here: 503 of the 800 output tokens) and the text block at index 1 (`content_block_delta` with `delta.type: "text_delta"`, `delta.text`). Then an `assistant` message that repeats the full text (ignore it for streaming), `message_delta`, `message_stop` and `result` (`subtype: "success"`, `result` is the full text, `usage`, `total_cost_usd`, `duration_api_ms`, `is_error`). `system/thinking_tokens` lines are interleaved. Parse only `text_delta` of the text block; the first text arrives only after the thinking, so the dialog waits through the thinking (most of the 4.4 s) before the first character; the stream carries no timestamps, so the time to first text was not measured.
- `--effort <level>` exists in 2.1.334 and may cut the thinking cost and latency; it was not tried (one call only), so the first build should ship without it and add it only after a measured check.
- Token use: `result.usage` and `modelUsage` carry it; the existing parser's `usage` event with `scope: 'turn'` is enough for `usage_turns`.

### Codex

Argv (`codex exec`, not the app-server; the prompt is the instruction plus the notes on stdin through `-`):

```
codex exec --ephemeral --skip-git-repo-check --json -s read-only -m gpt-6-luna
  -c model_reasoning_effort=low --ignore-user-config --ignore-rules
  --disable plugins --disable apps --disable memories --disable multi_agent --disable hooks --color never -
```

`CODEX_HOME` was the user's real one (login is read from it; `--ignore-user-config` skips `config.toml` and so the user's MCP servers and instructions settings).

- **Persistence:** `--ephemeral` ("run without persisting session files") worked: no rollout under `~/.codex/sessions` or `archived_sessions`, and the thread id is not in `state_5.sqlite`'s `threads`. The diagnostic `logs_2.sqlite` and `models_cache.json` are touched by any run. (The app-server's `thread/start` also takes `ephemeral`; Arc sets `false` in `codex-config.ts`. Not exercised here.)
- **No tools:** Codex has no flag that removes its shell tool. The run used `-s read-only` and the disables above, and the model made no tool call (no `command_execution` item in the stream), but "no tools" is enforced by the sandbox and the instruction, not by the CLI. Input was still 16.8 k tokens (11.4 k cached) for a 1 k character prompt: the base prompt and tool schemas dominate; `~/.codex/AGENTS.md` is likely part of it and cannot be skipped by `--ignore-user-config`.
- **Stream shape (`--json`):** exactly four lines: `thread.started {thread_id}`, `turn.started`, `item.completed {item:{id,type:"agent_message",text}}` and `turn.completed {usage:{input_tokens,cached_input_tokens,cache_write_input_tokens,output_tokens,reasoning_output_tokens}}`. **There are no text deltas**: the whole answer arrives in one `item.completed`, so "streaming" in the dialog is a single chunk after about 5 s. A real stream would need the app-server (`item/agentMessage/delta`), which is the heavier path and was not tried.
- **Model:** `gpt-6-luna` is what `ModelRegistry.cheapestFor('codex')` returns for this account (the first `fast`-tier entry; `gpt-5.6-luna` is the other). The id is account specific; always take it from the registry.

### Cursor

Argv (one prompt argument, stdin `/dev/null`):

```
agent -p --output-format stream-json --stream-partial-output --mode ask --model auto --trust --workspace <scratch> "<instruction + notes>"
```

- **Tools:** `--mode ask` is the least access the CLI offers (read-only Q&A); it does not remove the read tools. The stream shows no tool call. `--trust` was passed to avoid the workspace trust prompt (not tested without it); it writes `.workspace-trusted` under the project folder named below.
- **Persistence: cannot be avoided.** No flag skips it. The run left `~/.cursor/chats/<workspace-hash>/<session_id>/{store.db,meta.json}`, `~/.cursor/projects/<cwd with dashes>/agent-transcripts/<session_id>/<session_id>.jsonl` and, for the new workspace, `.workspace-trusted`, `mcp-auth.json`, `repo.json` and `worker.log` in that project folder. The chat is keyed by the workspace folder, so a fixed scratch folder keeps these chats out of every real project's `agent ls`.
- **Stream shape:** `system/init` (`model: "Auto"`), a `user` line that echoes the prompt, `thinking` lines (`subtype: delta`, then `completed`), `assistant` lines with `message.content[0].text` as deltas (165 of them in this run), and `result/success` with `result` (the full text), `duration_ms` and `usage {inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens}`. **The last `assistant` line has no `timestamp_ms` and repeats the whole text**: only `assistant` lines with `timestamp_ms` are deltas. The first text arrives about 0.7 s after the thinking starts.
- Auto picked a model by itself; the init event shows only "Auto", so the model id cannot be recorded in `usage_turns` (store `auto`).

### Recommendation for `draft-service.ts`

1. **Same shape on all three:** the prompt asks for `Title: <line>`, a blank line, then the markdown body. The parser buffers until the first `\n`, strips a leading `Title:` (case-insensitive, tolerated if absent), trims, and cuts the title to 72 characters; everything after the first blank line is the description, streamed as it arrives. If the first line never ends (no newline, the whole answer on one line) or the reply is empty, use the fallback. Keep the Related line in code, as the tech spec says.
2. **Claude:** use the argv above (reuse `buildPlanProbeArgs`' flags; add `--include-partial-messages`, the system prompt and the notes on stdin). Stream from `text_delta` of the text block, ignore thinking and the repeated `assistant` message, finish on `result`. Fixture `draft-stream.jsonl` is the parser test input. Do not add `--effort` until measured.
3. **Codex:** use `codex exec --ephemeral ... --json` as recorded and deliver the whole text in one chunk on `item.completed`. Accept that tools are only sandboxed (`-s read-only`) and that the cost is about 17 k input tokens per call, mostly cached. Do not spawn the app-server for this.
4. **Cursor:** use the argv above, dedupe by skipping `assistant` lines without `timestamp_ms`, and prefer `result.result` as the final text. Run from a fixed folder (`userData/pr-draft`) so the left-behind chat is not in any project. Whether to keep Cursor drafting at all, given the persisted chat, is an Open Question in `tasks.md`.
5. **Where each runs:** a fixed empty folder under Arc's user data (never the repository), stdin closed for Cursor and after the write for the others, 30 s timeout, kill the process on cancel. Wall times of 4.4 to 6 s for a 1 k input mean 30 s leaves room for the 12 k cap; none of this was measured at 12 k.
6. **Tokens:** Claude and Cursor report them in the final line; Codex in `turn.completed`. Map to `usage_turns` with model `haiku`, `gpt-6-luna` (from the registry) and `auto`.
