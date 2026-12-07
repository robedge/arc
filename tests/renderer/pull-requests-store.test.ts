import { afterEach, beforeEach, expect, it } from 'vitest'
import { pullRequests } from '../../src/renderer/src/lib/stores/pull-requests.svelte'
import { activeSession } from '../../src/renderer/src/lib/stores/active-session.svelte'
import type { RequestView } from '../../src/shared/types/forge'
import { mockArc } from './helpers'

const req = (id: string, number: number, state: RequestView['state'] = 'open'): RequestView => ({
  id,
  host: 'github',
  repo: 'acme/api',
  number,
  title: `t${number}`,
  url: 'https://github.com/acme/api/pull/1',
  state,
  targetBranch: 'dev',
  checks: [],
  noJobs: false,
  refreshedAt: null
})

let invoke: ReturnType<typeof mockArc>

beforeEach(() => {
  pullRequests.reset()
  activeSession.close()
  invoke = mockArc((channel) =>
    channel === 'forge:list'
      ? { ok: true, data: [req('a', 1), req('b', 2)] }
      : { ok: true, data: undefined }
  )
})
afterEach(() => pullRequests.reset())

it('watches the session on screen, loads its list and counts live requests newest first', async () => {
  await pullRequests.show('s1')
  expect(invoke).toHaveBeenCalledWith('forge:watch', { sessionId: 's1' })
  expect(invoke).toHaveBeenCalledWith('forge:list', { sessionId: 's1' })
  expect(pullRequests.forSession('s1').map((r) => r.id)).toEqual(['b', 'a'])
  pullRequests.apply({ sessionId: 's1', requests: [req('a', 1, 'merged'), req('b', 2)] })
  expect(pullRequests.chipCount('s1')).toBe(1)
  expect(pullRequests.chipCount('other')).toBe(0)
})

it('names no session to the watcher when the session closes', async () => {
  await pullRequests.show('s1')
  invoke.mockClear()
  pullRequests.hide()
  expect(invoke).toHaveBeenCalledWith('forge:watch', { sessionId: null })
})

it('the active session watches on open and stops on close', async () => {
  invoke = mockArc((channel) => {
    if (channel === 'sessions:open') return { ok: true, data: snapshot('s9') }
    return { ok: true, data: [] }
  })
  await activeSession.open('s9')
  expect(invoke).toHaveBeenCalledWith('forge:watch', { sessionId: 's9' })
  activeSession.close()
  expect(invoke).toHaveBeenCalledWith('forge:watch', { sessionId: null })
})

function snapshot(id: string): unknown {
  return {
    header: { id, name: 'S', branches: [] },
    messages: [],
    events: [],
    brainState: 'idle',
    plan: null,
    workers: [],
    attention: [],
    changedFileCount: 0,
    knowledgeSuggestions: [],
    seq: 0
  }
}
