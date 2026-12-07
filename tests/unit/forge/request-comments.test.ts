// @spec: 017-pull-requests-and-ci
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessagesRepo } from '../../../src/main/db/repositories/messages-repo'
import { RequestNotices } from '../../../src/main/forge/request-notices'
import { RequestWatcher } from '../../../src/main/forge/request-watcher'
import type { SessionRequests } from '../../../src/shared/types/forge'
import type { Notice } from '../../../src/main/sessions/notification-service'
import { scriptedExec, testCli } from './forge-rig'
import type { Answer } from './forge-rig'
import { useRequestDb } from './request-rig'

const db = useRequestDb()

beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }))
afterEach(() => vi.useRealTimers())

interface Item {
  id: number
  user: string
  body: string
  at?: string
  path?: string
  line?: number
}

/** A pretend GitHub whose comment lists are whatever the test sets. */
class World {
  lines: Item[] = []
  issues: Item[] = []
  reviews: Item[] = []
  /** Makes the next list read fail. */
  failComments = false
  state: 'OPEN' | 'MERGED' = 'OPEN'
  viewer: string | null = 'me'
  viewerReads = 0
  readonly exec = scriptedExec((args): Answer => {
    if (args[0] === 'pr' && args[1] === 'view') {
      return {
        stdout: JSON.stringify({
          number: 412,
          title: 'Request',
          url: 'https://github.com/o/api/pull/412',
          state: this.state,
          isDraft: false,
          baseRefName: 'main',
          headRefOid: 'sha1'
        })
      }
    }
    if (args[0] === 'pr' && args[1] === 'checks') return { stdout: '[]' }
    if (args[0] === 'api') {
      if (this.failComments) return { exitCode: 1, stderr: 'HTTP 502' }
      const path = String(args[1])
      const items = path.includes('/issues/')
        ? this.issues
        : path.includes('/reviews')
          ? this.reviews
          : this.lines
      const at = (i: Item): string => i.at ?? '2026-12-01T10:00:00Z'
      if (path.includes('/reviews')) {
        return {
          stdout: JSON.stringify(
            items.map((i) => ({
              id: i.id,
              user: { login: i.user },
              body: i.body,
              state: 'COMMENTED',
              submitted_at: at(i)
            }))
          )
        }
      }
      return {
        stdout: JSON.stringify(
          items.map((i) => ({
            id: i.id,
            user: { login: i.user },
            body: i.body,
            path: i.path,
            line: i.line,
            side: 'RIGHT',
            diff_hunk: i.line === undefined ? undefined : `@@ -1 +1 @@\n+text of ${i.line}`,
            created_at: at(i),
            updated_at: at(i)
          }))
        )
      }
    }
    return undefined
  })
}

/** One service run: a fresh watcher and notices over the same stored state, as after a restart. */
function run(world: World) {
  const notices: Notice[] = []
  const emitted: SessionRequests[] = []
  const changed: string[] = []
  const watcher = new RequestWatcher({
    cli: testCli(world.exec.exec).cli,
    pullRequestsRepo: db().prs,
    checksRepo: db().checks,
    commentsRepo: db().comments,
    viewerLogin: () => {
      world.viewerReads++
      return Promise.resolve(world.viewer)
    },
    sessionProjectsRepo: db().sessionProjects,
    notices: new RequestNotices({
      pullRequestsRepo: db().prs,
      notify: (n) => void notices.push(n)
    }),
    emitRequests: (e) => void emitted.push(e),
    onChanged: (id) => void changed.push(id),
    logEvent: () => undefined,
    log: { debug: vi.fn(), warn: vi.fn() }
  })
  return { watcher, notices, emitted, changed }
}

const stored = (id: string) =>
  db()
    .comments.listForPr(id)
    .map((c) => [c.externalId, c.author, c.isOwn, c.status])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])))

/** A message of session `s1` for a comment to be marked sent with. */
const message = (): number =>
  new MessagesRepo(db().db().db).append({
    sessionId: 's1',
    role: 'user',
    content: 'c',
    state: 'complete',
    createdAt: 1,
    updatedAt: 1
  }).id

