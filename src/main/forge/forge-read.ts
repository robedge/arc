import type { CheckLog } from '../../shared/types/forge'
import { prepareLog } from './check-log'
import { FORGE_DOMAINS, LOG_TIMEOUT_MS } from './forge-cli'
import type { ForgeCli } from './forge-cli'
import { forgeErr, forgeOk } from './forge-types'
import type {
  CheckState,
  ChecksRead,
  ForgeCheck,
  ForgeComment,
  ForgeHost,
  ForgeRequest,
  ForgeResult,
  RepoRef,
  RequestRead,
  RequestState
} from './forge-types'

/**
 * Host-neutral reads on top of `forge-cli` (spec 017, tech spec 2.1). Output comes from the user's CLIs, so
 * every field is checked before it is kept; an item that does not fit is dropped, never guessed at.
 */

const unexpected = (): ForgeResult<never> =>
  forgeErr({ kind: 'rejected', message: 'The host answered in a way Arc does not understand.' })

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The request's address, only when it is https on the host itself (it is opened in the browser later). */
function hostUrl(value: unknown, host: RepoRef['host']): string | null {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname === FORGE_DOMAINS[host] ? value : null
  } catch {
    return null
  }
}

function githubRequest(item: unknown): ForgeRequest | null {
  if (!isRecord(item)) return null
  const { number, title, state, isDraft, baseRefName, headRefOid } = item
  const url = hostUrl(item['url'], 'github')
  if (typeof number !== 'number' || !Number.isInteger(number) || url === null) return null
  if (typeof title !== 'string' || typeof baseRefName !== 'string') return null
  let mapped: RequestState
  if (state === 'OPEN') mapped = isDraft === true ? 'draft' : 'open'
  else if (state === 'MERGED') mapped = 'merged'
  else if (state === 'CLOSED') mapped = 'closed'
  else return null
  return {
    number,
    title,
    url,
    state: mapped,
    targetBranch: baseRefName,
    headSha: typeof headRefOid === 'string' ? headRefOid : null
  }
}

function gitlabRequest(item: unknown): ForgeRequest | null {
  if (!isRecord(item)) return null
  const { iid, title, state, draft, target_branch: target, sha } = item
  const url = hostUrl(item['web_url'], 'gitlab')
  if (typeof iid !== 'number' || !Number.isInteger(iid) || url === null) return null
  if (typeof title !== 'string' || typeof target !== 'string') return null
  let mapped: RequestState
  if (state === 'opened') mapped = draft === true ? 'draft' : 'open'
  else if (state === 'merged') mapped = 'merged'
  else if (state === 'closed' || state === 'locked') mapped = 'closed'
  else return null
  return {
    number: iid,
    title,
    url,
    state: mapped,
    targetBranch: target,
    headSha: typeof sha === 'string' ? sha : null
  }
}

/** An open or draft request first, else the newest; the highest number is the newest. */
export function pickRequest(requests: readonly ForgeRequest[]): ForgeRequest | null {
  const newest = (list: readonly ForgeRequest[]): ForgeRequest | null =>
    list.reduce<ForgeRequest | null>(
      (best, r) => (best === null || r.number > best.number ? r : best),
      null
    )
  return (
    newest(requests.filter((r) => r.state === 'open' || r.state === 'draft')) ?? newest(requests)
  )
}

/**
 * The request whose source branch is `branch`, in any state, or null when there is none. GitHub lists with
 * `--head` (a lookup by number answers without asking the host, spike F1); GitLab reads the merge request
 * list of the project, which the fixtures prove.
 */
export async function findRequest(
  cli: ForgeCli,
  ref: RepoRef,
  branch: string
): Promise<ForgeResult<ForgeRequest | null>> {
  const run =
    ref.host === 'github'
      ? await cli.run('github', [
          'pr',
          'list',
          '--repo',
          ref.slug,
          '--head',
          branch,
          '--state',
          'all',
          '--json',
          'number,title,url,state,isDraft,baseRefName,headRefOid'
        ])
      : await cli.run('gitlab', [
          'api',
          `projects/${encodeURIComponent(ref.slug)}/merge_requests?source_branch=${encodeURIComponent(branch)}&state=all`
        ])
  if (!run.ok) return run
  const parsed = parseJson(run.value.stdout)
  if (!Array.isArray(parsed)) return unexpected()
  const read = ref.host === 'github' ? githubRequest : gitlabRequest
  const requests = parsed.map(read).filter((r): r is ForgeRequest => r !== null)
  // Items that did not parse are dropped, but a list where none did is a host answer we cannot use.
  if (parsed.length > 0 && requests.length === 0) return unexpected()
  return forgeOk(pickRequest(requests))
}

