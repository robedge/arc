// @spec: 017-pull-requests-and-ci
import { describe, expect, it, vi } from 'vitest'
import { AppErrorException } from '../../../src/shared/errors'
import type { HostComment } from '../../../src/main/db/repositories/pr-comments-repo'
import { MessagesRepo } from '../../../src/main/db/repositories/messages-repo'
import { CommentService } from '../../../src/main/forge/comment-service'
import type { ReviewFileDiff } from '../../../src/shared/types/review'
import { useRequestDb } from './request-rig'

const db = useRequestDb()

const hc = (id: string, over: Partial<HostComment> = {}): HostComment => ({
  externalId: id,
  author: 'sam',
  isOwn: false,
  body: `body ${id}`,
  createdAt: Number(id.replace(/\D/g, '')) || 1,
  updatedAt: 1,
  ...over
})

/** The diff `getFile` answers per path: lines by number on each side. */
type Diffs = Record<string, ReviewFileDiff | Error>
const text = (
  lines: { kind: 'ctx' | 'add' | 'del'; oldNo?: number; newNo?: number; text: string }[]
): ReviewFileDiff => ({
  kind: 'text',
  hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, header: '@@', lines }] as never
})

function make(diffs: Diffs = {}) {
  const emitted: unknown[] = []
  const changed: string[] = []
  const getFile = vi.fn((_s: string, _p: string, path: string) => {
    const diff = diffs[path]
    if (diff === undefined) return Promise.reject(new AppErrorException('REVIEW_FILE_NOT_FOUND'))
    return diff instanceof Error ? Promise.reject(diff) : Promise.resolve(diff)
  })
  const service = new CommentService({
    pullRequestsRepo: db().prs,
    commentsRepo: db().comments,
    sessionProjectsRepo: db().sessionProjects,
    reviewService: { getFile },
    watcher: { list: () => [] },
    emitRequests: (e) => void emitted.push(e),
    onChanged: (id) => void changed.push(id),
    log: { debug: vi.fn(), warn: vi.fn() }
  })
  return { service, getFile, emitted, changed }
}

const ids = (sessionId = 's1') =>
  Object.fromEntries(
    db()
      .comments.listForPr(db().prs.listForSession(sessionId)[0]!.id)
      .map((c) => [c.externalId, c.id])
  )

describe('CommentService.prepareSend', () => {
  it("with no ids takes the comments not sent yet and not the user's own, in order", () => {
    const pr = db().addRequest('s1', 412)
    db().comments.syncForPr(pr.id, [
      hc('1', { author: 'ann' }),
      hc('2', { author: 'me', isOwn: true }),
      hc('3'),
      hc('4', { path: 'src/queue.ts', line: 42, side: 'new' })
    ])
    const sent = ids()['3']!
    const message = new MessagesRepo(db().db().db).append({
      sessionId: 's1',
      role: 'user',
      content: 'c',
      state: 'complete',
      createdAt: 1,
      updatedAt: 1
    })
    db().comments.markSent([sent], message.id)

    const { service } = make()
    const plan = service.prepareSend('s1', pr.id, undefined)
    expect(plan.ids).toEqual([ids()['1'], ids()['4']])
    expect(plan.input).toMatchObject({ repoName: 'api', host: 'github', number: 412 })
    expect(plan.input.comments).toEqual([
      { author: 'ann', body: 'body 1', path: null, line: null, side: null },
      { author: 'sam', body: 'body 4', path: 'src/queue.ts', line: 42, side: 'new' }
    ])
  })

  it('takes exactly the named comments, once each, even ones sent before', () => {
    const pr = db().addRequest('s1', 412)
    db().comments.syncForPr(pr.id, [hc('1'), hc('2')])
    const { service } = make()
    const plan = service.prepareSend('s1', pr.id, [ids()['2']!, ids()['2']!])
    expect(plan.ids).toEqual([ids()['2']])
  })

  it('refuses a request of another session, a comment of another request, an unknown id, and nothing to send', () => {
    const mine = db().addRequest('s1', 412)
    const other = db().addRequest('s2', 7)
    db().comments.syncForPr(mine.id, [hc('1')])
    db().comments.syncForPr(other.id, [hc('9')])
    const { service } = make()
    const invalid = { code: 'VALIDATION_FAILED' }
    expect(() => service.prepareSend('s2', mine.id, undefined)).toThrow(
      expect.objectContaining(invalid)
    )
    expect(() => service.prepareSend('s1', 'nope', undefined)).toThrow(
      expect.objectContaining(invalid)
    )
    const foreign = db().comments.listForPr(other.id)[0]!.id
    expect(() => service.prepareSend('s1', mine.id, [foreign])).toThrow(
      expect.objectContaining(invalid)
    )
    expect(() => service.prepareSend('s1', mine.id, ['nope'])).toThrow(
      expect.objectContaining(invalid)
    )
    expect(() => service.prepareSend('s1', mine.id, [])).toThrow(expect.objectContaining(invalid))
  })

  it("has nothing to send when every comment was sent or is the user's own", () => {
    const pr = db().addRequest('s1', 412)
    db().comments.syncForPr(pr.id, [hc('1', { isOwn: true })])
    const { service } = make()
    expect(() => service.prepareSend('s1', pr.id, undefined)).toThrow(
      expect.objectContaining({ code: 'VALIDATION_FAILED' })
    )
  })
})

