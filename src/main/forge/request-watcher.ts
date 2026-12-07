import { closedRequestText, mergedRequestText, repoShortName } from '../../shared/forge'
import type { RequestView, SessionRequests } from '../../shared/types/forge'
import type { PrChecksRepo, PrCheckInput, PrCheckRow } from '../db/repositories/pr-checks-repo'
import type { PrCommentsRepo } from '../db/repositories/pr-comments-repo'
import type { PullRequestsRepo, SessionPullRequestRow } from '../db/repositories/pull-requests-repo'
import type { SessionProjectsRepo } from '../db/repositories/session-projects-repo'
import type { ForgeCli, ForgeOutput, ForgeRunOptions } from './forge-cli'
import { listChecks, listComments, readRequest } from './forge-read'
import type { ForgeCheck, ForgeHost, ForgeResult, RequestRead } from './forge-types'
import type { RequestNotices } from './request-notices'
import { isLive, requestViews } from './request-summary'

/** The session on screen is read this often; every other session with an open request, five times as rarely. */
export const OPEN_SESSION_INTERVAL_MS = 60_000
export const BACKGROUND_INTERVAL_MS = 5 * 60_000
/** A focus, or naming a session, within this long of its last read does not read again. */
export const FOCUS_GAP_MS = 15_000
/** CLI calls that run at the same time, over all sessions. */
export const MAX_CONCURRENT_CALLS = 2
/** After a rate limit the wait doubles, up to this. */
export const MAX_BACKOFF_MS = 30 * 60_000
/** The wait never grows past this many times the interval (a minute times 64 is past the 30 minute cap). */
const MAX_BACKOFF_FACTOR = 64
/** A check missing from the list this soon after a rerun is being rerun, not gone (spike F3). */
export const RERUN_WINDOW_MS = 2 * 60_000

type Interval = 'open' | 'background'

export interface RequestWatcherDeps {
  cli: ForgeCli
  pullRequestsRepo: Pick<
    PullRequestsRepo,
    'listForSession' | 'listOpenSessionIds' | 'get' | 'upsert'
  >
  checksRepo: Pick<PrChecksRepo, 'listForPr' | 'replaceForHead' | 'upsertMany' | 'deleteByNames'>
  commentsRepo: Pick<PrCommentsRepo, 'listForPr' | 'syncForPr'>
  sessionProjectsRepo: Pick<SessionProjectsRepo, 'listBySession'>
  notices: Pick<RequestNotices, 'checksRead' | 'commentsRead'>
  /** The signed-in user's login on the host (cached by the caller); null when it cannot be told. */
  viewerLogin: (host: ForgeHost) => Promise<string | null>
  /** Pushes `session:requests`. */
  emitRequests: (event: SessionRequests) => void
  /** The header chip and the session list read the stored requests: push them again. */
  onChanged: (sessionId: string) => void
  /** Writes a session event (`pr-merged`, `pr-closed`). */
  logEvent: (sessionId: string, kind: string, text: string, data?: unknown) => void
  env?: NodeJS.ProcessEnv
  /** Where `__e2e` goes under HARNESS_E2E=1. */
  target?: { __e2e?: Partial<RequestWatcherE2eHook> }
  now?: () => number
  openIntervalMs?: number
  backgroundIntervalMs?: number
  focusGapMs?: number
  log: {
    debug: (message: string, ...rest: unknown[]) => void
    warn: (message: string, ...rest: unknown[]) => void
  }
}

/** E2E hook, installed only when HARNESS_E2E=1: reads a session's requests now instead of waiting a minute. */
export interface RequestWatcherE2eHook {
  refreshRequests(sessionId: string): Promise<void>
}

const toInput = (c: ForgeCheck): PrCheckInput => ({
  name: c.name,
  externalId: c.externalId,
  state: c.state,
  startedAt: c.startedAt,
  completedAt: c.completedAt,
  hasLog: c.hasLog,
  logRef: c.logRef,
  rerunRef: c.rerunRef,
  detailsUrl: c.detailsUrl
})

