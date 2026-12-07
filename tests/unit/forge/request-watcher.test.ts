// @spec: 017-pull-requests-and-ci
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionRequests } from '../../../src/shared/types/forge'
import type { ForgeExecFn, ForgeExecResult } from '../../../src/main/forge/forge-cli'
import { RequestNotices } from '../../../src/main/forge/request-notices'
import {
  BACKGROUND_INTERVAL_MS,
  FOCUS_GAP_MS,
  MAX_BACKOFF_MS,
  OPEN_SESSION_INTERVAL_MS,
  RERUN_WINDOW_MS,
  RequestWatcher
} from '../../../src/main/forge/request-watcher'
import type { Notice } from '../../../src/main/sessions/notification-service'
import { testCli } from './forge-rig'
import { useRequestDb } from './request-rig'

const db = useRequestDb()

/** Every watcher a test made: stopped after it, so one that failed halfway leaves no timer behind. */
const created: RequestWatcher[] = []
const track = (watcher: RequestWatcher): RequestWatcher => {
  created.push(watcher)
  return watcher
}

beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }))
afterEach(() => {
  for (const watcher of created.splice(0)) watcher.dispose()
  vi.useRealTimers()
})

interface WorldRequest {
  state: 'OPEN' | 'MERGED'
  head: string
  checks: { name: string; bucket: 'pass' | 'fail' | 'pending'; job: number }[]
}

/** A pretend GitHub: what `pr view` and `pr checks` answer for each request, and what was asked. */
class World {
  readonly requests = new Map<string, WorldRequest>()
  /** Every argv, in order. */
  readonly calls: string[][] = []
  /** Time of every `pr view`, by repository. */
  readonly reads: { slug: string; at: number }[] = []
  rateLimited = false
  delayMs = 0
  inFlight = 0
  maxInFlight = 0

  set(slug: string, number: number, request: Partial<WorldRequest> = {}): void {
    this.requests.set(`${slug}#${number}`, {
      state: 'OPEN',
      head: 'sha1',
      checks: [{ name: 'build', bucket: 'pending', job: 11 }],
      ...request
    })
  }

  viewsOf(slug: string): number {
    return this.reads.filter((r) => r.slug === slug).length
  }

  readonly exec: ForgeExecFn = async (_file, args) => {
    this.calls.push(args)
    this.inFlight++
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight)
    try {
      if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs))
      return {
        stdout: '',
        stderr: '',
        exitCode: 0,
        timedOut: false,
        truncated: false,
        ...this.answer(args)
      }
    } finally {
      this.inFlight--
    }
  }

  private answer(args: string[]): Partial<ForgeExecResult> {
    const slug = args[args.indexOf('--repo') + 1] as string
    const number = Number(args[2])
    if (args[1] === 'view') this.reads.push({ slug, at: Date.now() })
    if (this.rateLimited) return { exitCode: 1, stderr: 'API rate limit exceeded for user\n' }
    const request = this.requests.get(`${slug}#${number}`)
    if (!request) return { exitCode: 1, stderr: 'not found\n' }
    if (args[1] === 'view') {
      return {
        stdout: JSON.stringify({
          number,
          title: `Request ${number}`,
          url: `https://github.com/${slug}/pull/${number}`,
          state: request.state,
          isDraft: false,
          baseRefName: 'main',
          headRefOid: request.head
        })
      }
    }
    return {
      stdout: JSON.stringify(
        request.checks.map((c) => ({
          bucket: c.bucket,
          name: c.name,
          state:
            c.bucket === 'pending' ? 'IN_PROGRESS' : c.bucket === 'pass' ? 'SUCCESS' : 'FAILURE',
          link: `https://github.com/${slug}/actions/runs/1/job/${c.job}`,
          startedAt: '2026-12-05T10:00:00Z',
          completedAt: c.bucket === 'pending' ? '0001-01-01T00:00:00Z' : '2026-12-05T10:01:00Z',
          workflow: 'ci'
        }))
      )
    }
  }
}

