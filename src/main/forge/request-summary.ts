import type { CheckState, RequestCommentView, RequestView } from '../../shared/types/forge'
import type { SessionPrs } from '../../shared/types/session'
import type { PrChecksRepo, PrCheckRow } from '../db/repositories/pr-checks-repo'
import type { PrCommentsRepo, PrCommentWithEdit } from '../db/repositories/pr-comments-repo'
import type { PullRequestsRepo, SessionPullRequestRow } from '../db/repositories/pull-requests-repo'

/**
 * What a session's stored requests and checks add up to (spec 017, tech spec 2.3): the header chip, the red
 * dot of the session list and the `forge:list` snapshot. Everything is derived from the tables on each call,
 * so a closed and reopened session shows what the last read left.
 */

export interface RequestStore {
  pullRequests: Pick<PullRequestsRepo, 'listForSession'>
  checks: Pick<PrChecksRepo, 'listForPr'>
  comments: Pick<PrCommentsRepo, 'listForPr'>
}

/** What the session service reads: one session's requests, and every group's open ones. */
export interface GroupRequestStore extends RequestStore {
  pullRequests: Pick<PullRequestsRepo, 'listForSession' | 'listOpenWithGroup'>
}

export const isLive = (pr: Pick<SessionPullRequestRow, 'state'>): boolean =>
  pr.state === 'open' || pr.state === 'draft'

/** A check that will not change on its own. */
export const isFinished = (state: CheckState): boolean =>
  state === 'passed' || state === 'failed' || state === 'cancelled' || state === 'skipped'

/** Any failed: failed; else any waiting or running: running; else any: passed; none: none. */
export function combinedState(states: readonly CheckState[]): SessionPrs['state'] {
  if (states.length === 0) return 'none'
  if (states.includes('failed')) return 'failed'
  if (states.some((s) => s === 'waiting' || s === 'running')) return 'running'
  return 'passed'
}

/** The header chip and the sidebar dot of a session; merged and closed requests do not count. */
export function summarizeRequests(
  store: RequestStore,
  sessionId: string
): { prs: SessionPrs; failedChecks: boolean } {
  const live = store.pullRequests.listForSession(sessionId).filter(isLive)
  const states = live.flatMap((pr) => store.checks.listForPr(pr.id).map((c) => c.state))
  const state = combinedState(states)
  const comments = live.flatMap((pr) => store.comments.listForPr(pr.id))
  return {
    prs: {
      count: live.length,
      state,
      newComments: comments.filter((c) => c.status === 'new').length,
      comments: comments.length
    },
    failedChecks: state === 'failed'
  }
}

/** The groups with a session whose open or draft request has a failed check (the group's red dot). */
export function failedChecksGroupIds(store: GroupRequestStore): string[] {
  const groups = new Set<string>()
  for (const pr of store.pullRequests.listOpenWithGroup()) {
    if (groups.has(pr.groupId)) continue
    if (store.checks.listForPr(pr.id).some((c) => c.state === 'failed')) groups.add(pr.groupId)
  }
  return [...groups].sort()
}

function checkView(row: PrCheckRow): RequestView['checks'][number] {
  return {
    id: row.id,
    name: row.name,
    state: row.state,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    hasLog: row.hasLog,
    detailsUrl: row.detailsUrl
  }
}

function commentView(row: PrCommentWithEdit): RequestCommentView {
  return {
    id: row.id,
    author: row.author,
    isOwn: row.isOwn,
    body: row.body,
    path: row.path,
    line: row.line,
    side: row.side,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    status: row.status,
    editedSinceSent: row.editedSinceSent
  }
}

/** Every request of the session with its checks, oldest first (`forge:list`, `session:requests`). */
export function requestViews(
  store: RequestStore,
  sessionId: string,
  noJobs: ReadonlySet<string>
): RequestView[] {
  return store.pullRequests.listForSession(sessionId).map((pr) => {
    const comments = store.comments.listForPr(pr.id).map(commentView)
    return {
      id: pr.id,
      host: pr.host,
      repo: pr.repoRef,
      number: pr.number,
      title: pr.title,
      url: pr.url,
      state: pr.state,
      targetBranch: pr.targetBranch,
      checks: store.checks.listForPr(pr.id).map(checkView),
      noJobs: noJobs.has(pr.id),
      comments,
      newComments: comments.filter((c) => c.status === 'new').length,
      refreshedAt: pr.refreshedAt
    }
  })
}
