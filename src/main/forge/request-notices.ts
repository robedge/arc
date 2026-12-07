import { checksFinishedText, newCommentsText, newCommentText, requestTag } from '../../shared/forge'
import type { PrCheckRow } from '../db/repositories/pr-checks-repo'
import type { PrCommentRow } from '../db/repositories/pr-comments-repo'
import type { PullRequestsRepo, SessionPullRequestRow } from '../db/repositories/pull-requests-repo'
import type { Notice } from '../sessions/notification-service'
import { isFinished, isLive } from './request-summary'

/** More new comments than this in one read are one notice, not a burst. */
export const MAX_COMMENT_NOTICES = 3

export interface RequestNoticesDeps {
  pullRequestsRepo: Pick<PullRequestsRepo, 'markFinishedNotified'>
  /** `NotificationService.notify`: it shows the notice only while Arc is not in front. */
  notify: (notice: Notice) => void
}

/**
 * Decides which notifications a read of a request's checks causes (spec 017, tech spec 2.1), from stored
 * state and not from memory: "all checks finished" goes out once per request and head commit, recorded in
 * `finished_notified_sha`, so a restart or a reopened session never says it twice. It is recorded even while
 * Arc is in front (the notification service then shows nothing), so it does not come late.
 */
export class RequestNotices {
  constructor(private readonly deps: RequestNoticesDeps) {}

  /** `pr` and `checks` as just stored; `sessionId` is the session the request belongs to. */
  checksRead(sessionId: string, pr: SessionPullRequestRow, checks: readonly PrCheckRow[]): void {
    if (!isLive(pr) || pr.headSha === null || pr.headSha === pr.finishedNotifiedSha) return
    if (checks.length === 0 || !checks.every((c) => isFinished(c.state))) return
    const failed = checks.filter((c) => c.state === 'failed').length
    const tag = requestTag(pr.host, pr.repoRef, pr.number)
    this.deps.pullRequestsRepo.markFinishedNotified(pr.id, pr.headSha)
    this.deps.notify({
      title: tag,
      body: `${tag}: ${checksFinishedText(failed)}`,
      key: `${pr.id}:checks:${pr.headSha}`,
      target: { kind: 'prs', sessionId }
    })
  }

  /**
   * `inserted`: the other people's comments a sync just added, which are exactly the comments Arc had not seen.
   * The insert is the stored memory, so a comment is announced once: a restart reads the same rows and inserts
   * nothing, while a comment left while Arc was closed is inserted by the first read after launch and announced
   * then. A read that inserts more than `MAX_COMMENT_NOTICES` says so in one notice. Own comments never reach
   * here (the sync inserts them as seen and leaves them out of `inserted`).
   */
  commentsRead(
    sessionId: string,
    pr: SessionPullRequestRow,
    inserted: readonly PrCommentRow[]
  ): void {
    const foreign = inserted.filter((c) => !c.isOwn)
    const first = foreign[0]
    if (first === undefined) return
    const tag = requestTag(pr.host, pr.repoRef, pr.number)
    const target = { kind: 'prs', sessionId } as const
    if (foreign.length > MAX_COMMENT_NOTICES) {
      this.deps.notify({
        title: tag,
        body: `${tag}: ${newCommentsText(foreign.length)}`,
        key: `${pr.id}:comments:${first.externalId}`,
        target
      })
      return
    }
    for (const comment of foreign) {
      this.deps.notify({
        title: tag,
        body: `${tag}: ${newCommentText(comment.author)}`,
        key: `${pr.id}:comment:${comment.externalId}`,
        target
      })
    }
  }
}
