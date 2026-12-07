import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../../../src/main/db/client'
import type { OpenedDatabase } from '../../../src/main/db/client'
import { GroupsRepo } from '../../../src/main/db/repositories/groups-repo'
import { MessagesRepo } from '../../../src/main/db/repositories/messages-repo'
import { PrChecksRepo } from '../../../src/main/db/repositories/pr-checks-repo'
import type { PrCheckInput } from '../../../src/main/db/repositories/pr-checks-repo'
import { PrCommentsRepo } from '../../../src/main/db/repositories/pr-comments-repo'
import type { HostComment } from '../../../src/main/db/repositories/pr-comments-repo'
import { PullRequestsRepo } from '../../../src/main/db/repositories/pull-requests-repo'
import type { UpsertPullRequest } from '../../../src/main/db/repositories/pull-requests-repo'
import { SessionProjectsRepo } from '../../../src/main/db/repositories/session-projects-repo'
import { SessionsRepo } from '../../../src/main/db/repositories/sessions-repo'
import { projects } from '../../../src/main/db/schema'
import { useTempDir } from '../helpers/temp-dir'
import { realMigrations } from './helpers'

const dir = useTempDir()
let opened: OpenedDatabase
let prs: PullRequestsRepo
let checks: PrChecksRepo
let comments: PrCommentsRepo
let sp: number
let spOther: number

function pr(number: number, over: Partial<UpsertPullRequest> = {}): UpsertPullRequest {
  return {
    sessionProjectId: sp,
    host: 'github',
    repoRef: 'o/r',
    number,
    url: `https://github.com/o/r/pull/${number}`,
    title: `PR ${number}`,
    state: 'open',
    targetBranch: 'main',
    openedBy: 'arc',
    ...over
  }
}

function check(name: string, over: Partial<PrCheckInput> = {}): PrCheckInput {
  return {
    name,
    externalId: null,
    state: 'passed',
    startedAt: null,
    completedAt: null,
    hasLog: false,
    logRef: null,
    rerunRef: null,
    detailsUrl: null,
    ...over
  }
}

function hc(externalId: string, over: Partial<HostComment> = {}): HostComment {
  return {
    externalId,
    author: 'sam',
    isOwn: false,
    body: 'fix this',
    createdAt: 1,
    updatedAt: 1,
    ...over
  }
}

beforeEach(() => {
  opened = openDatabase({ dbPath: join(dir(), 'arc.db'), migrationsFolder: realMigrations })
  new GroupsRepo(opened.db).insert({
    id: 'g1',
    name: 'g',
    nameKey: 'g',
    createdAt: 1,
    updatedAt: 1
  })
  const sessions = new SessionsRepo(opened.db)
  for (const id of ['s1', 's2']) {
    sessions.create({
      id,
      groupId: 'g1',
      name: id,
      mode: 'plan_first',
      workerLimit: 3,
      status: 'active',
      createdAt: 1,
      lastActiveAt: 1
    })
  }
  opened.db
    .insert(projects)
    .values({ id: 'p1', path: '/repo/p1', displayName: 'p1', createdAt: 1 })
    .run()
  const spRepo = new SessionProjectsRepo(opened.db)
  const snap = (sessionId: string) => ({
    sessionId,
    projectId: 'p1',
    readOnly: false,
    projectPath: '/repo/p1',
    projectName: 'p1'
  })
  sp = spRepo.insertMany([snap('s1')])[0]!.id
  spOther = spRepo.insertMany([snap('s2')])[0]!.id
  prs = new PullRequestsRepo(opened.db)
  checks = new PrChecksRepo(opened.db)
  comments = new PrCommentsRepo(opened.db)
})
afterEach(() => opened.sqlite.close())

