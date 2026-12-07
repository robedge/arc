import { afterEach, beforeEach, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte'
import ReviewScreen from '../../src/renderer/src/lib/components/review/ReviewScreen.svelte'
import { eventStyle } from '../../src/renderer/src/lib/components/sessions/event-kinds'
import { review } from '../../src/renderer/src/lib/stores/review.svelte'
import { toasts } from '../../src/renderer/src/lib/stores/toasts.svelte'
import type { ReviewPush, ReviewRequest } from '../../src/shared/types/review'
import { mockArc } from './helpers'

let request: ReviewRequest | undefined
let invoke: ReturnType<typeof mockArc>

const push = (): ReviewPush => ({
  state: 'pushed',
  remote: 'origin',
  at: Date.now(),
  newerCommits: 0,
  ...(request ? { request } : {})
})

beforeEach(() => {
  review.reset()
  toasts.list = []
  request = undefined
  invoke = mockArc(async (channel) => {
    if (channel === 'review:get') {
      return {
        ok: true,
        data: {
          sessionId: 's1',
          workers: ['W1'],
          notes: [],
          repos: [
            {
              projectId: 'api',
              projectName: 'api',
              branch: 'arc/s',
              push: push(),
              files: [],
              uncommitted: { state: 'ok', files: [] }
            }
          ]
        }
      }
    }
    if (channel === 'forge:recheck-auth') {
      request = { status: 'ready', host: 'github' }
      return { ok: true, data: { host: 'github', auth: 'ok', signInCommand: 'gh auth login' } }
    }
    return { ok: true, data: {} }
  })
})
afterEach(cleanup)

async function show(): Promise<void> {
  await review.openReview('s1')
  render(ReviewScreen, { onback: () => {} })
  await screen.findByRole('button', { name: 'Push branch' })
}

it('shows only Push branch when the host is unsupported', async () => {
  request = { status: 'unsupported' }
  await show()
  expect(document.querySelector('[data-forge-banner]')).toBeNull()
  expect(document.querySelector('[data-pr-tag]')).toBeNull()
})

it('shows nothing extra for not-pushed and ready', async () => {
  for (const status of ['not-pushed', 'ready'] as const) {
    request = { status, host: 'github' }
    review.reset()
    await show()
    expect(document.querySelector('[data-forge-banner]')).toBeNull()
    expect(document.querySelector('[data-pr-tag]')).toBeNull()
    cleanup()
  }
})

it('shows the sign-in banner with the command, and Check again rechecks then reloads', async () => {
  request = {
    status: 'signed-out',
    host: 'github',
    reason: 'signed-out',
    message: 'Sign in to GitHub to open pull requests',
    command: 'gh auth login'
  }
  await show()
  const banner = document.querySelector('[data-forge-banner]') as HTMLElement
  expect(banner.textContent).toContain('Sign in to GitHub to open pull requests')
  expect(banner.querySelector('[data-forge-command]')?.className).toContain('font-mono')
  expect(banner.querySelector('[data-forge-command]')?.textContent?.trim()).toBe('gh auth login')
  await fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
  expect(invoke).toHaveBeenCalledWith('forge:recheck-auth', { host: 'github' })
  await waitFor(() => expect(document.querySelector('[data-forge-banner]')).toBeNull())
})

it('shows the open request as a link-style button that opens it by id', async () => {
  request = {
    status: 'open',
    host: 'github',
    request: { id: 'pr1', number: 412, title: 'Fix sync', url: 'https://x/412', state: 'open' }
  }
  await show()
  const tag = document.querySelector('[data-pr-tag]') as HTMLElement
  expect(tag.textContent).toBe('PR #412 · Fix sync')
  await fireEvent.click(tag)
  expect(invoke).toHaveBeenCalledWith('forge:open-external', { requestId: 'pr1' })
})

it('words a GitLab request as MR !n', async () => {
  request = {
    status: 'open',
    host: 'gitlab',
    request: { id: 'mr1', number: 7, title: 'Fix', url: 'https://x/7', state: 'draft' }
  }
  await show()
  expect(document.querySelector('[data-pr-tag]')?.textContent).toBe('MR !7 · Fix')
})

it('labels the pr-found event', () => {
  expect(eventStyle('pr-found')?.label).toBe('PR found')
})

it('labels the pr-opened event', () => {
  expect(eventStyle('pr-opened')?.label).toBe('PR opened')
})

it('offers Open pull request when ready and a keyboard-reachable reason when not pushed', async () => {
  request = { status: 'not-pushed', host: 'github' }
  await show()
  const wrap = document.querySelector('[data-pr-open="api"]') as HTMLElement
  const btn = wrap.querySelector('button') as HTMLButtonElement
  expect(btn.textContent?.trim()).toBe('Open pull request')
  expect(btn.getAttribute('aria-disabled')).toBe('true')
  expect(btn.disabled).toBe(false)
  expect(document.getElementById(btn.getAttribute('aria-describedby') ?? '')?.textContent).toBe(
    'Push the branch first'
  )
})

it('opens the dialog from a ready repo and reloads after Open', async () => {
  request = { status: 'ready', host: 'gitlab' }
  const inner = invoke.getMockImplementation() as (c: string, r: unknown) => Promise<unknown>
  invoke.mockImplementation(async (channel: string, req: unknown) => {
    if (channel === 'forge:branches') return { ok: true, data: ['main'] }
    if (channel === 'forge:draft-start') return { ok: true, data: { draftId: 'd1' } }
    if (channel === 'forge:create-preview') return { ok: true, data: { command: 'glab mr create' } }
    if (channel === 'forge:create') {
      request = {
        status: 'open',
        host: 'gitlab',
        request: { id: 'mr1', number: 9, title: 'T', url: 'https://x', state: 'open' }
      }
      return { ok: true, data: {} }
    }
    return inner(channel, req) as never
  })
  await show()
  await fireEvent.click(screen.getByRole('button', { name: 'Open merge request' }))
  const dialog = await screen.findByRole('dialog', { name: 'Open merge request' })
  await fireEvent.change(screen.getByLabelText('Into'), { target: { value: 'main' } })
  await fireEvent.input(screen.getByLabelText('Title'), { target: { value: 'T' } })
  await waitFor(() => expect(dialog.querySelector('[data-request-command]')).toBeTruthy())
  await fireEvent.click(screen.getByRole('button', { name: 'Open' }))
  await waitFor(() =>
    expect(document.querySelector('[data-pr-tag]')?.textContent).toBe('MR !9 · T')
  )
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(invoke).toHaveBeenCalledWith('forge:create', {
    sessionId: 's1',
    projectId: 'api',
    base: 'main',
    title: 'T',
    body: '',
    draft: false,
    confirm: true
  })
})
