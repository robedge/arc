import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte'
import PrsChip from '../../src/renderer/src/lib/components/sessions/PrsChip.svelte'
import type { SessionPrs } from '../../src/shared/types/session'

afterEach(cleanup)

const prs = (state: SessionPrs['state'], count = 2): SessionPrs => ({
  count,
  state,
  newComments: 0
})

it('renders nothing without requests or without the field', () => {
  render(PrsChip, { prs: prs('passed', 0), onclick: vi.fn() })
  expect(document.querySelector('[data-prs-chip]')).toBeNull()
  cleanup()
  render(PrsChip, { prs: undefined, onclick: vi.fn() })
  expect(document.querySelector('[data-prs-chip]')).toBeNull()
})

it('shows "PRs · N" and opens the panel on click', async () => {
  const onclick = vi.fn()
  render(PrsChip, { prs: prs('running', 3), onclick })
  const chip = document.querySelector('[data-prs-chip]') as HTMLElement
  expect(chip.textContent?.replace(/\s+/g, ' ').trim()).toBe('PRs · 3')
  expect(chip.getAttribute('aria-haspopup')).toBe('dialog')
  await fireEvent.click(chip)
  expect(onclick).toHaveBeenCalledOnce()
})

it.each([
  ['passed', 'bg-success', 'check', 'checks passed'],
  ['running', 'bg-attention', 'more', 'checks running'],
  ['failed', 'bg-danger', 'error', 'checks failed'],
  ['none', 'bg-text-muted', 'minus', 'no checks']
] as const)('%s: dot colour, shape and name', (state, dotClass, icon, word) => {
  render(PrsChip, { prs: prs(state), onclick: vi.fn() })
  const chip = document.querySelector('[data-prs-chip]') as HTMLElement
  expect(chip.getAttribute('data-state')).toBe(state)
  expect(chip.querySelector('[data-prs-dot]')?.classList.contains(dotClass)).toBe(true)
  // The colour is never the only signal: a shape and an accessible name say the same thing.
  expect(chip.querySelector(`[data-icon="${icon}"]`)).toBeTruthy()
  expect(screen.getByRole('button', { name: `Pull requests, 2, ${word}` })).toBeTruthy()
})

it('the header shows the chip from header.prs and opens the panel with the stored requests', async () => {
  const { default: SessionHeader } =
    await import('../../src/renderer/src/lib/components/sessions/SessionHeader.svelte')
  const { pullRequests } = await import('../../src/renderer/src/lib/stores/pull-requests.svelte')
  const { mockArc } = await import('./helpers')
  mockArc(() => ({ ok: true, data: [] }))
  pullRequests.reset()
  pullRequests.apply({
    sessionId: 's1',
    requests: [
      {
        id: 'r1',
        host: 'github',
        repo: 'acme/api',
        number: 412,
        title: 'Fix it',
        url: 'https://github.com/acme/api/pull/412',
        state: 'open',
        targetBranch: 'dev',
        checks: [],
        noJobs: false,
        refreshedAt: null
      }
    ]
  })
  const header = {
    id: 's1',
    name: 'S',
    status: 'active',
    mode: 'auto',
    workerLimit: 2,
    brainModel: { provider: 'claude', model: 'm' },
    workers: { mode: 'auto' },
    autoApprove: false,
    skipApprovals: false,
    allowRules: [],
    lastActiveAt: 1,
    branches: [],
    prs: { count: 1, state: 'running', newComments: 0 }
  } as never
  render(SessionHeader, { header, groupName: 'Team', onback: vi.fn() })
  expect(screen.queryByRole('dialog', { name: 'Pull requests' })).toBeNull()
  await fireEvent.click(document.querySelector('[data-prs-chip]') as HTMLElement)
  const dialog = screen.getByRole('dialog', { name: 'Pull requests' })
  expect(dialog.textContent).toContain('PR #412')
  pullRequests.reset()
})