describe('PullRequestsRepo', () => {
  it('upserts by (project, number) keeping id, createdAt, openedBy and notified sha', () => {
    const a = prs.upsert(pr(1, { headSha: 'aaa' }), 100)
    prs.markFinishedNotified(a.id, 'aaa')
    const b = prs.upsert(
      pr(1, { title: 'new', state: 'draft', openedBy: 'found', headSha: 'bbb' }),
      200
    )
    expect(b).toMatchObject({
      id: a.id,
      createdAt: 100,
      openedBy: 'arc',
      finishedNotifiedSha: 'aaa',
      title: 'new',
      state: 'draft',
      headSha: 'bbb'
    })
    expect(prs.listForSession('s1')).toHaveLength(1)
  })

  it('currentForProject prefers an open or draft request, else the newest', () => {
    prs.upsert(pr(1, { state: 'merged' }), 100)
    const closed = prs.upsert(pr(2, { state: 'closed' }), 300)
    expect(prs.currentForProject(sp)?.id).toBe(closed.id)
    const open = prs.upsert(pr(3, { state: 'open' }), 200)
    expect(prs.currentForProject(sp)?.id).toBe(open.id)
    const draft = prs.upsert(pr(4, { state: 'draft' }), 250)
    expect(prs.currentForProject(sp)?.id).toBe(draft.id)
    expect(prs.currentForProject(spOther)).toBeUndefined()
  })

  it('lists by session and lists only open and draft requests', () => {
    prs.upsert(pr(1, { state: 'merged' }), 1)
    prs.upsert(pr(2, { state: 'open' }), 2)
    prs.upsert(pr(3, { state: 'draft', sessionProjectId: spOther }), 3)
    expect(prs.listForSession('s1').map((r) => r.number)).toEqual([1, 2])
    expect(prs.listOpen().map((r) => r.number)).toEqual([2, 3])
  })

  it('lists the sessions that have an open or draft request once each', () => {
    prs.upsert(pr(1, { state: 'merged' }), 1)
    expect(prs.listOpenSessionIds()).toEqual([])
    prs.upsert(pr(2, { state: 'open' }), 2)
    prs.upsert(pr(3, { state: 'draft' }), 3)
    prs.upsert(pr(4, { state: 'open', sessionProjectId: spOther }), 4)
    expect(prs.listOpenSessionIds()).toEqual(['s1', 's2'])
  })

  it('lists open and draft requests with their group', () => {
    prs.upsert(pr(1, { state: 'merged' }), 1)
    const open = prs.upsert(pr(2, { state: 'open' }), 2)
    expect(prs.listOpenWithGroup()).toEqual([{ id: open.id, groupId: 'g1' }])
  })

  it('sets state and head sha', () => {
    const a = prs.upsert(pr(1))
    expect(prs.setState(a.id, 'merged', 500)).toBe(true)
    expect(prs.setHeadSha(a.id, 'zzz')).toBe(true)
    expect(prs.get(a.id)).toMatchObject({ state: 'merged', refreshedAt: 500, headSha: 'zzz' })
    expect(prs.setState('nope', 'closed')).toBe(false)
  })
})

describe('PrChecksRepo', () => {
  it('replaceForHead swaps every check and sets the head sha', () => {
    const a = prs.upsert(pr(1, { headSha: 'old' }))
    checks.replaceForHead(a.id, 'old', [check('build'), check('lint', { state: 'failed' })])
    checks.replaceForHead(a.id, 'new', [check('test', { state: 'running' })])
    expect(checks.listForPr(a.id).map((c) => c.name)).toEqual(['test'])
    expect(prs.get(a.id)?.headSha).toBe('new')
  })

  it('replaceForHead rolls back on a duplicate name', () => {
    const a = prs.upsert(pr(1))
    checks.replaceForHead(a.id, 'one', [check('build')])
    expect(() => checks.replaceForHead(a.id, 'two', [check('x'), check('x')])).toThrow()
    expect(checks.listForPr(a.id).map((c) => c.name)).toEqual(['build'])
    expect(prs.get(a.id)?.headSha).toBe('one')
  })

  it('upsertMany overwrites a rerun check under the same name and lists failures', () => {
    const a = prs.upsert(pr(1))
    checks.upsertMany(a.id, [check('build', { externalId: '1', state: 'failed' }), check('lint')])
    expect(checks.failedForPr(a.id).map((c) => c.name)).toEqual(['build'])
    checks.upsertMany(a.id, [check('build', { externalId: '2', state: 'running' })])
    const rows = checks.listForPr(a.id)
    expect(rows).toHaveLength(2)
    expect(rows.find((c) => c.name === 'build')).toMatchObject({
      externalId: '2',
      state: 'running'
    })
    expect(checks.failedForPr(a.id)).toEqual([])
  })
})

describe('PrChecksRepo.deleteByNames', () => {
  it('removes only the named checks of that request', () => {
    const a = prs.upsert(pr(1))
    const b = prs.upsert(pr(2))
    checks.upsertMany(a.id, [check('build'), check('lint'), check('test')])
    checks.upsertMany(b.id, [check('build')])
    checks.deleteByNames(a.id, ['build', 'nope'])
    checks.deleteByNames(a.id, [])
    expect(checks.listForPr(a.id).map((c) => c.name)).toEqual(['lint', 'test'])
    expect(checks.listForPr(b.id).map((c) => c.name)).toEqual(['build'])
  })
})