describe('CommentService.markSent', () => {
  it('marks the comments sent with the message, then pushes the requests and the header', () => {
    const pr = db().addRequest('s1', 412)
    db().comments.syncForPr(pr.id, [hc('1'), hc('2')])
    const message = new MessagesRepo(db().db().db).append({
      sessionId: 's1',
      role: 'user',
      content: 'c',
      state: 'complete',
      createdAt: 1,
      updatedAt: 1
    })
    const { service, emitted, changed } = make()
    service.markSent('s1', Object.values(ids()), message.id)
    expect(
      db()
        .comments.listForPr(pr.id)
        .map((c) => [c.status, c.messageId])
    ).toEqual([
      ['sent', message.id],
      ['sent', message.id]
    ])
    expect(emitted).toHaveLength(1)
    expect(changed).toEqual(['s1'])
  })
})

describe('CommentService.reviewComments', () => {
  const file = (lines: [number, string][]) =>
    text(lines.map(([n, t]) => ({ kind: 'ctx' as const, oldNo: n, newNo: n, text: t })))

  it('shows a line comment where it is, with the reviewer, the request and no flags while the line is as it was', async () => {
    const pr = db().addRequest('s1', 412)
    db().comments.syncForPr(pr.id, [
      hc('1', { path: 'a.ts', line: 3, side: 'new', lineText: 'const a = 1' })
    ])
    const { service, getFile } = make({ 'a.ts': file([[3, 'const a = 1']]) })
    const [comment] = await service.reviewComments('s1')
    expect(getFile).toHaveBeenCalledWith('s1', 'p1', 'a.ts', true)
    expect(comment).toMatchObject({
      requestId: pr.id,
      projectId: 'p1',
      host: 'github',
      tag: 'PR #412',
      author: 'sam',
      isOwn: false,
      path: 'a.ts',
      side: 'new',
      line: 3,
      status: 'new',
      editedSinceSent: false,
      changedSince: false,
      lineGone: false
    })
  })

  it('says "changed since this comment" when the line holds other text now', async () => {
    const pr = db().addRequest('s1', 412)
    db().comments.syncForPr(pr.id, [
      hc('1', { path: 'a.ts', line: 3, side: 'new', lineText: 'const a = 1' })
    ])
    const { service } = make({ 'a.ts': file([[3, 'const a = 2']]) })
    expect(await service.reviewComments('s1')).toMatchObject([
      { changedSince: true, lineGone: false }
    ])
  })

  it('flags a comment whose line is no longer in the diff, or whose file is no longer changed or has no text', async () => {
    const pr = db().addRequest('s1', 412)
    const line = { side: 'new' as const, lineText: 'x' }
    db().comments.syncForPr(pr.id, [
      hc('1', { path: 'a.ts', line: 30, ...line }),
      hc('2', { path: 'gone.ts', line: 1, ...line }),
      hc('3', { path: 'bin.png', line: 1, ...line })
    ])
    const { service } = make({ 'a.ts': file([[3, 'x']]), 'bin.png': { kind: 'binary' } })
    const result = await service.reviewComments('s1')
    expect(result.map((c) => [c.lineGone, c.changedSince])).toEqual([
      [true, true],
      [true, true],
      [true, true]
    ])
  })

  it('reads the old side of the diff for a comment on a removed line', async () => {
    const pr = db().addRequest('s1', 412)
    db().comments.syncForPr(pr.id, [
      hc('1', { path: 'a.ts', line: 5, side: 'old', lineText: 'old line' })
    ])
    const diff = text([{ kind: 'del', oldNo: 5, text: 'old line' }])
    const { service } = make({ 'a.ts': diff })
    expect(await service.reviewComments('s1')).toMatchObject([
      { side: 'old', changedSince: false, lineGone: false }
    ])
  })

  it('leaves a comment unflagged when its file cannot be read', async () => {
    const pr = db().addRequest('s1', 412)
    db().comments.syncForPr(pr.id, [hc('1', { path: 'a.ts', line: 3, side: 'new', lineText: 'x' })])
    const { service } = make({ 'a.ts': new Error('git failed') })
    expect(await service.reviewComments('s1')).toMatchObject([
      { changedSince: false, lineGone: false }
    ])
  })

  it('records the text of a line the host gave none for the first time it is seen, and flags a later change', async () => {
    const pr = db().addRequest('s1', 412)
    db().comments.syncForPr(pr.id, [hc('1', { path: 'a.ts', line: 3, side: 'new' })])
    const first = make({ 'a.ts': file([[3, 'const a = 1']]) })
    expect(await first.service.reviewComments('s1')).toMatchObject([{ changedSince: false }])
    expect(db().comments.listForPr(pr.id)[0]!.lineText).toBe('const a = 1')
    const later = make({ 'a.ts': file([[3, 'const a = 2']]) })
    expect(await later.service.reviewComments('s1')).toMatchObject([{ changedSince: true }])
    // The recorded text is not overwritten by what the line says now.
    expect(db().comments.listForPr(pr.id)[0]!.lineText).toBe('const a = 1')
  })

  it("lists the user's own comments, but not comments on the request itself or of a merged request", async () => {
    const live = db().addRequest('s1', 412)
    const merged = db().addRequest('s1', 5, { state: 'merged' })
    db().comments.syncForPr(live.id, [
      hc('1', { path: 'a.ts', line: 3, side: 'new', lineText: 'x', isOwn: true }),
      hc('2'),
      hc('3', { path: 'a.ts' })
    ])
    db().comments.syncForPr(merged.id, [
      hc('4', { path: 'a.ts', line: 3, side: 'new', lineText: 'x' })
    ])
    const { service } = make({ 'a.ts': file([[3, 'x']]) })
    const result = await service.reviewComments('s1')
    const own = db()
      .comments.listForPr(live.id)
      .find((c) => c.externalId === '1')!
    expect(result.map((c) => [c.id, c.isOwn])).toEqual([[own.id, true]])
  })

  it('reads each file once however many comments it has', async () => {
    const pr = db().addRequest('s1', 412)
    db().comments.syncForPr(pr.id, [
      hc('1', { path: 'a.ts', line: 3, side: 'new', lineText: 'x' }),
      hc('2', { path: 'a.ts', line: 4, side: 'new', lineText: 'y' })
    ])
    const { service, getFile } = make({
      'a.ts': file([
        [3, 'x'],
        [4, 'y']
      ])
    })
    expect(await service.reviewComments('s1')).toHaveLength(2)
    expect(getFile).toHaveBeenCalledTimes(1)
  })

  it('shows "edited since sent" for a comment sent and then changed on the host', async () => {
    const pr = db().addRequest('s1', 412)
    db().comments.syncForPr(pr.id, [hc('1', { path: 'a.ts', line: 3, side: 'new', lineText: 'x' })])
    const message = new MessagesRepo(db().db().db).append({
      sessionId: 's1',
      role: 'user',
      content: 'c',
      state: 'complete',
      createdAt: 1,
      updatedAt: 1
    })
    db().comments.markSent([ids()['1']!], message.id)
    db().comments.syncForPr(pr.id, [
      hc('1', { path: 'a.ts', line: 3, side: 'new', lineText: 'x', body: 'edited' })
    ])
    const { service } = make({ 'a.ts': file([[3, 'x']]) })
    expect(await service.reviewComments('s1')).toMatchObject([
      { status: 'sent', editedSinceSent: true, body: 'edited' }
    ])
  })
})
