# Functional Specification: Pull Requests and CI

- **Topic:** After pushing a session branch, the user opens a pull or merge request for it from Arc, sees its checks run, reads why a check failed, reruns failed checks, reads reviewers' comments, and hands failures and comments to the brain to fix.
- **Status:** Draft
- **Author:** redgell

---

## 1. Overview and Rationale (The "Why")

Change review (spec 004) ends at **Push branch**. Everything after that happens outside Arc today. The user opens a browser, finds each repository, opens a pull or merge request by hand, writes a title and description that repeats what the session already knows, and then keeps checking the page to see whether the checks pass. A session often touches two or three repositories, so this is done two or three times, and the requests have no link to each other.

When a check fails, the user copies the error out of the hosting site, comes back to Arc and pastes it to the brain. The brain has no way to see the check itself.

This spec closes that loop inside the session. From the review, the user opens a pull or merge request for each pushed repository, with a title and description the brain drafts from the session's work and the user edits. The session header lists the session's open requests and the state of their checks. When a check fails, the user can read its log in Arc, rerun it, or send it to the brain, which fixes it the same way it handles any other request.

Arc still never publishes anything on its own. Opening a request and rerunning checks happen only when the user clicks, and Arc never merges a request.

**Success looks like this:**

- The user can go from "Pushed" to an open pull or merge request in each repository without leaving Arc, in one dialog per repository.
- The user can see the state of every check on the session's requests from the session header, without opening a browser.
- A failing check reaches the brain with its name, repository and the relevant part of its log in one click, so the user never copies and pastes an error.
- A reviewer's comment on a line shows under that line in change review, and reaches the brain with its file and line in one click.

---

## 2. Functional Requirements (The "What")

### 2.1. Where requests can be opened

- Arc supports repositories hosted on github.com and gitlab.com. Self-hosted GitLab and GitHub Enterprise are not supported in this spec.
- Arc uses the user's existing sign-in to each host from their terminal tools. It does not ask for a password or token of its own.
- A repository whose remote is on another host (including a self-hosted GitLab or GitHub Enterprise), or that has no remote, shows no request actions. It still offers Push branch as today.
- When the user is not signed in to the host, the request actions are replaced by "Sign in to GitHub to open pull requests" (or GitLab and merge requests), with the command to run in Terminal and a **Check again** button.
- **Acceptance Criteria:**
  - [ ] Given a pushed "api" repository whose remote is on GitHub and the user is signed in, when the user opens the review, then the "api" group shows an **Open pull request** button.
  - [ ] Given a pushed repository whose remote is on GitLab, when the user opens the review, then the group shows **Open merge request** instead.
  - [ ] Given a repository whose remote is on neither host, when the user opens the review, then the group shows Push branch and no request button.
  - [ ] Given the user is not signed in to GitHub, when they open the review, then the "api" group shows "Sign in to GitHub to open pull requests" with the sign-in command, and when they sign in in Terminal and click Check again, then Open pull request appears.

### 2.2. Opening a pull or merge request

- After a repository is pushed, its group in the review shows **Open pull request** (GitHub) or **Open merge request** (GitLab). Before it is pushed, the button is shown disabled with the tooltip "Push the branch first".
- Clicking it opens a dialog with:
  - **Into:** the branch the request asks to merge into. It starts as the branch the session branch was created from, such as "dev", and the user can pick another branch from the repository.
  - **Title** and **Description**, drafted by the brain from the session's work in that repository: what was asked, what changed and why, and how it was checked. While the draft is being written the fields show "The brain is drafting…", and the user can type over them at any time.
  - A **Draft** checkbox to open the request as a draft. It starts unticked.
  - When the session has requests in other repositories, a "Related" list at the end of the description linking them, for example "Related: web#418". The line is part of the drafted description, so the user can edit or delete it before opening.
  - The exact command Arc will run, as with Push branch, and **Open** and **Cancel**.