function rig(world: World = new World()) {
  const emitted: SessionRequests[] = []
  const changed: string[] = []
  const events: unknown[][] = []
  const notices: Notice[] = []
  const log = { debug: vi.fn(), warn: vi.fn() }
  const make = (extra: { env?: NodeJS.ProcessEnv; target?: object } = {}): RequestWatcher =>
    track(
      new RequestWatcher({
        cli: testCli(world.exec).cli,
        pullRequestsRepo: db().prs,
        checksRepo: db().checks,
        commentsRepo: db().comments,
        viewerLogin: () => Promise.resolve(null),
        sessionProjectsRepo: db().sessionProjects,
        notices: new RequestNotices({
          pullRequestsRepo: db().prs,
          notify: (notice) => void notices.push(notice)
        }),
        emitRequests: (event) => void emitted.push(event),
        onChanged: (sessionId) => void changed.push(sessionId),
        logEvent: (...args) => void events.push(args),
        log,
        ...extra
      })
    )
  return { world, watcher: make(), make, emitted, changed, events, notices, log }
}

const names = (sessionId: string, r: ReturnType<typeof rig>): [string, string][] =>
  r.watcher.list(sessionId).flatMap((v) => v.checks.map((c): [string, string] => [c.name, c.state]))

describe('request watcher timing', () => {
  it('reads the session on screen every minute and every other session every five', async () => {
    const r = rig()
    db().addRequest('s1', 1, { repoRef: 'o/one' })
    db().addRequest('s2', 2, { repoRef: 'o/two' })
    r.world.set('o/one', 1)
    r.world.set('o/two', 2)
    r.watcher.watch('s1')
    r.watcher.start()
    await vi.advanceTimersByTimeAsync(0)
    const launch = { one: r.world.viewsOf('o/one'), two: r.world.viewsOf('o/two') }
    expect(launch).toEqual({ one: 1, two: 1 })

    await vi.advanceTimersByTimeAsync(OPEN_SESSION_INTERVAL_MS)
    expect(r.world.viewsOf('o/one')).toBe(2)
    expect(r.world.viewsOf('o/two')).toBe(1)

    await vi.advanceTimersByTimeAsync(BACKGROUND_INTERVAL_MS - OPEN_SESSION_INTERVAL_MS)
    // Five minutes after launch: the session on screen has had five more reads, the other one.
    expect(r.world.viewsOf('o/one')).toBe(6)
    expect(r.world.viewsOf('o/two')).toBe(2)
    r.watcher.dispose()
  })

  it('reads another session at once when it is named, and then every minute', async () => {
    const r = rig()
    db().addRequest('s1', 1, { repoRef: 'o/one' })
    db().addRequest('s2', 2, { repoRef: 'o/two' })
    r.world.set('o/one', 1)
    r.world.set('o/two', 2)
    r.watcher.start()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(OPEN_SESSION_INTERVAL_MS * 2)
    expect(r.world.viewsOf('o/two')).toBe(1)
    r.watcher.watch('s2')
    await vi.advanceTimersByTimeAsync(0)
    expect(r.world.viewsOf('o/two')).toBe(2)
    await vi.advanceTimersByTimeAsync(OPEN_SESSION_INTERVAL_MS)
    expect(r.world.viewsOf('o/two')).toBe(3)
    r.watcher.dispose()
  })

  it('reads nothing for a session without an open request, and nothing after dispose', async () => {
    const r = rig()
    db().addRequest('s1', 1, { repoRef: 'o/one', state: 'merged' })
    r.watcher.watch('s1')
    r.watcher.start()
    await vi.advanceTimersByTimeAsync(BACKGROUND_INTERVAL_MS)
    expect(r.world.calls).toHaveLength(0)
    db().addRequest('s1', 2, { repoRef: 'o/one' })
    r.world.set('o/one', 2)
    r.watcher.dispose()
    await vi.advanceTimersByTimeAsync(BACKGROUND_INTERVAL_MS * 2)
    expect(r.world.calls).toHaveLength(0)
  })

  it('a focus reads every session with an open request, unless it was read in the last 15 seconds', async () => {
    const r = rig()
    db().addRequest('s1', 1, { repoRef: 'o/one' })
    db().addRequest('s2', 2, { repoRef: 'o/two' })
    r.world.set('o/one', 1)
    r.world.set('o/two', 2)
    r.watcher.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(r.world.reads).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(FOCUS_GAP_MS - 1)
    r.watcher.onFocus()
    await vi.advanceTimersByTimeAsync(0)
    expect(r.world.reads).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(1)
    r.watcher.onFocus()
    await vi.advanceTimersByTimeAsync(0)
    expect(r.world.reads).toHaveLength(4)

    r.watcher.onFocus()
    await vi.advanceTimersByTimeAsync(0)
    expect(r.world.reads).toHaveLength(4)
    r.watcher.dispose()
  })

  it('runs at most two CLI calls at a time, over all requests', async () => {
    const r = rig()
    for (let n = 1; n <= 4; n++) {
      db().addRequest('s1', n, { repoRef: 'o/one' })
      r.world.set('o/one', n)
    }
    r.world.delayMs = 10
    const done = r.watcher.refresh('s1')
    await vi.advanceTimersByTimeAsync(1000)
    await done
    // 4 requests, a read and a check list each.
    expect(r.world.calls).toHaveLength(8)
    expect(r.world.maxInFlight).toBe(2)
  })

  it('callers that overlap share one read', async () => {
    const r = rig()
    db().addRequest('s1', 1, { repoRef: 'o/one' })
    r.world.set('o/one', 1)
    r.world.delayMs = 10
    const first = r.watcher.refresh('s1')
    const second = r.watcher.refresh('s1')
    r.watcher.refreshNow('s1')
    await vi.advanceTimersByTimeAsync(100)
    await Promise.all([first, second])
    expect(r.world.reads).toHaveLength(1)
  })
})

