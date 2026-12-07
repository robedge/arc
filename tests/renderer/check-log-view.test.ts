// @spec: 017-pull-requests-and-ci
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte'
import PrsPanel from '../../src/renderer/src/lib/components/sessions/PrsPanel.svelte'
import { pullRequests } from '../../src/renderer/src/lib/stores/pull-requests.svelte'
import { eventStyle } from '../../src/renderer/src/lib/components/sessions/event-kinds'
import type { Result } from '../../src/shared/errors'
import type { CheckLog, RequestCheckView, RequestView } from '../../src/shared/types/forge'
import { mockArc } from './helpers'

const check = (over: Partial<RequestCheckView> & { id: string }): RequestCheckView => ({
  name: `check-${over.id}`,
  state: 'passed',
  startedAt: 1_000,
  completedAt: 66_000,
  hasLog: true,
  detailsUrl: `https://github.com/acme/api/actions/runs/${over.id}`,
  ...over
})

const request = (checks: RequestCheckView[]): RequestView => ({
  id: 'r1',
  host: 'github',
  repo: 'acme/api',
  number: 412,
  title: 'Fix order sync retries',
  url: 'https://github.com/acme/api/pull/412',
  state: 'open',
  targetBranch: 'dev',
  checks,
  noJobs: false,
  refreshedAt: null
})

const lines = (n: number, errorAt: number | null): string[] =>
  Array.from({ length: n }, (_, i) => (i === errorAt ? 'Error: boom' : `line ${i}`))

let logs: Record<string, CheckLog | 'unavailable'>
let rerun: (req: {
  requestId: string
  checkId: string
}) => Result<unknown> | Promise<Result<unknown>>

function arc(): ReturnType<typeof mockArc> {
  return mockArc((channel, req) => {
    if (channel === 'forge:log') {
      const { checkId, full } = req as { checkId: string; full: boolean }
      const entry = logs[`${checkId}${full ? ':full' : ''}`] ?? logs[checkId]
      if (entry === undefined || entry === 'unavailable')
        return { ok: false, error: { code: 'LOG_UNAVAILABLE' } }
      return { ok: true, data: entry }
    }
    if (channel === 'forge:rerun') return rerun(req as { requestId: string; checkId: string })
    return { ok: true, data: {} }
  })
}

function open(checks: RequestCheckView[], onopen = vi.fn()): void {
  render(PrsPanel, { requests: [request(checks)], onclose: vi.fn(), onopen })
}

async function expand(): Promise<void> {
  const row = document.querySelector('[data-pr-row]') as HTMLElement
  await fireEvent.click(within(row).getAllByRole('button')[0] as HTMLElement)
}

beforeEach(() => {
  logs = {}
  rerun = () => ({ ok: true, data: undefined })
  pullRequests.reset()
})
afterEach(cleanup)

it('opens a failed check at its first error, marking that line', async () => {
  logs['2'] = { lines: lines(100, 60), firstErrorIndex: 60, truncated: false, totalLines: 100 }
  const invoke = arc()
  open([check({ id: '2', name: 'lint', state: 'failed' })])
  await expand()
  await fireEvent.click(screen.getByRole('button', { name: 'View log of lint' }))
  await screen.findByText('Error: boom')
  expect(invoke).toHaveBeenCalledWith('forge:log', { checkId: '2', full: false })
  const marked = document.querySelector('[data-log-marked]') as HTMLElement
  expect(marked.textContent).toBe('Error: boom')
  // The window starts near the error, not at the top of the log.
  expect(screen.queryByText('line 0')).toBeNull()
  expect(document.querySelector('[data-check-log-view]')?.textContent).toContain('lint')
  expect(document.querySelector('[data-pr-list], [data-prs-list]')).toBeNull()
})

it('scrolls to the end when the tail has no error', async () => {
  logs['2'] = { lines: lines(200, null), firstErrorIndex: null, truncated: false, totalLines: 200 }
  arc()
  open([check({ id: '2', state: 'failed' })])
  await expand()
  await fireEvent.click(screen.getByRole('button', { name: /View log of/ }))
  await screen.findByText('line 199')
  expect(screen.queryByText('line 0')).toBeNull()
  expect(document.querySelector('[data-log-marked]')).toBeNull()
})

