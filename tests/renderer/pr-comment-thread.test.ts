import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte'
import NoteThread from '../../src/renderer/src/lib/components/review/NoteThread.svelte'
import ReviewScreen from '../../src/renderer/src/lib/components/review/ReviewScreen.svelte'
import { activeSession } from '../../src/renderer/src/lib/stores/active-session.svelte'
import { review } from '../../src/renderer/src/lib/stores/review.svelte'
import type { ReviewFileDiff, ReviewPrComment } from '../../src/shared/types/review'
import { mockArc } from './helpers'

const prComment = (over: Partial<ReviewPrComment> & { id: string }): ReviewPrComment => ({
  requestId: 'r1',
  projectId: 'api',
  host: 'github',
  tag: 'PR #412',
  author: 'Sam',
  isOwn: false,
  body: 'Use a constant here.',
  path: 'a.ts',
  side: 'new',
  line: 2,
  createdAt: Date.now() - 3_600_000,
  status: 'new',
  editedSinceSent: false,
  changedSince: false,
  lineGone: false,
  ...over
})

beforeEach(() => {
  localStorage.clear()
  review.reset()
  activeSession.close()
})
afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
})

it('the pr-comment variant shows author, "on PR #412", the badges and Send to brain, nothing else', () => {
  render(NoteThread, {
    prComments: [prComment({ id: 'a', status: 'sent', editedSinceSent: true, changedSince: true })]
  })
  const el = document.querySelector('[data-pr-comment]') as HTMLElement
  expect(el.querySelector('[data-comment-author]')?.textContent).toBe('Sam')
  expect(el.querySelector('[data-comment-on]')?.textContent).toBe('on PR #412')
  expect(el.querySelector('[data-comment-sent]')).toBeTruthy()
  expect(el.querySelector('[data-comment-edited]')?.textContent).toBe('Edited since sent')
  expect(el.querySelector('[data-comment-changed]')?.textContent).toBe('Changed since this comment')
  expect(screen.getByRole('button', { name: 'Send comment from Sam to brain' })).toBeTruthy()
  for (const name of ['Reply', 'Resolve', 'Edit', 'Delete']) {
    expect(screen.queryByRole('button', { name })).toBeNull()
  }
})

it('says "on MR !7" for GitLab and hides Send to brain on the user\'s own comment', () => {
  render(NoteThread, {
    prComments: [prComment({ id: 'a', host: 'gitlab', tag: 'MR !7', isOwn: true, status: 'seen' })]
  })
  expect(document.querySelector('[data-comment-on]')?.textContent).toBe('on MR !7')
  expect(screen.queryByRole('button')).toBeNull()
})

it('renders the body as plain text', () => {
  render(NoteThread, {
    prComments: [prComment({ id: 'a', body: '<b>bold</b> [x](http://x.test)' })]
  })
  const body = document.querySelector('[data-comment-body]') as HTMLElement
  expect(body.querySelector('b, a')).toBeNull()
  expect(body.textContent).toBe('<b>bold</b> [x](http://x.test)')
})

const diff: ReviewFileDiff = {
  kind: 'text',
  hunks: [
    {
      oldStart: 1,
      oldLines: 1,
      newStart: 1,
      newLines: 2,
      header: '@@ -1,1 +1,2 @@',
      lines: [
        { kind: 'ctx', oldNo: 1, newNo: 1, text: 'keep' },
        { kind: 'add', newNo: 2, text: 'new line' }
      ]
    }
  ]
}

it('in the diff: sits under its line, sends by id, and a line-gone comment is at the top of the file', async () => {
  const invoke = mockArc((channel) => {
    if (channel === 'review:get') {
      return {
        ok: true,
        data: {
          sessionId: 's1',
          workers: [],
          notes: [],
          prComments: [
            prComment({ id: 'here', body: 'Under line 2' }),
            prComment({ id: 'gone', body: 'Line vanished', line: 99, lineGone: true })
          ],
          repos: [
            {
              projectId: 'api',
              projectName: 'api',
              branch: 'arc/s',
              push: { state: 'never' },
              uncommitted: { state: 'ok', files: [] },
              files: [
                {
                  path: 'a.ts',
                  status: 'M',
                  added: 1,
                  removed: 0,
                  binary: false,
                  large: false,
                  workers: [],
                  reviewed: false,
                  changedSinceReviewed: false
                }
              ]
            }
          ]
        }
      }
    }
    if (channel === 'review:file') return { ok: true, data: diff }
    if (channel === 'forge:send-comments') return { ok: true, data: { messageId: 7 } }
    if (channel === 'sessions:page-messages') {
      return { ok: true, data: [{ id: 7, sessionId: 's1', role: 'user', content: 'c' }] }
    }
    return { ok: true, data: undefined }
  })
  const add = vi.spyOn(activeSession, 'addUserMessage').mockImplementation(() => {})
  await review.openReview('s1')
  render(ReviewScreen, { onback: vi.fn() })
  await fireEvent.click(screen.getByRole('option', { name: /a\.ts/ }))
  await waitFor(() => expect(document.querySelector('[data-note-slot="new:2"]')).toBeTruthy())
  const slot = document.querySelector('[data-note-slot="new:2"]') as HTMLElement
  expect(slot.textContent).toContain('Under line 2')
  const top = document.querySelector('[data-loose-pr-comments]') as HTMLElement
  expect(top.textContent).toContain('Line vanished')
  expect(top.textContent).not.toContain('Under line 2')
  await fireEvent.click(
    slot.querySelector('button[aria-label="Send comment from Sam to brain"]') as HTMLElement
  )
  await waitFor(() => expect(add).toHaveBeenCalled())
  expect(invoke).toHaveBeenCalledWith('forge:send-comments', {
    sessionId: 's1',
    requestId: 'r1',
    commentIds: ['here']
  })
  await waitFor(() =>
    expect(document.querySelector('[data-note-slot="new:2"] [data-comment-sent]')).toBeTruthy()
  )
})
