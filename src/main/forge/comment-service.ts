import { FORGE_LABELS } from '../../shared/forge'
import { AppErrorException } from '../../shared/errors'
import type { SessionRequests } from '../../shared/types/forge'
import type { ReviewPrComment } from '../../shared/types/review'
import type { PrCommentsRepo, PrCommentWithEdit } from '../db/repositories/pr-comments-repo'
import type { PullRequestsRepo } from '../db/repositories/pull-requests-repo'
import type { SessionProjectsRepo } from '../db/repositories/session-projects-repo'
import { fileAnchors, truncate } from '../review/notes-service'
import type { AnchorLines } from '../review/notes-service'
import type { ReviewService } from '../review/review-service'
import type { RequestCommentsInput } from './brain-messages'
import type { RequestWatcher } from './request-watcher'
import { isLive } from './request-summary'

/**
 * What reviewers' comments need from the stored requests (spec 017, tech spec 2.3): the comments Send to brain
 * puts in a message, marking them sent once that message is stored, and the line comments the change review
 * shows under their lines. Reads only what the watcher stored; no host call is made here.
 */

export interface CommentServiceDeps {
  pullRequestsRepo: Pick<PullRequestsRepo, 'get' | 'listForSession'>
  commentsRepo: Pick<
    PrCommentsRepo,
    'get' | 'listForPr' | 'unsentForPr' | 'markSent' | 'setLineText'
  >
  sessionProjectsRepo: Pick<SessionProjectsRepo, 'get'>
  reviewService: Pick<ReviewService, 'getFile'>
  watcher: Pick<RequestWatcher, 'list'>
  /** Pushes `session:requests`. */
  emitRequests: (event: SessionRequests) => void
  /** The header chip reads the stored comments: push it again. */
  onChanged: (sessionId: string) => void
  log: {
    debug: (message: string, ...rest: unknown[]) => void
    warn: (message: string, ...rest: unknown[]) => void
  }
}

/** The comments of one message: what `requestCommentsMessage` formats, and the rows to mark sent. */
export interface CommentsToSend {
  input: RequestCommentsInput
  ids: string[]
}

export class CommentService {
  constructor(private readonly deps: CommentServiceDeps) {}

  /**
   * The comments `forge:send-comments` sends: the ones named, or, with none named, every comment of the request
   * not sent yet and not the user's own. Errors `VALIDATION_FAILED` for a request that is unknown or belongs to
   * another session, a comment that is not the request's, or nothing to send.
   */
  prepareSend(
    sessionId: string,
    requestId: string,
    commentIds: readonly string[] | undefined
  ): CommentsToSend {
    const { pullRequestsRepo, commentsRepo, sessionProjectsRepo } = this.deps
    const pr = pullRequestsRepo.get(requestId)
    const project = pr && sessionProjectsRepo.get(pr.sessionProjectId)
    if (!pr || !project || project.sessionId !== sessionId) {
      throw new AppErrorException('VALIDATION_FAILED')
    }
    let rows: PrCommentWithEdit[]
    if (commentIds === undefined) {
      rows = commentsRepo.unsentForPr(pr.id)
    } else {
      rows = []
      for (const id of new Set(commentIds)) {
        const row = commentsRepo.get(id)
        if (!row || row.pullRequestId !== pr.id) throw new AppErrorException('VALIDATION_FAILED')
        rows.push(row)
      }
    }
    if (rows.length === 0) throw new AppErrorException('VALIDATION_FAILED')
    return {
      input: {
        repoName: project.projectName,
        host: pr.host,
        number: pr.number,
        comments: rows.map((r) => ({
          author: r.author,
          body: r.body,
          path: r.path,
          line: r.line,
          side: r.side
        }))
      },
      ids: rows.map((r) => r.id)
    }
  }

  /** The message that carried the comments is stored: mark them sent and push the new state. */
  markSent(sessionId: string, ids: readonly string[], messageId: number): void {
    this.deps.commentsRepo.markSent(ids, messageId)
    this.deps.emitRequests({ sessionId, requests: this.deps.watcher.list(sessionId) })
    this.deps.onChanged(sessionId)
  }

  /**
   * The line comments of the session's open and draft requests, with where each stands against the review's
   * current diff: the notes' rule (the diff has the same text at that line on that side). A comment whose line
   * is not in the diff any more is `lineGone`, which also counts as changed. Hosts that do not give the line's
   * text (GitLab) have it recorded the first time the line is seen in the diff. A file whose diff cannot be read
   * leaves its comments unflagged.
   */
  async reviewComments(sessionId: string): Promise<ReviewPrComment[]> {
    const { pullRequestsRepo, commentsRepo, sessionProjectsRepo } = this.deps
    interface Item {
      comment: PrCommentWithEdit & { path: string; line: number; side: 'old' | 'new' }
      requestId: string
      host: ReviewPrComment['host']
      number: number
      projectId: string
    }
    const items: Item[] = []
    for (const pr of pullRequestsRepo.listForSession(sessionId).filter(isLive)) {
      const project = sessionProjectsRepo.get(pr.sessionProjectId)
      if (!project || project.projectId === null) continue
      for (const comment of commentsRepo.listForPr(pr.id)) {
        const { path, line, side } = comment
        if (path === null || line === null || side === null) continue
        items.push({
          comment: { ...comment, path, line, side },
          requestId: pr.id,
          host: pr.host,
          number: pr.number,
          projectId: project.projectId
        })
      }
    }
    const groups = new Map<string, Item[]>()
    for (const item of items) {
      const key = `${item.projectId}\0${item.comment.path}`
      groups.set(key, [...(groups.get(key) ?? []), item])
    }
    const anchors = new Map<string, AnchorLines | null | 'missing' | 'unknown'>()
    await Promise.all(
      [...groups.entries()].map(async ([key, group]) => {
        const first = group[0] as Item
        try {
          anchors.set(
            key,
            await fileAnchors(
              this.deps.reviewService,
              sessionId,
              first.projectId,
              first.comment.path
            )
          )
        } catch (error: unknown) {
          this.deps.log.warn(
            `forge: could not check the comments on a file (${error instanceof Error ? error.name : 'unknown'})`
          )
          anchors.set(key, 'unknown')
        }
      })
    )
    return items.map((item): ReviewPrComment => {
      const { comment } = item
      // `null` is an answer (a file with no text diff); only a file that could not be read is unknown.
      const key = `${item.projectId}\0${comment.path}`
      const found = anchors.has(key)
        ? (anchors.get(key) as AnchorLines | null | 'missing' | 'unknown')
        : 'unknown'
      const current =
        found === 'unknown' || found === 'missing' || found === null
          ? undefined
          : found[comment.side].get(comment.line)
      const known = found !== 'unknown'
      const lineGone = known && current === undefined
      let lineText = comment.lineText
      if (lineText === null && current !== undefined) {
        lineText = truncate(current)
        this.deps.commentsRepo.setLineText(comment.id, lineText)
      }
      const changed =
        lineGone || (current !== undefined && lineText !== null && truncate(current) !== lineText)
      return {
        id: comment.id,
        requestId: item.requestId,
        projectId: item.projectId,
        host: item.host,
        tag: `${FORGE_LABELS[item.host].tag}${item.number}`,
        author: comment.author,
        isOwn: comment.isOwn,
        body: comment.body,
        path: comment.path,
        side: comment.side,
        line: comment.line,
        createdAt: comment.createdAt,
        status: comment.status,
        editedSinceSent: comment.editedSinceSent,
        changedSince: changed,
        lineGone
      }
    })
  }
}