// ---- one request, by number ----

const REQUEST_FIELDS = 'number,title,url,state,isDraft,baseRefName,headRefOid'

function gitlabPipeline(item: unknown): RequestRead['pipeline'] {
  if (!isRecord(item) || !isRecord(item['head_pipeline'])) return null
  const { id, project_id: projectId, status } = item['head_pipeline']
  if (typeof id !== 'number' || !Number.isInteger(id)) return null
  if (typeof projectId !== 'number' || !Number.isInteger(projectId)) return null
  return { id, projectId, status: typeof status === 'string' ? status : '' }
}

/**
 * The request with this number as the host reports it now: state, title, draft, head commit. GitHub reads
 * `pr view` (it fails properly for a missing number once a field is asked for, spike F1); GitLab reads the
 * single merge request, the only read that carries the head pipeline.
 */
export async function readRequest(
  cli: ForgeCli,
  ref: RepoRef,
  number: number
): Promise<ForgeResult<RequestRead>> {
  const run =
    ref.host === 'github'
      ? await cli.run('github', [
          'pr',
          'view',
          String(number),
          '--repo',
          ref.slug,
          '--json',
          REQUEST_FIELDS
        ])
      : await cli.run('gitlab', [
          'api',
          `projects/${encodeURIComponent(ref.slug)}/merge_requests/${number}`
        ])
  if (!run.ok) return run
  const parsed = parseJson(run.value.stdout)
  const request = ref.host === 'github' ? githubRequest(parsed) : gitlabRequest(parsed)
  if (request === null || request.number !== number) return unexpected()
  return forgeOk({ ...request, pipeline: ref.host === 'gitlab' ? gitlabPipeline(parsed) : null })
}

// ---- checks ----

/** The Go zero time `gh` prints for a check that has not started or finished. */
function timeOf(value: unknown): number | null {
  if (typeof value !== 'string' || value === '' || value.startsWith('0001-01-01')) return null
  const at = Date.parse(value)
  return Number.isNaN(at) ? null : at
}

