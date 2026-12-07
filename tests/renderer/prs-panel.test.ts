import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte'
import PrsPanel from '../../src/renderer/src/lib/components/sessions/PrsPanel.svelte'
import { checkDuration } from '../../src/renderer/src/lib/components/sessions/prs-style'
import { eventStyle } from '../../src/renderer/src/lib/components/sessions/event-kinds'
import { pullRequests } from '../../src/renderer/src/lib/stores/pull-requests.svelte'
import { activeSession } from '../../src/renderer/src/lib/stores/active-session.svelte'
import { mockArc } from './helpers'
import type { Result } from '../../src/shared/errors'
import type { RequestCheckView, RequestView } from '../../src/shared/types/forge'

const check = (over: Partial<RequestCheckView> & { id: string }): RequestCheckView => ({
  name: `check-${over.id}`,
  state: 'passed',
  startedAt: 1_000,
  completedAt: 66_000,
  hasLog: true,
  detailsUrl: `https://github.com/acme/api/actions/runs/${over.id}`,
  ...over
})

const request = (over: Partial<RequestView> & { id: string }): RequestView => ({
  host: 'github',
  repo: 'acme/api',
  number: 412,
  title: 'Fix order sync retries',
  url: 'https://github.com/acme/api/pull/412',
  state: 'open',
  targetBranch: 'dev',
  checks: [],
  noJobs: false,
  refreshedAt: null,
  ...over
})

beforeEach(() => pullRequests.reset())
afterEach(cleanup)

const rows = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[data-pr-row]')]

it('lists each request with repository, tag, title and state', () => {
  render(PrsPanel, {
    requests: [
      request({ id: 'a' }),
      request({
        id: 'b',
        host: 'gitlab',
        repo: 'grp/web',
        number: 7,
        title: 'Tidy',
        state: 'draft'
      }),
      request({ id: 'c', number: 3, state: 'merged' }),
      request({ id: 'd', number: 2, state: 'closed' })
    ],
    onclose: vi.fn(),
    onopen: vi.fn()
  })
  expect(screen.getByRole('dialog', { name: 'Pull requests' })).toBeTruthy()
  const [a, b, c, d] = rows() as [HTMLElement, HTMLElement, HTMLElement, HTMLElement]
  expect(within(a).getByText('acme/api')).toBeTruthy()
  expect(within(a).getByText('PR #412')).toBeTruthy()
  expect(within(a).getByText('Fix order sync retries')).toBeTruthy()
  expect(a.querySelector('[data-pr-state]')?.textContent).toBe('Open')
  expect(within(b).getByText('MR !7')).toBeTruthy()
  expect(b.querySelector('[data-pr-state]')?.textContent).toBe('Draft')
  expect(c.querySelector('[data-pr-state]')?.textContent).toBe('Merged')
  expect(d.querySelector('[data-pr-state]')?.textContent).toBe('Closed')
})

it('expands to the checks: name, state, duration and an Open link per host', async () => {
  const onopen = vi.fn()
  render(PrsPanel, {
    requests: [
      request({
        id: 'a',
        checks: [
          check({ id: '1', name: 'build', state: 'passed' }),
          check({ id: '2', name: 'lint', state: 'failed', startedAt: 0, completedAt: 42_000 }),
          check({ id: '3', name: 'deploy', state: 'waiting', startedAt: null, completedAt: null }),
          check({ id: '4', name: 'external', state: 'running', detailsUrl: null }),
          check({ id: '5', name: 'cancelled one', state: 'cancelled' }),
          check({ id: '6', name: 'skipped one', state: 'skipped' })
        ]
      }),
      request({
        id: 'g',
        host: 'gitlab',
        number: 9,
        checks: [check({ id: '7', name: 'test', detailsUrl: 'https://gitlab.com/g/p/-/jobs/7' })]
      })
    ],
    onclose: vi.fn(),
    onopen
  })
  expect(document.querySelector('[data-check-row]')).toBeNull()
  const [first, second] = rows() as [HTMLElement, HTMLElement]
  await fireEvent.click(within(first).getAllByRole('button')[0] as HTMLElement)
  const checks = [...first.querySelectorAll<HTMLElement>('[data-check-row]')]
  expect(checks.map((c) => c.querySelector('[data-check-state]')?.textContent?.trim())).toEqual([
    'Passed',
    'Failed',
    'Waiting',
    'Running',
    'Cancelled',
    'Skipped'
  ])
  expect(checks[0]?.querySelector('[data-check-duration]')?.textContent).toBe('1m 05s')
  expect(checks[1]?.querySelector('[data-check-duration]')?.textContent).toBe('42s')
  expect(checks[2]?.querySelector('[data-check-duration]')?.textContent).toBe('—')
  // No link, no action.
  expect(checks[3]?.querySelector('[data-check-open]')).toBeNull()
  await fireEvent.click(
    within(checks[0] as HTMLElement).getByRole('button', { name: /Open build on GitHub/ })
  )
  expect(onopen).toHaveBeenCalledWith('https://github.com/acme/api/actions/runs/1')
  await fireEvent.click(within(second).getAllByRole('button')[0] as HTMLElement)
  expect(within(second).getByRole('button', { name: 'Open test on GitLab' })).toBeTruthy()
})