it('shows the last 500 lines and the whole log after Show full log', async () => {
  logs['2'] = { lines: lines(500, 20), firstErrorIndex: 20, truncated: true, totalLines: 1200 }
  logs['2:full'] = {
    lines: lines(1200, 720),
    firstErrorIndex: 720,
    truncated: false,
    totalLines: 1200
  }
  const invoke = arc()
  open([check({ id: '2', state: 'failed' })])
  await expand()
  await fireEvent.click(screen.getByRole('button', { name: /View log of/ }))
  await screen.findByText('Showing the last 500 of 1200 lines')
  await fireEvent.click(screen.getByRole('button', { name: 'Show full log' }))
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith('forge:log', { checkId: '2', full: true })
  )
  await waitFor(() => expect(screen.queryByText(/Showing the last/)).toBeNull())
  await waitFor(() =>
    expect(document.querySelector('[data-log-marked]')?.textContent).toBe('Error: boom')
  )
  expect(screen.queryByText('line 0')).toBeNull()
})

it('says "Log not available in Arc" with the Open link', async () => {
  const onopen = vi.fn()
  arc()
  open([check({ id: '9', name: 'external', state: 'failed', hasLog: false })], onopen)
  await expand()
  await fireEvent.click(screen.getByRole('button', { name: 'View log of external' }))
  await screen.findByText('Log not available in Arc')
  await fireEvent.click(screen.getByRole('button', { name: 'Open on GitHub' }))
  expect(onopen).toHaveBeenCalledWith('https://github.com/acme/api/actions/runs/9')
})

it('goes back to the list with Back', async () => {
  logs['2'] = { lines: lines(5, 1), firstErrorIndex: 1, truncated: false, totalLines: 5 }
  arc()
  open([check({ id: '2', state: 'failed' })])
  await expand()
  await fireEvent.click(screen.getByRole('button', { name: /View log of/ }))
  await screen.findByText('Error: boom')
  await fireEvent.click(screen.getByRole('button', { name: 'Back to checks' }))
  expect(document.querySelector('[data-check-log-view]')).toBeNull()
  expect(document.querySelector('[data-pr-row]')).toBeTruthy()
})

it('reruns the failed checks, disabling the button while the call runs', async () => {
  let release: () => void = () => {}
  rerun = () => new Promise((resolve) => (release = () => resolve({ ok: true, data: undefined })))
  const invoke = arc()
  open([check({ id: '1', state: 'failed' }), check({ id: '2', state: 'failed' })])
  await expand()
  const button = screen.getByRole('button', { name: 'Rerun failed checks' })
  await fireEvent.click(button)
  expect(invoke).toHaveBeenCalledWith('forge:rerun', { requestId: 'r1', checkId: 'failed' })
  expect(button.getAttribute('aria-busy')).toBe('true')
  release()
  await waitFor(() => expect(button.getAttribute('aria-busy')).not.toBe('true'))
})

it('reruns one failed check and offers no Rerun on a passed one', async () => {
  const invoke = arc()
  open([check({ id: '1', name: 'build' }), check({ id: '2', name: 'lint', state: 'failed' })])
  await expand()
  expect(screen.queryByRole('button', { name: 'Rerun build' })).toBeNull()
  await fireEvent.click(screen.getByRole('button', { name: 'Rerun lint' }))
  expect(invoke).toHaveBeenCalledWith('forge:rerun', { requestId: 'r1', checkId: '2' })
})

it('shows the host message on the row when a rerun is refused', async () => {
  rerun = () => ({
    ok: false,
    error: { code: 'FORGE_REJECTED', details: { reason: 'Must have admin rights to rerun.' } }
  })
  arc()
  open([check({ id: '2', name: 'lint', state: 'failed' })])
  await expand()
  await fireEvent.click(screen.getByRole('button', { name: 'Rerun lint' }))
  const row = document.querySelector('[data-check-row]') as HTMLElement
  await waitFor(() =>
    expect(row.querySelector('[data-rerun-error]')?.textContent).toBe(
      'Must have admin rights to rerun.'
    )
  )
  expect(row.getAttribute('data-state')).toBe('failed')
})

it('labels the check-rerun event', () => {
  expect(eventStyle('check-rerun')?.label).toBe('Checks rerun')
})

it('returns focus to the opener on Back so Escape still closes the panel', async () => {
  logs['2'] = { lines: lines(5, 1), firstErrorIndex: 1, truncated: false, totalLines: 5 }
  arc()
  const onclose = vi.fn()
  render(PrsPanel, {
    requests: [request([check({ id: '2', name: 'lint', state: 'failed' })])],
    onclose,
    onopen: vi.fn()
  })
  await expand()
  await fireEvent.click(screen.getByRole('button', { name: 'View log of lint' }))
  await screen.findByText('Error: boom')
  const back = screen.getByRole('button', { name: 'Back to checks' })
  expect(document.activeElement).toBe(back)
  await fireEvent.click(back)
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'View log of lint' }))
  )
  await fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' })
  expect(onclose).toHaveBeenCalledTimes(1)
})