/** `.../actions/runs/<run>/job/<job>` of the request's own repository. */
const ACTIONS_JOB =
  /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)\/job\/(\d+)(?:[/?#]|$)/

/** An https address of the host, kept for "Open on GitHub"; anything else is not offered. */
const httpsUrl = (value: unknown): string | null => {
  if (typeof value !== 'string') return null
  try {
    return new URL(value).protocol === 'https:' ? value : null
  } catch {
    return null
  }
}

function githubState(bucket: unknown, state: unknown): CheckState | null {
  switch (bucket) {
    case 'pass':
      return 'passed'
    case 'fail':
      return 'failed'
    case 'skipping':
      return 'skipped'
    case 'cancel':
      return 'cancelled'
    case 'pending':
      return state === 'QUEUED' || state === 'PENDING' || state === 'WAITING'
        ? 'waiting'
        : 'running'
    default:
      return null
  }
}

function githubChecks(parsed: unknown[], slug: string): ForgeCheck[] {
  const items = parsed.filter(isRecord)
  const counts = new Map<string, number>()
  for (const item of items) {
    const name = item['name']
    if (typeof name === 'string') counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  const checks = new Map<string, ForgeCheck>()
  for (const item of items) {
    const { name, bucket, state, workflow } = item
    const mapped = githubState(bucket, state)
    if (typeof name !== 'string' || name === '' || mapped === null) continue
    // Two workflows can have a job of the same name; the workflow tells them apart.
    const unique =
      (counts.get(name) ?? 0) > 1 && typeof workflow === 'string' && workflow !== ''
        ? `${workflow} / ${name}`
        : name
    if (checks.has(unique)) continue
    const link = httpsUrl(item['link'])
    const job = typeof item['link'] === 'string' ? ACTIONS_JOB.exec(item['link']) : null
    const own = job !== null && (job[1] as string).toLowerCase() === slug.toLowerCase()
    checks.set(unique, {
      name: unique,
      state: mapped,
      externalId: own ? (job[3] as string) : null,
      startedAt: timeOf(item['startedAt']),
      completedAt: timeOf(item['completedAt']),
      hasLog: own,
      logRef: own ? `run:${job[2]}/job:${job[3]}` : null,
      rerunRef: own ? `run:${job[2]}/job:${job[3]}` : null,
      detailsUrl: link
    })
  }
  return [...checks.values()]
}

const GITLAB_STATES: Readonly<Record<string, CheckState>> = {
  created: 'waiting',
  pending: 'waiting',
  waiting_for_resource: 'waiting',
  scheduled: 'waiting',
  manual: 'waiting',
  preparing: 'waiting',
  running: 'running',
  success: 'passed',
  failed: 'failed',
  canceled: 'cancelled',
  canceling: 'cancelled',
  skipped: 'skipped'
}

/** A job that ran has a trace; one that is still waiting, or was skipped, has none. */
const HAS_TRACE: ReadonlySet<CheckState> = new Set(['running', 'passed', 'failed', 'cancelled'])

function gitlabChecks(parsed: unknown[], projectId: number): ForgeCheck[] {
  // A retried job gets a new id; the newest of a name is the one that counts.
  const newest = new Map<string, { id: number; check: ForgeCheck }>()
  for (const item of parsed) {
    if (!isRecord(item)) continue
    const { id, name, status } = item
    const mapped = typeof status === 'string' ? GITLAB_STATES[status] : undefined
    if (typeof id !== 'number' || typeof name !== 'string' || name === '' || mapped === undefined) {
      continue
    }
    if ((newest.get(name)?.id ?? -1) > id) continue
    const ref = `project:${projectId}/job:${id}`
    const hasLog = HAS_TRACE.has(mapped)
    newest.set(name, {
      id,
      check: {
        name,
        state: mapped,
        externalId: String(id),
        startedAt: timeOf(item['started_at']),
        completedAt: timeOf(item['finished_at']),
        hasLog,
        logRef: hasLog ? ref : null,
        rerunRef: ref,
        detailsUrl: hostUrl(item['web_url'], 'gitlab')
      }
    })
  }
  return [...newest.values()].map((e) => e.check)
}

/**
 * Splits what `glab api --paginate` prints: one JSON array per page, back to back (spike F1), which is not one
 * JSON document. Returns every item of every page, or undefined when a page is not an array.
 */
export function parseConcatenatedArrays(text: string): unknown[] | undefined {
  const items: unknown[] = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '[' || ch === '{') {
      if (depth === 0) {
        if (ch !== '[') return undefined
        start = i
      }
      depth++
    } else if (ch === ']' || ch === '}') {
      depth--
      if (depth < 0) return undefined
      if (depth === 0) {
        const page = parseJson(text.slice(start, i + 1))
        if (!Array.isArray(page)) return undefined
        items.push(...(page as unknown[]))
      }
    }
  }
  return depth === 0 ? items : undefined
}

/**
 * The checks of a request's latest head commit. GitHub: `pr checks --json`, which exits 0 whatever the
 * checks say (exit 8 is accepted for safety). GitLab: the jobs of the head pipeline, read in the pipeline's
 * own project. A GitLab pipeline that failed without a job is `noJobs`, not a failed check.
 */
export async function listChecks(
  cli: ForgeCli,
  ref: RepoRef,
  request: RequestRead
): Promise<ForgeResult<ChecksRead>> {
  if (ref.host === 'github') {
    const run = await cli.run(
      'github',
      [
        'pr',
        'checks',
        String(request.number),
        '--repo',
        ref.slug,
        '--json',
        'bucket,name,state,link,startedAt,completedAt,workflow'
      ],
      { okExitCodes: [8] }
    )
    if (!run.ok) {
      // A request whose checks have not been created yet makes `gh` say so and exit 1 (not recorded in the spikes).
      const said = `${run.error.detail ?? ''} ${run.error.message}`
      return /no checks reported/i.test(said) ? forgeOk({ checks: [], noJobs: false }) : run
    }
    const parsed = parseJson(run.value.stdout)
    if (!Array.isArray(parsed)) return unexpected()
    return forgeOk({ checks: githubChecks(parsed as unknown[], ref.slug), noJobs: false })
  }
  const { pipeline } = request
  if (pipeline === null) return forgeOk({ checks: [], noJobs: false })
  const run = await cli.run('gitlab', [
    'api',
    `projects/${pipeline.projectId}/pipelines/${pipeline.id}/jobs?per_page=100`,
    '--paginate'
  ])
  if (!run.ok) return run
  const jobs = parseConcatenatedArrays(run.value.stdout)
  if (jobs === undefined) return unexpected()
  const checks = gitlabChecks(jobs, pipeline.projectId)
  return forgeOk({ checks, noJobs: jobs.length === 0 && pipeline.status === 'failed' })
}

// ---- a check's log ----

const GITHUB_LOG_REF = /^run:(\d+)\/job:(\d+)$/
const GITLAB_LOG_REF = /^project:(\d+)\/job:(\d+)$/

/**
 * A check's log, cleaned, as the last 500 lines or all of them (`full`). Nothing is stored. GitHub:
 * `api repos/<o>/<r>/actions/jobs/<job>/logs`; GitLab: `api projects/<project>/jobs/<job>/trace` in the project
 * the pipeline lives in (a fork's, for a request from a fork). A check without a `logRef` has no log here, and a
 * `logRef` that is not shaped as `forge-read` writes it is refused, so a stored value can never name another path.
 */
export async function fetchLog(
  cli: ForgeCli,
  ref: RepoRef,
  logRef: string | null,
  full: boolean
): Promise<ForgeResult<CheckLog>> {
  const match =
    logRef === null ? null : (ref.host === 'github' ? GITHUB_LOG_REF : GITLAB_LOG_REF).exec(logRef)
  if (match === null) {
    return forgeErr({ kind: 'rejected', message: 'The host gives Arc no log for this check.' })
  }
  const job = match[2] as string
  const run =
    ref.host === 'github'
      ? await cli.run('github', ['api', `repos/${ref.slug}/actions/jobs/${job}/logs`], {
          timeoutMs: LOG_TIMEOUT_MS
        })
      : await cli.run('gitlab', ['api', `projects/${match[1] as string}/jobs/${job}/trace`], {
          timeoutMs: LOG_TIMEOUT_MS
        })
  if (!run.ok) return run
  return forgeOk(prepareLog(run.value.stdout, full))
}

// ---- reviewers' comments ----

/** A comment longer than this is cut: the text is shown, stored and sent to the brain, and one comment must not be the size of a file. */
export const MAX_COMMENT_CHARS = 20_000
/** The stored text of a commented line (the notes' limit). */
const MAX_LINE_TEXT_CHARS = 500
/** Comments are read a hundred to a page, to the last page. */
const PAGE = 'per_page=100'

const clip = (text: string, max: number): string => (text.length > max ? text.slice(0, max) : text)

/** A positive whole number, or null. */
function lineNo(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null
}

/** The last line of a diff hunk without its marker: the line the comment sits on, as it was then. */
function hunkLastLine(hunk: unknown): string | null {
  if (typeof hunk !== 'string' || hunk === '') return null
  const lines = hunk.split('\n')
  const last = lines[lines.length - 1] as string
  if (last === '' || !/^[ +-]/.test(last) || last.startsWith('\\')) return null
  return clip(last.slice(1), MAX_LINE_TEXT_CHARS)
}

const sameLogin = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

function githubAuthor(item: Record<string, unknown>): string {
  const user = item['user']
  return isRecord(user) && typeof user['login'] === 'string' && user['login'] !== ''
    ? user['login']
    : 'ghost'
}

function githubTimes(
  item: Record<string, unknown>
): { createdAt: number; updatedAt: number } | null {
  const created = timeOf(item['created_at'] ?? item['submitted_at'])
  if (created === null) return null
  return { createdAt: created, updatedAt: timeOf(item['updated_at']) ?? created }
}

/** A line comment of a pull request (`pulls/N/comments`). One that was made on code that has since moved has `line: null`; its `original_line` is kept. */
function githubLineComment(item: Record<string, unknown>, viewer: string): ForgeComment | null {
  const { id, body, path } = item
  const times = githubTimes(item)
  if (typeof id !== 'number' || typeof body !== 'string' || times === null) return null
  const author = githubAuthor(item)
  const line = lineNo(item['line']) ?? lineNo(item['original_line'])
  return {
    externalId: `line:${id}`,
    author,
    isOwn: sameLogin(author, viewer),
    body: clip(body, MAX_COMMENT_CHARS),
    path: typeof path === 'string' && path !== '' ? path : null,
    line,
    side: line === null ? null : item['side'] === 'LEFT' ? 'old' : 'new',
    lineText: line === null ? null : hunkLastLine(item['diff_hunk']),
    ...times
  }
}

/** A comment on the request itself (`issues/N/comments`). */
function githubIssueComment(item: Record<string, unknown>, viewer: string): ForgeComment | null {
  const { id, body } = item
  const times = githubTimes(item)
  if (typeof id !== 'number' || typeof body !== 'string' || times === null) return null
  const author = githubAuthor(item)
  return {
    externalId: `issue:${id}`,
    author,
    isOwn: sameLogin(author, viewer),
    body: clip(body, MAX_COMMENT_CHARS),
    path: null,
    line: null,
    side: null,
    lineText: null,
    ...times
  }
}

/** The text of a review (`pulls/N/reviews`). Reviews without text and unsubmitted ones are not comments. */
function githubReviewBody(item: Record<string, unknown>, viewer: string): ForgeComment | null {
  const { id, body, state } = item
  const at = timeOf(item['submitted_at'])
  if (typeof id !== 'number' || typeof body !== 'string' || body.trim() === '') return null
  if (at === null || state === 'PENDING') return null
  const author = githubAuthor(item)
  return {
    externalId: `review:${id}`,
    author,
    isOwn: sameLogin(author, viewer),
    body: clip(body, MAX_COMMENT_CHARS),
    path: null,
    line: null,
    side: null,
    lineText: null,
    createdAt: at,
    updatedAt: at
  }
}

/** The notes of GitLab discussions, system notes ("added 1 commit") dropped wherever they sit in a thread. */
function gitlabComments(discussions: readonly unknown[], viewer: string): ForgeComment[] {
  const out: ForgeComment[] = []
  for (const discussion of discussions) {
    if (!isRecord(discussion) || !Array.isArray(discussion['notes'])) continue
    for (const note of discussion['notes'] as unknown[]) {
      if (!isRecord(note) || note['system'] === true) continue
      const { id, body } = note
      const created = timeOf(note['created_at'])
      const author = isRecord(note['author']) ? note['author']['username'] : undefined
      if (typeof id !== 'number' || typeof body !== 'string' || created === null) continue
      if (typeof author !== 'string' || author === '') continue
      const position = isRecord(note['position']) ? note['position'] : null
      const newLine = position === null ? null : lineNo(position['new_line'])
      const oldLine = position === null ? null : lineNo(position['old_line'])
      const pathValue = position?.['new_path'] ?? position?.['old_path']
      const onLine =
        typeof pathValue === 'string' && pathValue !== '' && (newLine ?? oldLine) !== null
      out.push({
        externalId: `note:${id}`,
        author,
        isOwn: sameLogin(author, viewer),
        body: clip(body, MAX_COMMENT_CHARS),
        path: typeof pathValue === 'string' && pathValue !== '' ? pathValue : null,
        line: onLine ? (newLine ?? oldLine) : null,
        side: onLine ? (newLine !== null ? 'new' : 'old') : null,
        lineText: null,
        createdAt: created,
        updatedAt: timeOf(note['updated_at']) ?? created
      })
    }
  }
  return out
}

/** Every page of a paginated `api` read as items, or an error: a part of a list is never returned as the whole. */
async function readPages(
  cli: ForgeCli,
  host: ForgeHost,
  path: string
): Promise<ForgeResult<unknown[]>> {
  const run = await cli.run(host, ['api', path, '--paginate'])
  if (!run.ok) return run
  if (run.value.truncated) return unexpected()
  const items = parseConcatenatedArrays(run.value.stdout)
  return items === undefined ? unexpected() : forgeOk(items)
}

/**
 * The comments of one request, as one list: GitHub's line comments, comments on the request and review texts;
 * GitLab's discussion notes without system notes. `viewer` is the signed-in user's login (case does not matter):
 * their comments come back with `isOwn`. Either every list is read to its last page or the result is an error,
 * because the caller deletes what the list does not name.
 */
export async function listComments(
  cli: ForgeCli,
  ref: RepoRef,
  number: number,
  viewer: string
): Promise<ForgeResult<ForgeComment[]>> {
  if (ref.host === 'gitlab') {
    const base = `projects/${encodeURIComponent(ref.slug)}/merge_requests/${number}`
    const read = await readPages(cli, 'gitlab', `${base}/discussions?${PAGE}`)
    return read.ok ? forgeOk(gitlabComments(read.value, viewer)) : read
  }
  const base = `repos/${ref.slug}`
  const [lines, issues, reviews] = await Promise.all([
    readPages(cli, 'github', `${base}/pulls/${number}/comments?${PAGE}`),
    readPages(cli, 'github', `${base}/issues/${number}/comments?${PAGE}`),
    readPages(cli, 'github', `${base}/pulls/${number}/reviews?${PAGE}`)
  ])
  if (!lines.ok) return lines
  if (!issues.ok) return issues
  if (!reviews.ok) return reviews
  const each = (
    items: unknown[],
    read: (item: Record<string, unknown>, viewer: string) => ForgeComment | null
  ): ForgeComment[] =>
    items.filter(isRecord).flatMap((item) => {
      const comment = read(item, viewer)
      return comment === null ? [] : [comment]
    })
  return forgeOk(
    [
      ...each(lines.value, githubLineComment),
      ...each(issues.value, githubIssueComment),
      ...each(reviews.value, githubReviewBody)
    ].sort((a, b) => a.createdAt - b.createdAt || a.externalId.localeCompare(b.externalId))
  )
}
