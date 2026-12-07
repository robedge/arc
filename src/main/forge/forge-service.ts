import {
  FORGE_LABELS,
  foundRequestText,
  missingCliMessage,
  openedRequestText,
  signedOutMessage
} from '../../shared/forge'
import type { ForgeHostId } from '../../shared/forge'
import type { ForgeAuth, ForgeHostStatus, ForgeProjectStatus } from '../../shared/types/forge'
import { AppErrorException } from '../../shared/errors'
import type { ReviewRequest, ReviewRequestSummary } from '../../shared/types/review'
import type { PullRequestsRepo } from '../db/repositories/pull-requests-repo'
import type {
  SessionProjectRow,
  SessionProjectsRepo
} from '../db/repositories/session-projects-repo'
import { GitError } from '../git/git'
import type { GitRunner } from '../git/git'
import { checkAuth, createViewerLogins, detectRepo } from './forge-detect'
import type { ForgeCli } from './forge-cli'
import { findRequest } from './forge-read'
import type { AuthStatus, CreatedRequest, ForgeRequest, RepoRef } from './forge-types'

/** How long a read is reused, so `review:get` does not run a CLI on every render. */
export const STATUS_TTL_MS = 30_000

export interface ForgeServiceLog {
  debug: (message: string, ...rest: unknown[]) => void
  warn: (message: string, ...rest: unknown[]) => void
}

/** A repository of a session with a session branch, as the review reads it. */
export type ForgeRow = Pick<
  SessionProjectRow,
  'id' | 'sessionId' | 'projectName' | 'projectPath' | 'pushedRemote' | 'pushedAt' | 'pushedSha'
> & { projectId: string; branchName: string }

export interface FoundNotice {
  sessionId: string
  projectId: string
  /** `pr-found` */
  kind: 'pr-found'
  text: string
  data: { repo: string; host: ForgeHostId; number: number }
}

/** A request the user opened from the review. */
export interface OpenedNotice {
  sessionId: string
  projectId: string
  kind: 'pr-opened'
  text: string
  data: { repo: string; host: ForgeHostId; number: number }
}

/** Where a request is opened: the session's repository, its branch and the repository it is on. */
export interface PublishTarget {
  row: ForgeRow
  /** The branch the session started from (`session_projects.base_branch`). */
  baseBranch: string | null
  ref: RepoRef
}

export interface ForgeServiceDeps {
  cli: ForgeCli
  /** Reads `remote.<name>.url`; the read-only runner is enough. */
  git: GitRunner
  /** Only the read-only `chooseRemote` of the push runner: which remote a push of the branch would use. */
  pushGit: { chooseRemote: (repo: string, branch: string) => Promise<string | null> }
  sessionProjectsRepo: Pick<SessionProjectsRepo, 'listBySession'>
  pullRequestsRepo: Pick<
    PullRequestsRepo,
    'upsert' | 'currentForProject' | 'get' | 'listForSession'
  >
  /** A request that was already there is now known: the session's event log says so. */
  onFound: (notice: FoundNotice) => void
  /** The user opened a request: the session's event log says so. */
  onOpened: (notice: OpenedNotice) => void
  /** Called right after a request was opened so its checks are read at once (a no-op until the watcher exists). */
  refreshNow?: (sessionId: string) => void
  now?: () => number
  log: ForgeServiceLog
}

interface Cached<T> {
  at: number
  value: Promise<T>
}

/**
 * Reads the review's request status (spec 017, tech spec 2.1): which host a repository is on, whether the
 * user is signed in, and whether the session branch already has a request. Local facts come first, so an
 * unsupported repository never starts a CLI. Results are reused for 30 seconds; failures that may pass
 * (offline, timeouts) are not kept. Never throws: a failing read must not take a repository out of the review.
 */
export class ForgeService {
  private readonly auth = new Map<ForgeHostId, Cached<AuthStatus>>()
  private readonly lookups = new Map<string, Cached<ReviewRequest>>()
  private readonly viewers