- Arc opens the request only when the user clicks Open. The brain and workers can never open one through this dialog, and Skip all approvals does not change that (spec 015).
- If opening fails, the dialog shows the host's error message and stays open with the user's text intact.
- After it opens, the group shows the request's number and title as a link that opens it in the browser, for example "PR #412 · Fix order sync retries".
- If the branch already has an open request on the host, for example one the user opened in the browser, Arc shows that request instead of the Open button.
- The event log records each request, for example "You opened PR #412 in api".
- **Acceptance Criteria:**
  - [ ] Given "api" has not been pushed, when the user hovers over Open pull request, then the button is disabled and shows "Push the branch first".
  - [ ] Given a session branch created from "dev", when the user clicks Open pull request, then the dialog shows "Into: dev", a title and description that describe the session's changes in api, and the exact command.
  - [ ] Given the brain is still drafting, when the user types in the Title field, then their text stays and the draft does not overwrite it.
  - [ ] When the user opens the dialog, then the Draft checkbox is unticked.
  - [ ] When the user clicks Cancel, then no request exists on the host and the group still shows Open pull request.
  - [ ] When the user clicks Open, then the group shows "PR #" followed by the number and title, and clicking it opens the request in the browser.
  - [ ] Given the host rejects the request, when the user clicks Open, then the dialog shows the host's error and keeps the title and description the user wrote.
  - [ ] Given the user already opened a pull request for the session branch in the browser, when they open the review, then the group shows that request's number and title and no Open button.
  - [ ] Given the session has an open request in "web", when the user opens a request for "api", then the description ends with a Related line linking the web request.

### 2.3. The session's requests in the header

- The session header shows a **PRs** chip once the session has at least one open request, with a count and a dot coloured by the combined check state: green when all checks passed, amber while any are running, red when any failed, grey when there are no checks. The chip says "PRs" for both hosts; GitLab rows inside the panel say "MR".
- Clicking the chip opens a panel listing each request: repository, number, title, state (Open, Draft, Merged, Closed) and its checks.
- Arc keeps the list current while the session is open. A check that changes state shows within one minute.
- When a request is merged or closed on the host, its row shows Merged or Closed and the chip stops counting it. Arc does not delete the session branch.
- When all checks on a request finish while Arc is not in front, a macOS notification says, for example, "api PR #412: 2 checks failed" or "api PR #412: all checks passed".
- The session and its group in the sidebar show a red dot while any of the session's requests has a failed check.
- **Acceptance Criteria:**
  - [ ] Given a session with one open request whose checks are running, when the user looks at the header, then they see "PRs · 1" with an amber dot.
  - [ ] Given a check on that request then fails, when up to one minute has passed, then the dot turns red without the user doing anything.
  - [ ] When the user clicks the PRs chip, then a panel lists each request with its repository, number, title, state and checks.
  - [ ] Given a request is merged on GitHub, when the panel updates, then its row shows "Merged" and the chip count drops by one.
  - [ ] Given Arc is not in front, when all checks on a request finish and one failed, then a macOS notification names the repository, the request number and "1 check failed".
  - [ ] Given Arc is not in front, when all checks on a request finish and all passed, then a macOS notification names the repository, the request number and "all checks passed".

### 2.4. Reading a check

- Each request in the panel lists its checks by name with their state: Waiting, Running, Passed, Failed, Cancelled or Skipped, and how long each took.
- Clicking a failed check shows its log in Arc, opened at the first error, in the same monospaced font as the rest of Arc. Long logs show the last 500 lines with **Show full log**.
- Each check also has **Open on GitHub** (or GitLab) to see it on the host.
- When the host does not give Arc a check's log, for example a check from an outside service, the check shows "Log not available in Arc" and only the Open link.
- **Acceptance Criteria:**
  - [ ] When the user expands a request in the panel, then each check is listed with its name, state and duration.
  - [ ] When the user clicks a failed check, then its log opens scrolled to the first error line.
  - [ ] Given a log longer than 500 lines, when it opens, then the last 500 lines are shown, and the whole log appears after the user clicks Show full log.
  - [ ] Given a check from an outside service, when the user clicks it, then they see "Log not available in Arc" and an Open link.

### 2.5. Rerunning failed checks

- A request with failed checks has **Rerun failed checks**, and each failed check has **Rerun**. Arc reruns only when the user clicks. The brain and workers cannot rerun checks. Rerunning publishes nothing new, so it happens on click with no confirmation.
- After a rerun starts, the check shows Running and the chip turns amber.
- If the host refuses the rerun, for example because the user lacks permission, the check shows the host's message.
- **Acceptance Criteria:**
  - [ ] Given a request with two failed checks, when the user clicks Rerun failed checks, then both checks show Running and the chip dot turns amber.
  - [ ] Given the host refuses a rerun, when the user clicks Rerun, then the check shows the host's message and stays Failed.

### 2.6. Asking the brain to fix a failure