describe('PrCommentsRepo.syncForPr', () => {
  it("returns the rows it inserted for other people, not the user's own and not updated ones", () => {
    const a = prs.upsert(pr(1))
    const first = comments.syncForPr(a.id, [hc('1'), hc('2', { isOwn: true })])
    expect(first.newForeign.map((c) => c.externalId)).toEqual(['1'])
    expect(first.newForeign[0]).toMatchObject({ status: 'new', isOwn: false })
    const second = comments.syncForPr(a.id, [hc('1', { body: 'edited' }), hc('2', { isOwn: true })])
    expect(second.newForeign).toEqual([])
  })

  it('keeps the text of the commented line once known, and fills it in when it was not', () => {
    const a = prs.upsert(pr(1))
    comments.syncForPr(a.id, [hc('1', { path: 'a.ts', line: 4, side: 'new', lineText: 'was' })])
    comments.syncForPr(a.id, [hc('1', { path: 'a.ts', line: 4, side: 'new', lineText: 'now' })])
    expect(comments.listForPr(a.id)[0]!.lineText).toBe('was')
    comments.syncForPr(a.id, [hc('2', { path: 'a.ts', line: 5, side: 'new' })])
    comments.syncForPr(a.id, [hc('2', { path: 'a.ts', line: 5, side: 'new', lineText: 'late' })])
    const row = comments.listForPr(a.id).find((c) => c.externalId === '2')!
    expect(row.lineText).toBe('late')
    comments.setLineText(row.id, 'ignored')
    expect(comments.get(row.id)!.lineText).toBe('late')
  })

  it('inserts foreign comments as new and own comments as seen', () => {
    const a = prs.upsert(pr(1))
    const r = comments.syncForPr(a.id, [
      hc('1'),
      hc('2', { isOwn: true, author: 'me', createdAt: 2 })
    ])
    expect(r).toMatchObject({ inserted: 2, updated: 0, removed: 0 })
    const rows = comments.listForPr(a.id)
    expect(rows.map((c) => [c.externalId, c.status, c.isOwn])).toEqual([
      ['1', 'new', false],
      ['2', 'seen', true]
    ])
    expect(comments.countNew(a.id)).toBe(1)
    expect(comments.unsentForPr(a.id).map((c) => c.externalId)).toEqual(['1'])
  })

  it('updates changed comments, deletes missing ones, and ignores unchanged ones', () => {
    const a = prs.upsert(pr(1))
    comments.syncForPr(a.id, [hc('1'), hc('2', { createdAt: 2 }), hc('3', { createdAt: 3 })])
    const r = comments.syncForPr(a.id, [hc('1'), hc('2', { body: 'changed', createdAt: 2 })])
    expect(r).toMatchObject({ inserted: 0, updated: 1, removed: 1 })
    expect(comments.listForPr(a.id).map((c) => [c.externalId, c.body])).toEqual([
      ['1', 'fix this'],
      ['2', 'changed']
    ])
  })

  it('derives "edited since sent" and keeps sent status through an edit', () => {
    const a = prs.upsert(pr(1))
    comments.syncForPr(a.id, [hc('1', { path: 'a.ts', line: 4, side: 'new' })])
    const [row] = comments.listForPr(a.id)
    const msg = new MessagesRepo(opened.db).append({
      sessionId: 's1',
      role: 'user',
      content: 'c',
      state: 'complete',
      createdAt: 1,
      updatedAt: 1
    })
    expect(comments.markSent([row!.id], msg.id)).toBe(1)
    expect(comments.get(row!.id)).toMatchObject({ status: 'sent', editedSinceSent: false })
    expect(
      comments.syncForPr(a.id, [hc('1', { path: 'a.ts', line: 4, side: 'new' })]).updated
    ).toBe(0)
    comments.syncForPr(a.id, [hc('1', { body: 'edited', path: 'a.ts', line: 4, side: 'new' })])
    expect(comments.get(row!.id)).toMatchObject({
      status: 'sent',
      body: 'edited',
      messageId: msg.id,
      editedSinceSent: true
    })
    expect(comments.listForPath(a.id, 'a.ts')).toHaveLength(1)
    expect(comments.listForPath(a.id, 'b.ts')).toEqual([])
    expect(comments.unsentForPr(a.id)).toEqual([])
  })

  it('markSeen moves new to seen only', () => {
    const a = prs.upsert(pr(1))
    comments.syncForPr(a.id, [hc('1')])
    const [row] = comments.listForPr(a.id)
    expect(comments.markSeen([row!.id])).toBe(1)
    expect(comments.countNew(a.id)).toBe(0)
    expect(comments.markSeen([row!.id])).toBe(0)
  })
})