const asRunning = (row: PrCheckRow): ForgeCheck => ({
  name: row.name,
  state: 'running',
  externalId: row.externalId,
  startedAt: row.startedAt,
  completedAt: null,
  hasLog: row.hasLog,
  logRef: row.logRef,
  rerunRef: row.rerunRef,
  detailsUrl: row.detailsUrl
})

/**
 * What a read of the same head commit leaves of the checks: what the host listed, and, within two minutes of a
 * rerun, the known checks it did not list as running (the host drops a rerun check until its replacement
 * exists). Otherwise a check the host no longer lists is dropped.
 */
export function mergeChecks(
  known: readonly PrCheckRow[],
  listed: readonly ForgeCheck[],
  rerunAt: number | undefined,
  now: number
): { keep: ForgeCheck[]; drop: string[] } {
  const seen = new Set(listed.map((c) => c.name))
  const missing = known.filter((c) => !seen.has(c.name))
  if (rerunAt !== undefined && now - rerunAt < RERUN_WINDOW_MS) {
    return { keep: [...listed, ...missing.map(asRunning)], drop: [] }
  }
  return { keep: [...listed], drop: missing.map((c) => c.name) }
}

/** Everything but the read time, so a read that found nothing new pushes nothing. */
const signature = (views: readonly RequestView[]): string =>
  JSON.stringify(views.map((v) => ({ ...v, refreshedAt: null })))

/**
 * Keeps the stored requests and checks of every session current (spec 017, tech spec 2.1), the way the Codex
 * limit reader keeps the plan meter: unref'd timers, a minimum gap after a focus, one read shared by callers
 * that overlap, `dispose`. The session on screen is read every minute and every other session that has an open
 * or draft request every five; at most two CLI calls run at a time; a rate limit doubles the waits up to
 * 30 minutes and one good answer ends it. A merged or closed request is read once more and then left alone.
 * Each read that changed anything pushes `session:requests` and the header and list updates, and asks
 * `RequestNotices` whether the checks just finished.
 */
export class RequestWatcher {
  private readonly cli: ForgeCli
  private readonly timers = new Map<Interval, NodeJS.Timeout>()
  private readonly inflight = new Map<string, Promise<void>>()
  private readonly lastRead = new Map<string, number>()
  /** GitLab requests whose pipeline failed without a job; kept in memory, rebuilt by the first read. */
  private readonly noJobs = new Set<string>()
  private readonly rerunAt = new Map<string, number>()
  private watched: string | null = null
  /** 1, doubled on every rate limit. */
  private factor = 1
  private active = 0
  private readonly waiting: (() => void)[] = []
  private disposed = false