  constructor(private readonly deps: ForgeServiceDeps) {
    this.viewers = createViewerLogins(deps.cli)
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  /** The signed-in user's login on the host (cached for the app run); null when unknown. */
  viewerLogin(host: ForgeHostId): Promise<string | null> {
    return this.viewers.get(host)
  }

  /** The repository the session branch's remote points at: the remote Push used, else the one Push would use. */
  private async repoOf(row: ForgeRow): Promise<RepoRef | null> {
    const remote =
      row.pushedRemote ?? (await this.deps.pushGit.chooseRemote(row.projectPath, row.branchName))
    return remote === null ? null : detectRepo(this.deps.git, row.projectPath, remote)
  }

  private authOf(host: ForgeHostId): Promise<AuthStatus> {
    const hit = this.auth.get(host)
    if (hit && this.now() - hit.at < STATUS_TTL_MS) return hit.value
    const value = checkAuth(this.deps.cli, host).catch((): AuthStatus => 'network')
    const entry = { at: this.now(), value }
    this.auth.set(host, entry)
    void value.then((status) => {
      if (status === 'network' && this.auth.get(host) === entry) this.auth.delete(host)
    })
    return value
  }

  /**
   * What the review offers for the repository's session branch. `pushed`: Arc recorded a push. Looks the
   * request up on the host only for a pushed branch.
   */
  async requestFor(row: ForgeRow, pushed: boolean): Promise<ReviewRequest> {
    const key = lookupKey(row)
    const hit = this.lookups.get(key)
    if (hit && this.now() - hit.at < STATUS_TTL_MS) return hit.value
    const computed = this.compute(row, pushed)
    const entry: Cached<ReviewRequest> = { at: this.now(), value: computed.then((r) => r.request) }
    this.lookups.set(key, entry)
    // Only a settled, trustworthy answer stays cached.
    void computed.then((r) => {
      if (!r.cacheable && this.lookups.get(key) === entry) this.lookups.delete(key)
    })
    return entry.value
  }

  private async compute(
    row: ForgeRow,
    pushed: boolean
  ): Promise<{ request: ReviewRequest; cacheable: boolean }> {
    try {
      const ref = await this.repoOf(row)
      if (ref === null || !this.deps.cli.enabled(ref.host)) {
        return { request: { status: 'unsupported' }, cacheable: true }
      }
      const { host } = ref
      const auth = await this.authOf(host)
      if (auth === 'signed-out' || auth === 'missing-cli') {
        return { request: signedOut(host, auth), cacheable: true }
      }
      const fallback = (): ReviewRequest => this.stored(row, host) ?? idle(host, pushed)
      if (auth === 'network') return { request: fallback(), cacheable: false }
      if (!pushed) return { request: { status: 'not-pushed', host }, cacheable: true }
      const found = await findRequest(this.deps.cli, ref, row.branchName)
      if (!found.ok) {
        this.deps.log.debug(`forge: ${host} lookup failed (${found.error.kind})`)
        return { request: fallback(), cacheable: false }
      }
      const live = found.value !== null && isLive(found.value) ? found.value : null
      if (live === null) return { request: { status: 'ready', host }, cacheable: true }
      return { request: this.record(row, ref, live), cacheable: true }
    } catch (error: unknown) {
      this.deps.log.warn(
        `forge: could not read the request status (${error instanceof Error ? error.name : 'unknown'})`
      )
      return { request: { status: 'unsupported' }, cacheable: false }
    }
  }

  /** The stored open or draft request of the repository, when the host cannot be asked. */
  private stored(row: ForgeRow, host: ForgeHostId): ReviewRequest | undefined {
    const current = this.deps.pullRequestsRepo.currentForProject(row.id)
    if (current === undefined || (current.state !== 'open' && current.state !== 'draft')) {
      return undefined
    }
    return {
      status: 'open',
      host,
      request: {
        id: current.id,
        number: current.number,
        title: current.title,
        url: current.url,
        state: current.state
      }
    }
  }

  /** Stores a request found on the host; the first time, the session's event log says so. */
  private record(
    row: ForgeRow,
    ref: RepoRef,
    found: ForgeRequest & { state: 'open' | 'draft' }
  ): ReviewRequest {
    const { pullRequestsRepo } = this.deps
    const isNew = !pullRequestsRepo
      .listForSession(row.sessionId)
      .some((r) => r.sessionProjectId === row.id && r.number === found.number)
    const stored = pullRequestsRepo.upsert(
      {
        sessionProjectId: row.id,
        host: ref.host,
        repoRef: ref.slug,
        number: found.number,
        url: found.url,
        title: found.title,
        state: found.state,
        targetBranch: found.targetBranch,
        headSha: found.headSha,
        openedBy: 'found',
        refreshedAt: this.now()
      },
      this.now()
    )
    if (isNew) {
      this.deps.log.debug(`forge: found a ${ref.host} request (#${found.number})`)
      try {
        this.deps.onFound({
          sessionId: row.sessionId,
          projectId: row.projectId,
          kind: 'pr-found',
          text: foundRequestText(ref.host, found.number, row.projectName),
          data: { repo: row.projectName, host: ref.host, number: found.number }
        })
      } catch (error: unknown) {
        this.deps.log.warn(
          `forge: could not log a found request (${error instanceof Error ? error.name : 'unknown'})`
        )
      }
    }
    return {
      status: 'open',
      host: ref.host,
      request: {
        id: stored.id,
        number: stored.number,
        title: stored.title,
        url: stored.url,
        state: found.state
      }
    }
  }

  /** `forge:status`: per repository of the session, whether requests can be opened. */
  async status(sessionId: string): Promise<ForgeProjectStatus[]> {
    const rows = this.deps.sessionProjectsRepo
      .listBySession(sessionId)
      .filter(
        (r): r is typeof r & { projectId: string; branchName: string } =>
          !r.readOnly && r.projectId !== null && r.branchName !== null
      )
    return Promise.all(
      rows.map(async (row): Promise<ForgeProjectStatus> => {
        const unsupported: ForgeProjectStatus = {
          projectId: row.projectId,
          host: null,
          slug: null,
          auth: 'unsupported',
          signInCommand: null
        }
        try {
          const ref = await this.repoOf(row)
          if (ref === null || !this.deps.cli.enabled(ref.host)) return unsupported
          return {
            projectId: row.projectId,
            host: ref.host,
            slug: ref.slug,
            auth: authLabel(await this.authOf(ref.host)),
            signInCommand: FORGE_LABELS[ref.host].signInCommand
          }
        } catch (error: unknown) {
          this.deps.log.warn(
            `forge: could not read the status of a repository (${error instanceof Error ? error.name : 'unknown'})`
          )
          return unsupported
        }
      })
    )
  }

  /** `forge:recheck-auth` ("Check again"): forgets what is known about the host and asks again. */
  async recheckAuth(host: ForgeHostId): Promise<ForgeHostStatus> {
    this.auth.delete(host)
    this.lookups.clear()
    const auth = authLabel(await this.authOf(host))
    return { host, auth, signInCommand: FORGE_LABELS[host].signInCommand }
  }

  /** The session's repository with a session branch, as Open and the Into list read it. */
  private sessionRow(
    sessionId: string,
    projectId: string
  ): { row: ForgeRow; baseBranch: string | null } {
    const found = this.deps.sessionProjectsRepo
      .listBySession(sessionId)
      .find((r) => r.projectId === projectId && !r.readOnly && r.branchName !== null)
    if (!found || found.projectId === null || found.branchName === null) {
      throw new AppErrorException('SESSION_NOT_FOUND')
    }
    return {
      row: { ...found, projectId: found.projectId, branchName: found.branchName },
      baseBranch: found.baseBranch
    }
  }

  /**
   * Where a request for the repository would be opened. Errors `SESSION_NOT_FOUND`, and `FORGE_REJECTED` for a
   * repository that is not on github.com or gitlab.com (or when no CLI may run).
   */
  async publishTarget(sessionId: string, projectId: string): Promise<PublishTarget> {
    const { row, baseBranch } = this.sessionRow(sessionId, projectId)
    const ref = await this.repoOf(row)
    if (ref === null || !this.deps.cli.enabled(ref.host)) {
      throw new AppErrorException('FORGE_REJECTED', {
        reason: 'This repository is not on GitHub or GitLab.'
      })
    }
    return { row, baseBranch, ref }
  }

  /**
   * `forge:branches`: the branches the remote has, for the Into list, without the remote's name. The branch
   * the session started from comes first; the session's own branch is left out. Read from the remote-tracking
   * branches git already has (Arc never fetches), so it is as fresh as the user's last fetch.
   */
  async branches(sessionId: string, projectId: string): Promise<string[]> {
    const { row, baseBranch } = this.sessionRow(sessionId, projectId)
    const remote =
      row.pushedRemote ?? (await this.deps.pushGit.chooseRemote(row.projectPath, row.branchName))
    if (remote === null || !REMOTE_NAME.test(remote)) return []
    let out: string
    try {
      out = await this.deps.git(row.projectPath, ['branch', '-r', '--format=%(refname)'])
    } catch (error: unknown) {
      if (error instanceof GitError) return []
      throw error
    }
    const prefix = `refs/remotes/${remote}/`
    const names = new Set<string>()
    for (const line of out.split('\n')) {
      const ref = line.trim()
      if (!ref.startsWith(prefix)) continue
      const name = ref.slice(prefix.length)
      if (name !== '' && name !== 'HEAD' && name !== row.branchName) names.add(name)
    }
    const sorted = [...names].sort()
    return baseBranch !== null && names.has(baseBranch)
      ? [baseBranch, ...sorted.filter((n) => n !== baseBranch)]
      : sorted
  }

  /**
   * A request Arc just opened: stores it, tells the session's event log, and replaces what the review had
   * cached for the repository so it shows the request at once instead of "Open pull request" again.
   */
  recordCreated(
    target: PublishTarget,
    created: CreatedRequest,
    opened: { title: string; draft: boolean; base: string }
  ): ReviewRequestSummary {
    const { row, ref } = target
    const state = opened.draft ? 'draft' : 'open'
    // glab puts "Draft: " in front of the title itself; the host's title is what a later read will give.
    const title =
      ref.host === 'gitlab' && opened.draft && !/^draft:/i.test(opened.title)
        ? `Draft: ${opened.title}`
        : opened.title
    const stored = this.deps.pullRequestsRepo.upsert(
      {
        sessionProjectId: row.id,
        host: ref.host,
        repoRef: ref.slug,
        number: created.number,
        url: created.url,
        title,
        state,
        targetBranch: opened.base,
        headSha: null,
        openedBy: 'arc',
        refreshedAt: this.now()
      },
      this.now()
    )
    const request: ReviewRequestSummary = {
      id: stored.id,
      number: stored.number,
      title: stored.title,
      url: stored.url,
      state
    }
    for (const key of [...this.lookups.keys()]) {
      if (key.startsWith(`${row.id}\0`)) this.lookups.delete(key)
    }
    this.lookups.set(lookupKey(row), {
      at: this.now(),
      value: Promise.resolve<ReviewRequest>({ status: 'open', host: ref.host, request })
    })
    this.deps.log.debug(`forge: opened a ${ref.host} request (#${created.number})`)
    try {
      this.deps.onOpened({
        sessionId: row.sessionId,
        projectId: row.projectId,
        kind: 'pr-opened',
        text: openedRequestText(ref.host, created.number, row.projectName),
        data: { repo: row.projectName, host: ref.host, number: created.number }
      })
      this.deps.refreshNow?.(row.sessionId)
    } catch (error: unknown) {
      this.deps.log.warn(
        `forge: could not log an opened request (${error instanceof Error ? error.name : 'unknown'})`
      )
    }
    return request
  }

  /** The stored address of a request, for `forge:open-external`; undefined for an unknown id. */
  requestUrl(requestId: string): string | undefined {
    return this.deps.pullRequestsRepo.get(requestId)?.url
  }
}

const REMOTE_NAME = /^[\w][\w.-]*$/

/** What the review's request lookup of a repository is cached under: it changes when the push does. */
function lookupKey(row: ForgeRow): string {
  return `${row.id}\0${row.pushedSha ?? ''}\0${row.pushedAt ?? ''}\0${row.pushedRemote ?? ''}`
}

function isLive(request: ForgeRequest): request is ForgeRequest & { state: 'open' | 'draft' } {
  return request.state === 'open' || request.state === 'draft'
}

/** `network` cannot be told from signed in, so the user is not sent to sign in. */
function authLabel(status: AuthStatus): Exclude<ForgeAuth, 'unsupported'> {
  return status === 'network' ? 'ok' : status
}

function signedOut(host: ForgeHostId, status: 'signed-out' | 'missing-cli'): ReviewRequest {
  return status === 'missing-cli'
    ? {
        status: 'signed-out',
        host,
        reason: 'missing-cli',
        message: missingCliMessage(host),
        command: FORGE_LABELS[host].installCommand
      }
    : {
        status: 'signed-out',
        host,
        reason: 'signed-out',
        message: signedOutMessage(host),
        command: FORGE_LABELS[host].signInCommand
      }
}

function idle(host: ForgeHostId, pushed: boolean): ReviewRequest {
  return { status: pushed ? 'ready' : 'not-pushed', host }
}