describe('comments in the request watcher', () => {
  it("stores new comments, the reviewer's as new and the user's own as seen, and lists them in the view", async () => {
    const world = new World()
    const pr = db().addRequest('s1', 412)
    world.lines = [{ id: 1, user: 'sam', body: 'rename this', path: 'a.ts', line: 3 }]
    world.issues = [
      { id: 2, user: 'ME', body: 'my own note on the request' },
      { id: 3, user: 'ann', body: 'looks good' }
    ]
    world.reviews = [{ id: 4, user: 'sam', body: 'overall fine' }]
    const { watcher, emitted, changed } = run(world)
    await watcher.refresh('s1')

    expect(stored(pr.id)).toEqual([
      ['issue:2', 'ME', true, 'seen'],
      ['issue:3', 'ann', false, 'new'],
      ['line:1', 'sam', false, 'new'],
      ['review:4', 'sam', false, 'new']
    ])
    const [view] = watcher.list('s1')
    expect(view!.comments).toHaveLength(4)
    // The user's own comment is listed but not new.
    expect(view!.newComments).toBe(3)
    expect(view!.comments!.find((c) => c.author === 'ME')).toMatchObject({
      isOwn: true,
      status: 'seen'
    })
    // A comment that arrives pushes the view, which the header and the panel update from.
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.requests[0]!.newComments).toBe(3)
    expect(changed).toEqual(['s1'])
  })

  it('picks up an edit, keeps a deleted comment out, and pushes nothing when nothing changed', async () => {
    const world = new World()
    const pr = db().addRequest('s1', 412)
    world.issues = [
      { id: 1, user: 'ann', body: 'first' },
      { id: 2, user: 'ann', body: 'second' }
    ]
    const { watcher, emitted } = run(world)
    await watcher.refresh('s1')
    const first = db()
      .comments.listForPr(pr.id)
      .find((c) => c.externalId === 'issue:1')!
    db().comments.markSent([first.id], message())

    // Nothing changed: no push.
    emitted.length = 0
    await watcher.refresh('s1')
    expect(emitted).toHaveLength(0)

    world.issues = [{ id: 1, user: 'ann', body: 'first, edited' }]
    await watcher.refresh('s1')
    const after = watcher.list('s1')[0]!.comments!
    expect(after.map((c) => c.body)).toEqual(['first, edited'])
    expect(after[0]).toMatchObject({ status: 'sent', editedSinceSent: true })
    expect(emitted).toHaveLength(1)
  })

  it('leaves the stored comments alone when the host cannot be read, or the user is unknown', async () => {
    const world = new World()
    const pr = db().addRequest('s1', 412)
    world.issues = [{ id: 1, user: 'ann', body: 'first' }]
    const { watcher } = run(world)
    await watcher.refresh('s1')
    db().comments.markSent([db().comments.listForPr(pr.id)[0]!.id], message())

    world.failComments = true
    await watcher.refresh('s1')
    expect(stored(pr.id)).toEqual([['issue:1', 'ann', false, 'sent']])

    // Without the login an own comment could not be told from the others: nothing is synced.
    world.failComments = false
    world.viewer = null
    world.issues = []
    await watcher.refresh('s1')
    expect(stored(pr.id)).toEqual([['issue:1', 'ann', false, 'sent']])
  })

  it('does not read the comments of a merged request again', async () => {
    const world = new World()
    const pr = db().addRequest('s1', 412)
    world.issues = [{ id: 1, user: 'ann', body: 'first' }]
    const { watcher } = run(world)
    await watcher.refresh('s1')
    world.state = 'MERGED'
    world.exec.calls.length = 0
    await watcher.refresh('s1')
    // The final read of a merged request stores its state; the comments stay as they were and are not asked for.
    expect(world.exec.calls.some((c) => c.args[0] === 'api')).toBe(false)
    expect(stored(pr.id)).toEqual([['issue:1', 'ann', false, 'new']])
  })
})

describe('the new-comment notice', () => {
  it('names the repository, the request and the reviewer, once per comment id', async () => {
    const world = new World()
    db().addRequest('s1', 412)
    world.issues = [{ id: 1, user: 'Sam', body: 'a' }]
    const first = run(world)
    await first.watcher.refresh('s1')
    expect(first.notices).toHaveLength(1)
    expect(first.notices[0]).toMatchObject({
      title: 'api PR #412',
      body: 'api PR #412: new comment from Sam',
      target: { kind: 'prs', sessionId: 's1' }
    })

    // A second read, and a restart (a new watcher over the same database), announce nothing again.
    await first.watcher.refresh('s1')
    const second = run(world)
    await second.watcher.refresh('s1')
    expect(second.notices).toHaveLength(0)

    // A comment that arrives later is announced, alone.
    world.issues = [...world.issues, { id: 2, user: 'Ann', body: 'b' }]
    await second.watcher.refresh('s1')
    expect(second.notices.map((n) => n.body)).toEqual(['api PR #412: new comment from Ann'])
    expect(new Set([...first.notices, ...second.notices].map((n) => n.key)).size).toBe(2)
  })

  it('counts a comment left while Arc was closed as new on the first read after launch', async () => {
    const world = new World()
    db().addRequest('s1', 412)
    world.issues = [{ id: 1, user: 'Sam', body: 'a' }]
    await run(world).watcher.refresh('s1')
    // Arc quits. Two comments arrive. Arc starts again.
    world.issues = [
      ...world.issues,
      { id: 2, user: 'Ann', body: 'b' },
      { id: 3, user: 'Bo', body: 'c' }
    ]
    const launched = run(world)
    await launched.watcher.refresh('s1')
    expect(launched.notices.map((n) => n.body)).toEqual([
      'api PR #412: new comment from Ann',
      'api PR #412: new comment from Bo'
    ])
    expect(launched.watcher.list('s1')[0]!.newComments).toBe(3)
  })

  it("never notifies for the user's own comment", async () => {
    const world = new World()
    db().addRequest('s1', 412)
    world.issues = [{ id: 1, user: 'me', body: 'mine' }]
    const r = run(world)
    await r.watcher.refresh('s1')
    expect(r.notices).toHaveLength(0)
    expect(r.watcher.list('s1')[0]).toMatchObject({ newComments: 0 })
    expect(r.watcher.list('s1')[0]!.comments).toHaveLength(1)
  })

  it('says it once when a read brings a burst of comments', async () => {
    const world = new World()
    db().addRequest('s1', 412)
    world.issues = [1, 2, 3, 4, 5].map((id) => ({ id, user: `u${id}`, body: 'x' }))
    const r = run(world)
    await r.watcher.refresh('s1')
    expect(r.notices.map((n) => n.body)).toEqual(['api PR #412: 5 new comments'])
  })
})