it('says "No jobs" for a request whose pipeline failed without any', async () => {
  render(PrsPanel, {
    requests: [request({ id: 'a', host: 'gitlab', noJobs: true })],
    onclose: vi.fn(),
    onopen: vi.fn()
  })
  const [row] = rows() as [HTMLElement]
  await fireEvent.click(within(row).getAllByRole('button')[0] as HTMLElement)
  expect(row.querySelector('[data-no-jobs]')?.textContent?.trim()).toBe('No jobs')
})

it('closes with the button and with Escape', async () => {
  const onclose = vi.fn()
  render(PrsPanel, { requests: [], onclose, onopen: vi.fn() })
  expect(screen.getByText('No pull or merge requests yet.')).toBeTruthy()
  await fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(onclose).toHaveBeenCalledTimes(1)
  await fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
  expect(onclose).toHaveBeenCalledTimes(2)
})

it('formats durations', () => {
  expect(checkDuration({ startedAt: 0, completedAt: 3_725_000 })).toBe('1h 02m')
  expect(checkDuration({ startedAt: 5, completedAt: null })).toBe('—')
})

it('labels the merged and closed events', () => {
  expect(eventStyle('pr-merged')?.label).toBe('PR merged')
  expect(eventStyle('pr-closed')?.label).toBe('PR closed')
})

let sendCheck: () => Result<{ messageId: number }> | Promise<Result<{ messageId: number }>>

function openFailed(): ReturnType<typeof mockArc> {
  const invoke = mockArc((channel) => {
    if (channel === 'forge:send-check') return sendCheck()
    if (channel === 'sessions:page-messages') {
      return {
        ok: true,
        data: [{ id: 42, sessionId: 's1', role: 'user', content: 'Failed check: x' }]
      }
    }
    return { ok: true, data: {} }
  })
  pullRequests.openPanel('s1')
  render(PrsPanel, {
    requests: [
      request({
        id: 'r1',
        checks: [
          check({ id: '1', name: 'build' }),
          check({ id: '2', name: 'lint', state: 'failed' }),
          check({ id: '3', name: 'slow', state: 'running' }),
          check({ id: '4', name: 'gone', state: 'cancelled' })
        ]
      })
    ],
    onclose: vi.fn(),
    onopen: vi.fn()
  })
  return invoke
}

async function expandFirst(): Promise<void> {
  await fireEvent.click(within(rows()[0] as HTMLElement).getAllByRole('button')[0] as HTMLElement)
}

it('offers Send to brain only on failed checks', async () => {
  openFailed()
  await expandFirst()
  expect(screen.getAllByRole('button', { name: /to brain$/ }).length).toBe(1)
  expect(screen.getByRole('button', { name: 'Send lint to brain' })).toBeTruthy()
})

const addUserMessage = vi.spyOn(activeSession, 'addUserMessage').mockImplementation(() => {})

it('sends ids only, shows busy, then closes the panel and asks to reveal the message', async () => {
  let release: () => void = () => {}
  sendCheck = () =>
    new Promise((resolve) => (release = () => resolve({ ok: true, data: { messageId: 42 } })))
  const invoke = openFailed()
  await expandFirst()
  const button = screen.getByRole('button', { name: 'Send lint to brain' })
  await fireEvent.click(button)
  expect(invoke).toHaveBeenCalledWith('forge:send-check', {
    sessionId: 's1',
    requestId: 'r1',
    checkId: '2'
  })
  expect(button.getAttribute('aria-busy')).toBe('true')
  release()
  await waitFor(() => expect(pullRequests.panelSessionId).toBeNull())
  expect(pullRequests.revealMessageId).toBe(42)
  // User messages are not pushed, so the stored message is read and added to the conversation.
  expect(invoke).toHaveBeenCalledWith('sessions:page-messages', {
    sessionId: 's1',
    beforeId: 43,
    limit: 1
  })
  expect(addUserMessage).toHaveBeenCalledWith(expect.objectContaining({ id: 42 }))
})

it('shows the error on the row and keeps the panel open when sending fails', async () => {
  sendCheck = () => ({ ok: false, error: { code: 'LOG_UNAVAILABLE' } })
  openFailed()
  await expandFirst()
  await fireEvent.click(screen.getByRole('button', { name: 'Send lint to brain' }))
  const row = document.querySelector('[data-check-id="2"]') as HTMLElement
  await waitFor(() =>
    expect(row.querySelector('[data-send-error]')?.textContent).toBe('Log not available in Arc')
  )
  expect(pullRequests.panelSessionId).toBe('s1')
  expect(pullRequests.revealMessageId).toBeNull()
})
