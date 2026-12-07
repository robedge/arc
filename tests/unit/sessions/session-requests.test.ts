// @spec: 017-pull-requests-and-ci
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SUMMARY_PUSH_MS } from '../../../src/main/sessions/session-service'
import type { GroupRequestStore } from '../../../src/main/forge/request-summary'
import { useTempDir } from '../helpers/temp-dir'
import { makeRig } from './helpers'
import type { Rig } from './helpers'

const dir = useTempDir('arc-session-requests-')
let rig: Rig

/** Stored requests and checks the session service reads, set by each test. */
const stored = {
  requests: [] as { id: string; state: string; groupId?: string }[],
  checks: new Map<string, string[]>(),
  comments: new Map<string, { status: string }[]>()
}
const store = {
  pullRequests: {
    listForSession: () => stored.requests,
    listOpenWithGroup: () =>
      stored.requests
        .filter((r) => r.state === 'open' || r.state === 'draft')
        .map((r) => ({ id: r.id, groupId: r.groupId ?? 'g1' }))
  },
  checks: { listForPr: (id: string) => (stored.checks.get(id) ?? []).map((state) => ({ state })) },
  comments: { listForPr: (id: string) => stored.comments.get(id) ?? [] }
} as unknown as GroupRequestStore

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  stored.requests = []
  stored.checks = new Map()
  stored.comments = new Map()
})
afterEach(() => {
  rig.close()
  vi.useRealTimers()
})

async function start(): Promise<string> {
  const result = await rig.service.create(rig.groupId, 'Plan the billing refactor', 'plan_first', 3)
  if (!('sessionId' in result)) throw new Error('expected a session id')
  await vi.advanceTimersByTimeAsync(SUMMARY_PUSH_MS)
  return result.sessionId
}

describe('the header and list of a session with requests', () => {
  it('a session without requests has no chip and no red dot', async () => {
    rig = await makeRig(dir(), { requests: store })
    const sessionId = await start()
    expect(rig.service.snapshot(sessionId).header.prs).toEqual({
      count: 0,
      state: 'none',
      newComments: 0,
      comments: 0
    })
    expect(rig.service.list(rig.groupId)[0]).toMatchObject({ failedChecks: false })
  })

  it('without the stored requests wired (other tests) it still answers none', async () => {
    rig = await makeRig(dir())
    const sessionId = await start()
    expect(rig.service.snapshot(sessionId).header.prs?.state).toBe('none')
    expect(rig.service.list(rig.groupId)[0]).toMatchObject({ failedChecks: false })
  })

  it('counts open and draft requests with the combined state of their checks', async () => {
    rig = await makeRig(dir(), { requests: store })
    const sessionId = await start()
    stored.requests = [
      { id: 'a', state: 'open' },
      { id: 'b', state: 'draft' },
      { id: 'c', state: 'merged' }
    ]
    stored.checks.set('a', ['passed', 'running'])
    stored.checks.set('c', ['failed'])
    expect(rig.service.snapshot(sessionId).header.prs).toEqual({
      count: 2,
      state: 'running',
      newComments: 0,
      comments: 0
    })
    // A merged request's failed check does not count.
    expect(rig.service.list(rig.groupId)[0]!.failedChecks).toBe(false)
    stored.checks.set('b', ['failed', 'passed'])
    expect(rig.service.snapshot(sessionId).header.prs?.state).toBe('failed')
    expect(rig.service.list(rig.groupId)[0]!.failedChecks).toBe(true)
  })

  it('counts every listed comment of an open request and, apart, the ones not sent yet', async () => {
    rig = await makeRig(dir(), { requests: store })
    const sessionId = await start()
    stored.requests = [
      { id: 'a', state: 'open' },
      { id: 'b', state: 'draft' },
      { id: 'c', state: 'merged' }
    ]
    stored.comments.set('a', [{ status: 'new' }, { status: 'seen' }, { status: 'sent' }])
    stored.comments.set('b', [{ status: 'new' }])
    // A merged request's comments are no longer the chip's business.
    stored.comments.set('c', [{ status: 'new' }, { status: 'new' }])
    expect(rig.service.snapshot(sessionId).header.prs).toMatchObject({
      count: 2,
      newComments: 2,
      comments: 4
    })
  })

  it('requestsChanged pushes the header with the chip and, once, the summary with the red dot', async () => {
    rig = await makeRig(dir(), { requests: store })
    const sessionId = await start()
    rig.pushed.length = 0
    stored.requests = [{ id: 'a', state: 'open' }]
    stored.checks.set('a', ['failed'])
    rig.service.requestsChanged(sessionId)
    rig.service.requestsChanged(sessionId)
    await vi.advanceTimersByTimeAsync(SUMMARY_PUSH_MS)
    const headers = rig.of('session:header')
    expect(headers.length).toBeGreaterThan(0)
    expect(headers.at(-1)!.header.prs).toEqual({
      count: 1,
      state: 'failed',
      newComments: 0,
      comments: 0
    })
    const summaries = rig.of('session:summary')
    expect(summaries).toHaveLength(1)
    expect(summaries[0]!.summary).toMatchObject({ id: sessionId, failedChecks: true })

    // The dot going away is a change of its own.
    stored.checks.set('a', ['passed'])
    rig.service.requestsChanged(sessionId)
    await vi.advanceTimersByTimeAsync(SUMMARY_PUSH_MS)
    expect(rig.of('session:summary').at(-1)!.summary.failedChecks).toBe(false)
  })

  it('the summary lists the groups with a failed check on an open or draft request', async () => {
    rig = await makeRig(dir(), { requests: store })
    await start()
    expect(rig.service.failedChecksGroupIds()).toEqual([])
    stored.requests = [
      { id: 'a', state: 'open', groupId: 'g2' },
      { id: 'b', state: 'draft', groupId: 'g1' },
      { id: 'c', state: 'open', groupId: 'g3' },
      { id: 'd', state: 'merged', groupId: 'g4' }
    ]
    stored.checks.set('a', ['passed', 'failed'])
    stored.checks.set('b', ['running'])
    stored.checks.set('c', ['failed'])
    stored.checks.set('d', ['failed'])
    expect(rig.service.failedChecksGroupIds()).toEqual(['g2', 'g3'])
    // A change is pushed as a session summary whose flag the list refetches the summary on.
    rig.pushed.length = 0
    rig.service.requestsChanged((await rig.service.list(rig.groupId))[0]!.id)
    await vi.advanceTimersByTimeAsync(SUMMARY_PUSH_MS)
    expect(rig.of('session:summary')).toHaveLength(1)
  })
})