  constructor(private readonly deps: RequestWatcherDeps) {
    this.cli = {
      enabled: (host) => deps.cli.enabled(host),
      run: (host, args, options) => this.gated(host, args, options)
    }
    if (deps.env?.['HARNESS_E2E'] === '1') {
      const target = deps.target ?? (globalThis as { __e2e?: Partial<RequestWatcherE2eHook> })
      const hook: RequestWatcherE2eHook = {
        refreshRequests: (sessionId) => this.refresh(sessionId)
      }
      target.__e2e = Object.assign(target.__e2e ?? {}, hook)
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  /** Starts the timers and reads every session that has an open request once. */
  start(): void {
    if (this.disposed || this.timers.size > 0) return
    this.schedule('open')
    this.schedule('background')
    void this.refreshAll()
  }

  /** The session the renderer shows (`forge:watch`), or none. A newly named session is read now. */
  watch(sessionId: string | null): void {
    this.watched = sessionId
    if (sessionId !== null) this.refreshIfStale(sessionId)
  }

  /** The window regained focus: every session with an open request is read, unless it was read just now. */
  onFocus(): void {
    for (const sessionId of this.deps.pullRequestsRepo.listOpenSessionIds()) {
      this.refreshIfStale(sessionId)
    }
  }

  /** Reads the session's open and draft requests now (`forge:refresh`). Callers that overlap share one read. Never rejects. */
  refresh(sessionId: string): Promise<void> {
    if (this.disposed) return Promise.resolve()
    const running = this.inflight.get(sessionId)
    if (running) return running
    const task = this.refreshSession(sessionId)
      .catch((error: unknown) =>
        this.deps.log.warn(
          `forge: could not refresh requests (${error instanceof Error ? error.name : 'unknown'})`
        )
      )
      .finally(() => this.inflight.delete(sessionId))
    this.inflight.set(sessionId, task)
    return task
  }

  /** A request was just opened or changed on the host by Arc: read now. */
  refreshNow(sessionId: string): void {
    void this.refresh(sessionId)
  }

  /** The checks of the request were just started again; until `RERUN_WINDOW_MS` has passed a check the host does not list counts as running. */
  noteRerun(requestId: string): void {
    this.rerunAt.set(requestId, this.now())
  }

  /** `forge:list`: every request of the session with its stored checks. */
  list(sessionId: string): RequestView[] {
    return requestViews(
      {
        pullRequests: this.deps.pullRequestsRepo,
        checks: this.deps.checksRepo,
        comments: this.deps.commentsRepo
      },
      sessionId,
      this.noJobs
    )
  }

  dispose(): void {
    this.disposed = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  // ---- timing ----

  private schedule(kind: Interval): void {
    if (this.disposed) return
    const base =
      kind === 'open'
        ? (this.deps.openIntervalMs ?? OPEN_SESSION_INTERVAL_MS)
        : (this.deps.backgroundIntervalMs ?? BACKGROUND_INTERVAL_MS)
    const timer = setTimeout(
      () => void this.tick(kind).finally(() => this.schedule(kind)),
      Math.min(base * this.factor, Math.max(base, MAX_BACKOFF_MS))
    )
    timer.unref()
    this.timers.set(kind, timer)
  }

  private async tick(kind: Interval): Promise<void> {
    if (kind === 'open') {
      if (this.watched !== null) await this.refresh(this.watched)
      return
    }
    const others = this.deps.pullRequestsRepo
      .listOpenSessionIds()
      .filter((sessionId) => sessionId !== this.watched)
    await Promise.all(others.map((sessionId) => this.refresh(sessionId)))
  }

  private refreshAll(): Promise<unknown> {
    return Promise.all(
      this.deps.pullRequestsRepo.listOpenSessionIds().map((sessionId) => this.refresh(sessionId))
    )
  }

  /** A focus or a newly named session reads unless the session was read just now or the host is limiting us. */
  private refreshIfStale(sessionId: string): void {
    if (this.factor > 1) return
    const last = this.lastRead.get(sessionId)
    if (last !== undefined && this.now() - last < (this.deps.focusGapMs ?? FOCUS_GAP_MS)) return
    void this.refresh(sessionId)
  }

  // ---- calls ----

  /** One call at a time per slot, two slots; a rate limit slows the timers down, a good answer restores them. */
  private async gated(
    host: ForgeHost,
    args: readonly string[],
    options?: ForgeRunOptions
  ): Promise<ForgeResult<ForgeOutput>> {
    if (this.active >= MAX_CONCURRENT_CALLS) {
      // The slot is handed over by `release`, so `active` stays counted.
      await new Promise<void>((resolve) => this.waiting.push(resolve))
    } else {
      this.active++
    }
    try {
      const result = await this.deps.cli.run(host, args, options)
      if (result.ok) this.factor = 1
      else if (result.error.kind === 'rate-limited') {
        this.factor = Math.min(this.factor * 2, MAX_BACKOFF_FACTOR)
        this.deps.log.debug(`forge: backing off (x${this.factor})`)
      }
      return result
    } finally {
      const next = this.waiting.shift()
      if (next) next()
      else this.active--
    }
  }

  // ---- reading ----

  private async refreshSession(sessionId: string): Promise<void> {
    const before = signature(this.list(sessionId))
    const live = this.deps.pullRequestsRepo.listForSession(sessionId).filter(isLive)
    await Promise.all(live.map((pr) => this.refreshRequest(sessionId, pr)))
    this.lastRead.set(sessionId, this.now())
    const views = this.list(sessionId)
    if (signature(views) === before) return
    this.deps.emitRequests({ sessionId, requests: views })
    this.deps.onChanged(sessionId)
  }

  private async refreshRequest(sessionId: string, pr: SessionPullRequestRow): Promise<void> {
    const ref = { host: pr.host, slug: pr.repoRef }
    if (!this.cli.enabled(pr.host)) return
    const read = await readRequest(this.cli, ref, pr.number)
    if (!read.ok) return
    const next = read.value
    const now = this.now()
    const { pullRequestsRepo, checksRepo } = this.deps
    pullRequestsRepo.upsert(
      {
        ...pr,
        title: next.title,
        state: next.state,
        targetBranch: next.targetBranch,
        headSha: next.headSha ?? pr.headSha,
        refreshedAt: now
      },
      now
    )
    if (next.state === 'merged' || next.state === 'closed') {
      // The final read: the request leaves the open list, so nothing reads it again.
      this.noJobs.delete(pr.id)
      this.rerunAt.delete(pr.id)
      this.logEnded(sessionId, pr, next.state)
      return
    }
    await this.readChecks(pr, next)
    const fresh = pullRequestsRepo.get(pr.id)
    if (fresh) this.deps.notices.checksRead(sessionId, fresh, checksRepo.listForPr(pr.id))
    await this.readComments(sessionId, fresh ?? pr)
  }

  /**
   * Brings the stored comments in line with the host's. A read that fails, or a login that cannot be told (an
   * own comment would be stored as new and stay new), leaves the stored comments as they were: a sync deletes
   * every comment the list does not name, so it only runs on a complete list.
   */
  private async readComments(sessionId: string, pr: SessionPullRequestRow): Promise<void> {
    const viewer = await this.deps.viewerLogin(pr.host)
    if (viewer === null) {
      this.deps.log.debug(`forge: ${pr.host} comments not read (no-viewer)`)
      return
    }
    const listed = await listComments(
      this.cli,
      { host: pr.host, slug: pr.repoRef },
      pr.number,
      viewer
    )
    if (!listed.ok) {
      this.deps.log.debug(`forge: ${pr.host} comments not read (${listed.error.kind})`)
      return
    }
    const synced = this.deps.commentsRepo.syncForPr(pr.id, listed.value)
    this.deps.log.debug(
      `forge: ${pr.host} request (#${pr.number}) comments: ${synced.inserted} new, ${synced.updated} changed, ${synced.removed} gone`
    )
    this.deps.notices.commentsRead(sessionId, pr, synced.newForeign)
  }

  private async readChecks(pr: SessionPullRequestRow, next: RequestRead): Promise<void> {
    const listed = await listChecks(this.cli, { host: pr.host, slug: pr.repoRef }, next)
    if (!listed.ok) return
    const { checksRepo } = this.deps
    if (listed.value.noJobs) this.noJobs.add(pr.id)
    else this.noJobs.delete(pr.id)
    if (next.headSha !== null && next.headSha !== pr.headSha) {
      // A new commit: the old commit's checks are gone.
      this.rerunAt.delete(pr.id)
      checksRepo.replaceForHead(pr.id, next.headSha, listed.value.checks.map(toInput))
      return
    }
    const { keep, drop } = mergeChecks(
      checksRepo.listForPr(pr.id),
      listed.value.checks,
      this.rerunAt.get(pr.id),
      this.now()
    )
    checksRepo.upsertMany(pr.id, keep.map(toInput))
    checksRepo.deleteByNames(pr.id, drop)
  }

  private logEnded(sessionId: string, pr: SessionPullRequestRow, state: 'merged' | 'closed'): void {
    const project = this.deps.sessionProjectsRepo
      .listBySession(sessionId)
      .find((r) => r.id === pr.sessionProjectId)
    const name = project?.projectName ?? repoShortName(pr.repoRef)
    const text =
      state === 'merged'
        ? mergedRequestText(pr.host, pr.number, name)
        : closedRequestText(pr.host, pr.number, name)
    this.deps.log.debug(`forge: ${pr.host} request (#${pr.number}) is ${state}`)
    try {
      this.deps.logEvent(sessionId, state === 'merged' ? 'pr-merged' : 'pr-closed', text, {
        repo: name,
        host: pr.host,
        number: pr.number
      })
    } catch (error: unknown) {
      this.deps.log.warn(
        `forge: could not log an ended request (${error instanceof Error ? error.name : 'unknown'})`
      )
    }
  }
}
