import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte'
import PrsPanel from '../../src/renderer/src/lib/components/sessions/PrsPanel.svelte'
import PrsChip from '../../src/renderer/src/lib/components/sessions/PrsChip.svelte'
import { eventStyle } from '../../src/renderer/src/lib/components/sessions/event-kinds'
import { pullRequests } from '../../src/renderer/src/lib/stores/pull-requests.svelte'
import { activeSession } from '../../src/renderer/src/lib/stores/active-session.svelte'
import { mockArc } from './helpers'
import type { RequestCommentView, RequestView } from '../../src/shared/types/forge'

const comment = (over: Partial<RequestCommentView> & { id: string }): RequestCommentView => ({
  author: 'Sam',
  isOwn: false,
  body: 'Please cap the retries.',
  path: null,
  line: null,
  side: null,
  createdAt: Date.now() - 3_600_000,
  updatedAt: Date.now() - 3_600_000,
  status: 'new',
  editedSinceSent: false,
  ...over
})

const request = (comments: RequestCommentView[], newComments?: number): RequestView => ({
  id: 'r1',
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
  comments,
  newComments: newComments ?? comments.filter((c) => c.status === 'new' && !c.isOwn).length
})

const addUserMessage = vi.spyOn(activeSession, 'addUserMessage').mockImplementation(() => {})
let invoke: ReturnType<typeof mockArc>

function open(requests: RequestView[]): void {
  invoke = mockArc((channel) => {
    if (channel === 'forge:send-comments') return { ok: true, data: { messageId: 42 } }
    if (channel === 'sessions:page-messages') {
      return { ok: true, data: [{ id: 42, sessionId: 's1', role: 'user', content: 'Comments' }] }
    }
    return { ok: true, data: {} }
  })
  pullRequests.openPanel('s1')
  render(PrsPanel, { requests, onclose: vi.fn(), onopen: vi.fn() })
}

async function expand(): Promise<void> {
  await fireEvent.click(
    document.querySelector('[data-pr-row] button[aria-expanded]') as HTMLElement
  )
}

beforeEach(() => pullRequests.reset())
afterEach(() => {
  cleanup()
  addUserMessage.mockClear()
})

it('shows the count with the new ones, and lists author, time, text and file:line', async () => {
  open([
    request([
      comment({ id: 'a', path: 'api/src/queue.ts', line: 42, side: 'new' }),
      comment({ id: 'b', author: 'Priya', body: 'Looks good.', status: 'sent' }),
      comment({ id: 'c', author: 'Lee', status: 'new' })
    ])
  ])
  expect(document.querySelector('[data-pr-comment-count]')?.textContent).toBe('3 comments · 2 new')
  await expand()
  const items = [...document.querySelectorAll<HTMLElement>('[data-pr-comment]')]
  expect(items).toHaveLength(3)
  const first = items[0] as HTMLElement
  expect(first.querySelector('[data-comment-author]')?.textContent).toBe('Sam')
  expect(first.querySelector('[data-comment-time]')?.textContent).toBe('1 h ago')
  expect(first.querySelector('[data-comment-where]')?.textContent).toBe('api/src/queue.ts:42')
  expect(first.querySelector('[data-comment-body]')?.textContent).toBe('Please cap the retries.')
  expect((items[1] as HTMLElement).querySelector('[data-comment-where]')).toBeNull()
})

it("does not count the user's own comment as new and gives it no Send to brain", async () => {
  open([
    request([
      comment({ id: 'a', status: 'new' }),
      comment({ id: 'o', author: 'You', isOwn: true, status: 'seen' })
    ])
  ])
  expect(document.querySelector('[data-pr-comment-count]')?.textContent).toBe('2 comments · 1 new')
  await expand()
  const own = document.querySelector('[data-pr-comment][data-own]') as HTMLElement
  expect(within(own).queryByRole('button')).toBeNull()
  expect(screen.getAllByRole('button', { name: /^Send comment from/ })).toHaveLength(1)
})

it('Send new comments to brain sends no ids, closes the panel and reveals the message', async () => {
  open([request([comment({ id: 'a' }), comment({ id: 'b', status: 'sent' })])])
  await expand()
  await fireEvent.click(screen.getByRole('button', { name: 'Send new comments to brain' }))
  await waitFor(() => expect(pullRequests.panelSessionId).toBeNull())
  expect(invoke).toHaveBeenCalledWith('forge:send-comments', { sessionId: 's1', requestId: 'r1' })
  expect(pullRequests.revealMessageId).toBe(42)
  expect(addUserMessage).toHaveBeenCalledWith(expect.objectContaining({ id: 42 }))
})

it('hides Send new comments to brain when nothing is new', async () => {
  open([request([comment({ id: 'b', status: 'sent' })])])
  await expand()
  expect(screen.queryByRole('button', { name: 'Send new comments to brain' })).toBeNull()
})

it('per-comment Send to brain sends that id, also for one already sent', async () => {
  open([request([comment({ id: 'a' }), comment({ id: 'b', author: 'Lee', status: 'sent' })])])
  await expand()
  await fireEvent.click(screen.getByRole('button', { name: 'Send comment from Lee to brain' }))
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith('forge:send-comments', {
      sessionId: 's1',
      requestId: 'r1',
      commentIds: ['b']
    })
  )
})

it('shows the Sent and Edited since sent badges', async () => {
  open([
    request([
      comment({ id: 'a', status: 'sent' }),
      comment({ id: 'b', status: 'sent', editedSinceSent: true }),
      comment({ id: 'c' })
    ])
  ])
  await expand()
  const [a, b, c] = [...document.querySelectorAll<HTMLElement>('[data-pr-comment]')] as [
    HTMLElement,
    HTMLElement,
    HTMLElement
  ]
  expect(a.querySelector('[data-comment-sent]')).toBeTruthy()
  expect(a.querySelector('[data-comment-edited]')).toBeNull()
  expect(b.querySelector('[data-comment-edited]')?.textContent).toBe('Edited since sent')
  expect(c.querySelector('[data-comment-sent]')).toBeNull()
})

it('renders the body as plain text', async () => {
  open([
    request([comment({ id: 'a', body: '<img src=x onerror=alert(1)> [link](http://x.test)' })])
  ])
  await expand()
  const body = document.querySelector('[data-comment-body]') as HTMLElement
  expect(body.querySelector('img, a')).toBeNull()
  expect(body.textContent).toBe('<img src=x onerror=alert(1)> [link](http://x.test)')
})

it('the chip shows a comment marker only while comments are new', () => {
  const { unmount } = render(PrsChip, {
    prs: { count: 1, state: 'passed', newComments: 2 },
    onclick: vi.fn()
  })
  expect(document.querySelector('[data-prs-comment-marker]')).toBeTruthy()
  expect(screen.getByRole('button', { name: /2 new comments/ })).toBeTruthy()
  unmount()
  render(PrsChip, { prs: { count: 1, state: 'passed', newComments: 0 }, onclick: vi.fn() })
  expect(document.querySelector('[data-prs-comment-marker]')).toBeNull()
})

it('labels the comments-sent event', () => {
  expect(eventStyle('comments-sent')?.label).toBe('Comments sent to brain')
})
