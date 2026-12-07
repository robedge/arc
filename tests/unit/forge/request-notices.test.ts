// @spec: 017-pull-requests-and-ci
import { describe, expect, it, vi } from 'vitest'
import type { Notice } from '../../../src/main/sessions/notification-service'
import { RequestNotices } from '../../../src/main/forge/request-notices'
import { check, useRequestDb } from './request-rig'
import type { PrCheckInput } from '../../../src/main/db/repositories/pr-checks-repo'

const db = useRequestDb()

/** The notices of a "service run": a fresh `RequestNotices` over the same stored state, as after a restart. */
function run(): { notices: RequestNotices; sent: Notice[] } {
  const sent: Notice[] = []
  const notices = new RequestNotices({
    pullRequestsRepo: db().prs,
    notify: (notice) => void sent.push(notice)
  })
  return { notices, sent }
}

/** What the watcher does after storing a read: hand the stored request and checks over. */
function read(
  notices: RequestNotices,
  requestId: string,
  checks: PrCheckInput[],
  headSha?: string
): void {
  const { prs, checks: repo } = db()
  if (headSha !== undefined) repo.replaceForHead(requestId, headSha, checks)
  else repo.upsertMany(requestId, checks)
  notices.checksRead('s1', prs.get(requestId)!, repo.listForPr(requestId))
}

const failed = (name: string): PrCheckInput => check(name, { state: 'failed' })

describe('request notices', () => {
  it('says how many checks failed, once all have finished', () => {
    const { notices, sent } = run()
    const pr = db().addRequest('s1', 412)
    read(notices, pr.id, [failed('build'), failed('lint'), check('test')])
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      title: 'api PR #412',
      body: 'api PR #412: 2 checks failed',
      target: { kind: 'prs', sessionId: 's1' }
    })
  })

  it('says "1 check failed" for one', () => {
    const { notices, sent } = run()
    const pr = db().addRequest('s1', 412)
    read(notices, pr.id, [failed('build'), check('test')])
    expect(sent[0]!.body).toBe('api PR #412: 1 check failed')
  })

  it('says "all checks passed" when none failed (skipped and cancelled are finished too)', () => {
    const { notices, sent } = run()
    const pr = db().addRequest('s1', 412)
    read(notices, pr.id, [
      check('build'),
      check('docs', { state: 'skipped' }),
      check('old', { state: 'cancelled' })
    ])
    expect(sent[0]!.body).toBe('api PR #412: all checks passed')
  })

  it('names a GitLab request MR !N and the project, not the group', () => {
    const { notices, sent } = run()
    const pr = db().addRequest('s1', 412, { host: 'gitlab', repoRef: 'group/sub/api' })
    read(notices, pr.id, [failed('build')])
    expect(sent[0]).toMatchObject({ title: 'api MR !412', body: 'api MR !412: 1 check failed' })
  })

  it('says nothing while a check is still running or waiting, or when there are no checks', () => {
    const { notices, sent } = run()
    const pr = db().addRequest('s1', 412)
    read(notices, pr.id, [check('a'), check('b', { state: 'running' })])
    read(notices, pr.id, [check('b', { state: 'waiting' })])
    db().checks.replaceForHead(pr.id, 'sha1', [])
    notices.checksRead('s1', db().prs.get(pr.id)!, [])
    expect(sent).toHaveLength(0)
  })

  it('says it once per head commit, and again for a new commit', () => {
    const { notices, sent } = run()
    const pr = db().addRequest('s1', 412)
    read(notices, pr.id, [failed('build')])
    read(notices, pr.id, [failed('build')])
    expect(sent).toHaveLength(1)
    expect(sent[0]!.key).toBe(`${pr.id}:checks:sha1`)
    read(notices, pr.id, [check('build')], 'sha2')
    expect(sent).toHaveLength(2)
    expect(sent[1]).toMatchObject({
      key: `${pr.id}:checks:sha2`,
      body: 'api PR #412: all checks passed'
    })
  })

  it('records the notice, so a restart does not say it again', () => {
    const first = run()
    const pr = db().addRequest('s1', 412)
    read(first.notices, pr.id, [failed('build')])
    expect(first.sent).toHaveLength(1)
    expect(db().prs.get(pr.id)!.finishedNotifiedSha).toBe('sha1')
    const afterRestart = run()
    read(afterRestart.notices, pr.id, [failed('build')])
    expect(afterRestart.sent).toHaveLength(0)
  })

  it('records it even when the notification service shows nothing', () => {
    const notify = vi.fn()
    const notices = new RequestNotices({ pullRequestsRepo: db().prs, notify })
    const pr = db().addRequest('s1', 412)
    read(notices, pr.id, [check('build')])
    expect(notify).toHaveBeenCalledTimes(1)
    expect(db().prs.get(pr.id)!.finishedNotifiedSha).toBe('sha1')
  })

  it('says nothing for a merged or closed request, or one without a head commit', () => {
    const { notices, sent } = run()
    const merged = db().addRequest('s1', 1, { state: 'merged' })
    const noHead = db().addRequest('s1', 2, { headSha: null })
    read(notices, merged.id, [check('build')])
    read(notices, noHead.id, [check('build')])
    expect(sent).toHaveLength(0)
  })
})

describe('request notices for comments', () => {
  const comment = (externalId: string, author: string, isOwn = false) =>
    ({ externalId, author, isOwn }) as never

  it('names the repository, the request and the reviewer, with one key per comment', () => {
    const { notices, sent } = run()
    const pr = db().addRequest('s1', 412)
    notices.commentsRead('s1', pr, [comment('issue:1', 'Sam'), comment('line:2', 'Ann')])
    expect(sent).toEqual([
      {
        title: 'api PR #412',
        body: 'api PR #412: new comment from Sam',
        key: `${pr.id}:comment:issue:1`,
        target: { kind: 'prs', sessionId: 's1' }
      },
      {
        title: 'api PR #412',
        body: 'api PR #412: new comment from Ann',
        key: `${pr.id}:comment:line:2`,
        target: { kind: 'prs', sessionId: 's1' }
      }
    ])
  })

  it("says nothing for the user's own comments or for no comments", () => {
    const { notices, sent } = run()
    const pr = db().addRequest('s1', 412)
    notices.commentsRead('s1', pr, [])
    notices.commentsRead('s1', pr, [comment('issue:1', 'me', true)])
    expect(sent).toEqual([])
  })

  it('writes a GitLab request as MR !n', () => {
    const { notices, sent } = run()
    const pr = db().addRequest('s1', 7, { host: 'gitlab', repoRef: 'g/api' })
    notices.commentsRead('s1', pr, [comment('note:1', 'Sam')])
    expect(sent[0]!.body).toBe('api MR !7: new comment from Sam')
  })

  it('folds a burst into one notice keyed by its first comment', () => {
    const { notices, sent } = run()
    const pr = db().addRequest('s1', 412)
    notices.commentsRead(
      's1',
      pr,
      ['1', '2', '3', '4'].map((n) => comment(`issue:${n}`, `u${n}`))
    )
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      body: 'api PR #412: 4 new comments',
      key: `${pr.id}:comments:issue:1`
    })
  })
})