describe('request watcher back-off', () => {
  it('doubles the wait after a rate limit and returns to normal after one good answer', async () => {
    const r = rig()
    db().addRequest('s1', 1, { repoRef: 'o/one' })
    r.world.set('o/one', 1)
    r.world.rateLimited = true
    r.watcher.watch('s1')
    r.watcher.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(r.world.viewsOf('o/one')).toBe(1)

    // The first tick was already waiting a minute; it fails again, so the next wait is 4 times a minute.
    await vi.advanceTimersByTimeAsync(OPEN_SESSION_INTERVAL_MS)
    expect(r.world.viewsOf('o/one')).toBe(2)
    await vi.advanceTimersByTimeAsync(OPEN_SESSION_INTERVAL_MS * 4 - 1)
    expect(r.world.viewsOf('o/one')).toBe(2)
    r.world.rateLimited = false
    await vi.advanceTimersByTimeAsync(1)
    expect(r.world.viewsOf('o/one')).toBe(3)

    // That one worked: a minute later is the next read again.
    await vi.advanceTimersByTimeAsync(OPEN_SESSION_INTERVAL_MS)
    expect(r.world.viewsOf('o/one')).toBe(4)
    r.watcher.dispose()
  })

  it('never waits longer than 30 minutes', async () => {
    const r = rig()
    db().addRequest('s1', 1, { repoRef: 'o/one' })
    r.world.set('o/one', 1)
    r.world.rateLimited = true
    r.watcher.watch('s1')
    r.watcher.start()
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000)
    const gaps = r.world.reads.slice(1).map((read, i) => read.at - r.world.reads[i]!.at)
    expect(Math.max(...gaps)).toBe(MAX_BACKOFF_MS)
    expect(gaps.slice(-3)).toEqual([MAX_BACKOFF_MS, MAX_BACKOFF_MS, MAX_BACKOFF_MS])
    r.watcher.dispose()
  })

  it('a focus does not read while the host is limiting requests', async () => {
    const r = rig()
    db().addRequest('s1', 1, { repoRef: 'o/one' })
    r.world.set('o/one', 1)
    r.world.rateLimited = true
    await r.watcher.refresh('s1')
    expect(r.world.reads).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(FOCUS_GAP_MS * 2)
    r.watcher.onFocus()
    await vi.advanceTimersByTimeAsync(0)
    expect(r.world.reads).toHaveLength(1)
  })
})