- Each failed check has **Send to brain**. It sends one message to the conversation with the repository, the request, the check's name, and the part of its log around the error. The message shows in the conversation so the user can see what was sent.
- The brain then plans or makes the fix like any other request, following the session's mode: in Plan-first it shows a plan first. Workers work on the same session branch, so the fix lands in change review as usual.
- After the fix is merged, the review shows the repository as having changes not yet pushed, and the user pushes again with Push branch. The open request updates with the new commits and its checks run again.
- Arc never sends a failure to the brain by itself; there is no automatic option.
- **Acceptance Criteria:**
  - [ ] When the user clicks Send to brain on a failed check, then the conversation shows one message naming the repository, the request number, the check and the error lines, and the brain replies.
  - [ ] Given the session is in Plan-first, when the brain answers a sent failure, then it shows a plan and no worker starts until the user approves.
  - [ ] Given the brain's fix has been merged, when the user opens the review, then the repository shows Push branch again, and after pushing, the request's checks show Running.

### 2.7. Reviewers' comments

- Comments that reviewers leave on a session's request on the host are shown in Arc. Arc picks up new comments on the same schedule as checks, within one minute.
- In the PRs panel, each request shows a comment count, for example "3 comments · 2 new", and lists its comments with the author, time and text. Comments on a line also show the file and line. Comments the user wrote themselves on the host are shown but not counted as new.
- In change review, a comment on a line appears under that line, marked with the reviewer's name and "on PR #412" (or MR), next to the user's own notes. If later commits changed that line, it shows "Changed since this comment", as notes do (spec 004).
- Each comment has **Send to brain**, and each request has **Send new comments to brain**, which sends every comment not sent before as one message, with the file and line for line comments. The message shows in the conversation, and the brain handles it like the user's own notes, following the session's mode.
- Comments sent to the brain are marked "Sent". A comment the reviewer edits after it was sent shows "Edited since sent". A comment deleted on the host disappears from Arc.
- Arc never sends comments to the brain by itself, and never posts, replies to or resolves comments on the host.
- When a new comment arrives while Arc is not in front, a macOS notification says, for example, "api PR #412: new comment from Sam".
- The PRs chip shows a comment marker while any request has new comments.
- **Acceptance Criteria:**
  - [ ] Given a reviewer leaves two comments on PR #412, when up to one minute has passed, then the PRs panel shows "2 comments · 2 new" on that request and the chip shows a comment marker.
  - [ ] Given a reviewer commented on line 42 of api/src/sync/queue.ts, when the user opens that file in change review, then the comment appears under line 42 with the reviewer's name and "on PR #412".
  - [ ] Given three comments not yet sent, when the user clicks Send new comments to brain, then the conversation shows one message with all three, each line comment with its file and line, and the comments show "Sent".
  - [ ] Given a sent comment, when the reviewer edits it on the host, then it shows "Edited since sent" in Arc.
  - [ ] Given the user commented on their own request on the host, when the panel updates, then the comment is listed but not counted as new.
  - [ ] Given Arc is not in front, when a reviewer leaves a comment, then a macOS notification names the repository, the request number and the reviewer.

### 2.8. Resuming a session

- A session's requests, their latest check states and their comments, including which were sent to the brain, are kept when the session is closed, and refreshed when it is reopened.
- **Acceptance Criteria:**
  - [ ] Given a session with an open request, when the user closes and reopens it, then the PRs chip and panel show the same request, checks that finished while it was closed show their new state, and comments left while it was closed show as new.

---

## 3. Scope and Boundaries

### In-Scope

- Opening pull requests on GitHub and merge requests on GitLab for pushed session branches, from change review, on the user's click.
- Brain-drafted titles and descriptions that the user edits, a target branch picker, draft requests, and links between a session's related requests.
- Showing requests the user opened outside Arc for the session branch.
- A header chip and panel with each request's state and checks, kept current while the session is open, with macOS notifications when checks finish.
- Reading check logs, rerunning failed checks, and sending a failure to the brain.
- Reading reviewers' comments from the host in the PRs panel and in change review, and sending them to the brain.

### Out-of-Scope

- Merging, approving, or closing requests from Arc. These stay on the host.
- Replying to, resolving or writing review comments on the host from Arc. Comments are read in Arc and answered on the host.
- Watching checks on branches that are not session branches, such as "dev".
- Hosts other than github.com and gitlab.com, including self-hosted GitLab and GitHub Enterprise.
- Sending failed checks to the brain automatically.
- Opening a request without pushing first, or the brain or a worker opening one.
- Setting reviewers, labels or assignees on the request.

---

## Change Log