describe('request watcher reading', () => {
  it('stores the checks, pushes the snapshot once, and says nothing when nothing changed', async () => {
    const r = rig()
    db().addRequest('s1', 412, { repoRef: 'o/one', headSha: null })
    r.world.set('o/one', 412, {
      checks: [
        { name: 'build', bucket: 'pending', job: 11 },
        { name: 'lint', bucket: 'pass', job: 12 }
      ]
    })
    await r.watcher.refresh('s1')
    expect(names('s1', r)).toEqual([
      ['build', 'running'],
      ['lint', 'passed']
    ])
    expect(db().prs.listForSession('s1')[0]!.headSha).toBe('sha1')
    expect(r.emitted).toHaveLength(1)
    expect(r.emitted[0]!.sessionId).toBe('s1')
    expect(r.emitted[0]!.requests[0]).toMatchObject({ number: 412, state: 'open', repo: 'o/one' })
    expect(r.changed).toEqual(['s1'])

    await r.watcher.refresh('s1')
    expect(r.emitted).toHaveLength(1)
    expect(r.changed).toEqual(['s1'])
  })

  it('pushes again when a check changes, and tells the notice rule', async () => {
    const r = rig()
    db().addRequest('s1', 412, { repoRef: 'o/one' })
    r.world.set('o/one', 412)
    await r.watcher.refresh('s1')
    expect(r.notices).toHaveLength(0)

    r.world.set('o/one', 412, { checks: [{ name: 'build', bucket: 'fail', job: 11 }] })
    await r.watcher.refresh('s1')
    expect(names('s1', r)).toEqual([['build', 'failed']])
    // One push for the first read (the checks appear), one for the change.
    expect(r.emitted).toHaveLength(2)
    expect(r.notices).toHaveLength(1)
    expect(r.notices[0]!.body).toBe('one PR #412: 1 check failed')

    await r.watcher.refresh('s1')
    expect(r.notices).toHaveLength(1)
  })

  it('does not notify again after a restart', async () => {
    const r = rig()
    db().addRequest('s1', 412, { repoRef: 'o/one' })
    r.world.set('o/one', 412, { checks: [{ name: 'build', bucket: 'fail', job: 11 }] })
    await r.watcher.refresh('s1')
    expect(r.notices).toHaveLength(1)
    const restarted = r.make()
    await restarted.refresh('s1')
    expect(r.notices).toHaveLength(1)
  })

  it('a new head commit replaces the checks, and notifies again when they finish', async () => {
    const r = rig()
    db().addRequest('s1', 412, { repoRef: 'o/one' })
    r.world.set('o/one', 412, { checks: [{ name: 'old-job', bucket: 'fail', job: 11 }] })
    await r.watcher.refresh('s1')
    r.world.set('o/one', 412, {
      head: 'sha2',
      checks: [{ name: 'build', bucket: 'pass', job: 21 }]
    })
    await r.watcher.refresh('s1')
    expect(names('s1', r)).toEqual([['build', 'passed']])
    expect(db().prs.listForSession('s1')[0]!.headSha).toBe('sha2')
    expect(r.notices.map((n) => n.body)).toEqual([
      'one PR #412: 1 check failed',
      'one PR #412: all checks passed'
    ])
  })

  it('drops a check the host no longer lists', async () => {
    const r = rig()
    db().addRequest('s1', 412, { repoRef: 'o/one' })
    r.world.set('o/one', 412, {
      checks: [
        { name: 'build', bucket: 'pending', job: 11 },
        { name: 'lint', bucket: 'pending', job: 12 }
      ]
    })
    await r.watcher.refresh('s1')
    r.world.set('o/one', 412, { checks: [{ name: 'build', bucket: 'pending', job: 11 }] })
    await r.watcher.refresh('s1')
    expect(names('s1', r)).toEqual([['build', 'running']])
  })

  it('a failed check the host stops listing right after a rerun counts as running, for two minutes', async () => {
    const r = rig()
    const pr = db().addRequest('s1', 412, { repoRef: 'o/one' })
    r.world.set('o/one', 412, { checks: [{ name: 'build', bucket: 'fail', job: 11 }] })
    await r.watcher.refresh('s1')
    expect(names('s1', r)).toEqual([['build', 'failed']])

    r.watcher.noteRerun(pr.id)
    r.world.set('o/one', 412, { checks: [] })
    await r.watcher.refresh('s1')
    expect(names('s1', r)).toEqual([['build', 'running']])

    // The replacement appears with a new job id.
    r.world.set('o/one', 412, { checks: [{ name: 'build', bucket: 'pending', job: 99 }] })
    await r.watcher.refresh('s1')
    expect(db().checks.listForPr(pr.id)[0]).toMatchObject({ state: 'running', externalId: '99' })

    // Without a replacement the window ends and the check is dropped.
    r.world.set('o/one', 412, { checks: [] })
    await vi.advanceTimersByTimeAsync(RERUN_WINDOW_MS)
    await r.watcher.refresh('s1')
    expect(names('s1', r)).toEqual([])
  })

  it('without a rerun a missing check is dropped at once', async () => {
    const r = rig()
    db().addRequest('s1', 412, { repoRef: 'o/one' })
    r.world.set('o/one', 412, { checks: [{ name: 'build', bucket: 'fail', job: 11 }] })
    await r.watcher.refresh('s1')
    r.world.set('o/one', 412, { checks: [] })
    await r.watcher.refresh('s1')
    expect(names('s1', r)).toEqual([])
  })

  it('a merged request is read once more, logged, and then left alone', async () => {
    const r = rig()
    db().addRequest('s1', 412, { repoRef: 'o/one' })
    r.world.set('o/one', 412, { state: 'MERGED' })
    await r.watcher.refresh('s1')
    expect(db().prs.listForSession('s1')[0]).toMatchObject({ state: 'merged' })
    expect(r.world.calls.map((c) => c[1])).toEqual(['view'])
    expect(r.events).toEqual([
      ['s1', 'pr-merged', 'PR #412 in api was merged', { repo: 'api', host: 'github', number: 412 }]
    ])
    expect(r.emitted[0]!.requests[0]!.state).toBe('merged')
    expect(r.changed).toEqual(['s1'])

    r.watcher.watch('s1')
    r.watcher.start()
    await vi.advanceTimersByTimeAsync(BACKGROUND_INTERVAL_MS * 2)
    expect(r.world.calls).toHaveLength(1)
    expect(r.events).toHaveLength(1)
    r.watcher.dispose()
  })

  it('a closed request is logged as closed', async () => {
    const r = rig()
    db().addRequest('s1', 412, { repoRef: 'o/one' })
    const view = r.world.exec
    const closed: ForgeExecFn = (file, args, options) =>
      view(file, args, options).then((out) => ({
        ...out,
        stdout: out.stdout.replace('"state":"OPEN"', '"state":"CLOSED"')
      }))
    r.world.set('o/one', 412)
    const watcher = track(
      new RequestWatcher({
        cli: testCli(closed).cli,
        pullRequestsRepo: db().prs,
        checksRepo: db().checks,
        commentsRepo: db().comments,
        viewerLogin: () => Promise.resolve(null),
        sessionProjectsRepo: db().sessionProjects,
        notices: { checksRead: () => undefined, commentsRead: () => undefined },
        emitRequests: () => undefined,
        onChanged: () => undefined,
        logEvent: (...args) => void r.events.push(args),
        log: r.log
      })
    )
    await watcher.refresh('s1')
    expect(r.events[0]).toEqual([
      's1',
      'pr-closed',
      'PR #412 in api was closed',
      { repo: 'api', host: 'github', number: 412 }
    ])
    expect(db().prs.listForSession('s1')[0]!.state).toBe('closed')
  })

  it('keeps what it has when the host cannot be read', async () => {
    const r = rig()
    db().addRequest('s1', 412, { repoRef: 'o/one' })
    r.world.set('o/one', 412, { checks: [{ name: 'build', bucket: 'fail', job: 11 }] })
    await r.watcher.refresh('s1')
    r.world.requests.clear()
    await r.watcher.refresh('s1')
    expect(names('s1', r)).toEqual([['build', 'failed']])
    expect(r.emitted).toHaveLength(1)
  })

  it('a refresh that throws is logged and never rejects', async () => {
    const r = rig()
    db().addRequest('s1', 412, { repoRef: 'o/one' })
    r.world.set('o/one', 412)
    const failing = r.make()
    vi.spyOn(db().prs, 'upsert').mockImplementation(() => {
      throw new TypeError('boom')
    })
    await expect(failing.refresh('s1')).resolves.toBeUndefined()
    expect(r.log.warn).toHaveBeenCalledWith('forge: could not refresh requests (TypeError)')
  })

  it('shows "no jobs" for a GitLab pipeline that failed without a job, and not after it has jobs', async () => {
    const r = rig()
    const pr = db().addRequest('s1', 412, {
      host: 'gitlab',
      repoRef: 'group/api',
      url: 'https://gitlab.com/group/api/-/merge_requests/412'
    })
    let jobs = '[]'
    const exec: ForgeExecFn = (_file, args) =>
      Promise.resolve({
        stdout: args[1]!.includes('/jobs')
          ? jobs
          : JSON.stringify({
              iid: 412,
              title: 'Request 412',
              state: 'opened',
              draft: false,
              web_url: 'https://gitlab.com/group/api/-/merge_requests/412',
              target_branch: 'main',
              sha: 'sha1',
              head_pipeline: { id: 7, project_id: 5, status: 'failed' }
            }),
        stderr: '',
        exitCode: 0,
        timedOut: false,
        truncated: false
      })
    const watcher = track(
      new RequestWatcher({
        cli: testCli(exec).cli,
        pullRequestsRepo: db().prs,
        checksRepo: db().checks,
        commentsRepo: db().comments,
        viewerLogin: () => Promise.resolve(null),
        sessionProjectsRepo: db().sessionProjects,
        notices: { checksRead: () => undefined, commentsRead: () => undefined },
        emitRequests: () => undefined,
        onChanged: () => undefined,
        logEvent: () => undefined,
        log: r.log
      })
    )
    await watcher.refresh('s1')
    expect(watcher.list('s1')[0]).toMatchObject({ id: pr.id, noJobs: true, checks: [] })
    jobs = '[{"id":1,"name":"build","status":"failed"}]'
    await watcher.refresh('s1')
    expect(watcher.list('s1')[0]).toMatchObject({ noJobs: false })
    expect(watcher.list('s1')[0]!.checks).toHaveLength(1)
  })

  it('lists every request of a session, merged ones included, and none for another session', () => {
    const r = rig()
    db().addRequest('s1', 1, { state: 'merged', createdAt: 1 })
    db().addRequest('s1', 2, { createdAt: 2 })
    expect(r.watcher.list('s1').map((v) => [v.number, v.state])).toEqual([
      [1, 'merged'],
      [2, 'open']
    ])
    expect(r.watcher.list('s2')).toEqual([])
  })
})

describe('request watcher E2E hook', () => {
  it('installs refreshRequests only under HARNESS_E2E=1, keeping other hooks', async () => {
    const r = rig()
    db().addRequest('s1', 412, { repoRef: 'o/one' })
    r.world.set('o/one', 412)
    const off: { __e2e?: { refreshRequests?: unknown } } = {}
    r.make({ env: {}, target: off })
    expect(off.__e2e).toBeUndefined()
    const on: { __e2e?: { refreshRequests?: (id: string) => Promise<void>; other?: number } } = {
      __e2e: { other: 1 }
    }
    r.make({ env: { HARNESS_E2E: '1' }, target: on })
    expect(on.__e2e?.other).toBe(1)
    await on.__e2e?.refreshRequests?.('s1')
    expect(r.world.reads).toHaveLength(1)
  })
})
