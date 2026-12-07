import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte'
import OpenRequestDialog from '../../src/renderer/src/lib/components/review/OpenRequestDialog.svelte'
import type { AppError } from '../../src/shared/errors'
import { mockArc } from './helpers'

const template = { title: 'Fix order sync', body: '- Retry\n\nRelated: acme/web#3' }
type Preview = (base: string, title: string, draft: boolean) => Promise<string | null>
type Confirm = (f: {
  base: string
  title: string
  body: string
  draft: boolean
}) => Promise<AppError | null>
let onpreview: Mock<Preview>
let onconfirm: Mock<Confirm>
let oncancel: Mock<() => void>
let ondone: Mock<() => void>

beforeEach(() => {
  onpreview = vi.fn<Preview>(async (base) => `gh pr create --base ${base}`)
  onconfirm = vi.fn<Confirm>(async () => null)
  oncancel = vi.fn<() => void>()
  ondone = vi.fn<() => void>()
})
afterEach(cleanup)

function show(props: Record<string, unknown> = {}): void {
  render(OpenRequestDialog, {
    repoName: 'api',
    host: 'github',
    branches: ['dev', 'main'],
    baseBranch: 'dev',
    template,
    onpreview,
    onconfirm,
    oncancel,
    ondone,
    ...props
  })
}
const input = (label: string): HTMLInputElement => screen.getByLabelText(label) as HTMLInputElement

it('starts from the template with Into at the base and Draft unticked, and shows the command', async () => {
  show()
  expect(screen.getByRole('dialog', { name: 'Open pull request' })).toBeTruthy()
  expect(input('Into').value).toBe('dev')
  expect(input('Title').value).toBe('Fix order sync')
  expect(input('Description').value).toBe(template.body)
  expect(input('Draft').checked).toBe(false)
  await waitFor(() =>
    expect(document.querySelector('[data-request-command]')?.textContent).toBe(
      'gh pr create --base dev'
    )
  )
  expect(onpreview).toHaveBeenCalledWith('dev', 'Fix order sync', false)
})

it('words a GitLab dialog as a merge request', () => {
  show({ host: 'gitlab' })
  expect(screen.getByRole('dialog', { name: 'Open merge request' })).toBeTruthy()
})

it('starts Into empty and Open disabled when the base is not on the remote', async () => {
  show({ baseBranch: 'develop' })
  expect(input('Into').value).toBe('')
  expect(screen.getByRole('button', { name: 'Open' }).hasAttribute('disabled')).toBe(true)
  await fireEvent.change(input('Into'), { target: { value: 'main' } })
  expect(screen.getByRole('button', { name: 'Open' }).hasAttribute('disabled')).toBe(false)
})

it('opens with confirmed fields and closes on success', async () => {
  show()
  await fireEvent.input(input('Title'), { target: { value: 'Better title' } })
  await fireEvent.click(input('Draft'))
  await fireEvent.click(screen.getByRole('button', { name: 'Open' }))
  await waitFor(() => expect(ondone).toHaveBeenCalled())
  expect(onconfirm).toHaveBeenCalledWith({
    base: 'dev',
    title: 'Better title',
    body: template.body,
    draft: true
  })
})

it('shows the host text on a refusal and keeps what the user typed', async () => {
  onconfirm = vi.fn<Confirm>(async () => ({
    code: 'FORGE_REJECTED',
    details: { reason: 'a pull request already exists' }
  }))
  show({ onconfirm })
  await fireEvent.input(input('Title'), { target: { value: 'My title' } })
  await fireEvent.input(input('Description'), { target: { value: 'My text' } })
  await fireEvent.click(screen.getByRole('button', { name: 'Open' }))
  await waitFor(() =>
    expect(document.querySelector('[data-request-error]')?.textContent).toContain(
      'a pull request already exists'
    )
  )
  expect(ondone).not.toHaveBeenCalled()
  expect(input('Title').value).toBe('My title')
  expect(input('Description').value).toBe('My text')
  expect(screen.getByRole('button', { name: 'Open' }).hasAttribute('disabled')).toBe(false)
})

it('disables Open while submitting', async () => {
  let release: (e: AppError | null) => void = () => {}
  onconfirm = vi.fn<Confirm>(() => new Promise<AppError | null>((r) => (release = r)))
  show({ onconfirm })
  await fireEvent.click(screen.getByRole('button', { name: 'Open' }))
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Open' }).getAttribute('aria-busy')).toBe('true')
  )
  expect(screen.getByRole('button', { name: 'Open' }).hasAttribute('disabled')).toBe(true)
  release(null)
  await waitFor(() => expect(ondone).toHaveBeenCalled())
})

it('Cancel creates nothing', async () => {
  show()
  await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(oncancel).toHaveBeenCalled()
  expect(onconfirm).not.toHaveBeenCalled()
})

type Handler = (e: Record<string, unknown>) => void
let handlers: Record<string, Handler>
let invoke: ReturnType<typeof mockArc>

function drafting(startOk = true): void {
  handlers = {}
  invoke = mockArc(async (channel) =>
    channel === 'forge:draft-start'
      ? startOk
        ? { ok: true, data: { draftId: 'd1' } }
        : { ok: false, error: { code: 'SESSION_NOT_FOUND' } }
      : { ok: true, data: undefined }
  )
  ;(window.arc.on as unknown as Mock).mockImplementation((ev: string, cb: Handler) => {
    handlers[ev] = cb
    return () => delete handlers[ev]
  })
  show({
    template: undefined,
    draftFor: { sessionId: 's1', projectId: 'p1' }
  })
}
const draftStarted = (): Promise<void> =>
  waitFor(() => expect(invoke).toHaveBeenCalledWith('forge:draft-start', expect.anything()))
const chunk = (field: 'title' | 'body', text: string, draftId = 'd1'): void =>
  handlers['forge:draft-chunk']!({ draftId, field, text })

it('shows the drafting placeholders, fills fields from chunks and ignores other drafts', async () => {
  drafting()
  await draftStarted()
  expect(input('Title').placeholder).toBe('The brain is drafting…')
  expect(input('Description').placeholder).toBe('The brain is drafting…')
  await waitFor(() => expect(handlers['forge:draft-chunk']).toBeTruthy())
  await new Promise((r) => setTimeout(r, 0))
  chunk('title', 'Fix order')
  chunk('title', ' sync')
  chunk('body', 'Retries', 'other')
  chunk('body', '- Retry')
  await waitFor(() => expect(input('Title').value).toBe('Fix order sync'))
  expect(input('Description').value).toBe('- Retry')
  handlers['forge:draft-done']!({ draftId: 'd1', fallback: false })
  await waitFor(() => expect(input('Title').placeholder).toBe(''))
  expect(document.querySelector('[data-draft-note]')).toBeNull()
  await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(invoke).not.toHaveBeenCalledWith('forge:draft-cancel', expect.anything())
})

it('keeps what the user typed when later chunks arrive', async () => {
  drafting()
  await draftStarted()
  await new Promise((r) => setTimeout(r, 0))
  chunk('title', 'Drafted')
  await waitFor(() => expect(input('Title').value).toBe('Drafted'))
  await fireEvent.input(input('Title'), { target: { value: 'Mine' } })
  chunk('title', ' more')
  chunk('body', 'Drafted body')
  await waitFor(() => expect(input('Description').value).toBe('Drafted body'))
  expect(input('Title').value).toBe('Mine')
  expect(document.querySelector('[data-title-touched]')?.getAttribute('data-title-touched')).toBe(
    'true'
  )
})

it('fills untouched fields from the template on fallback and says so quietly', async () => {
  drafting()
  await draftStarted()
  await new Promise((r) => setTimeout(r, 0))
  await fireEvent.input(input('Description'), { target: { value: 'My text' } })
  handlers['forge:draft-done']!({ draftId: 'd1', fallback: true, ...template })
  await waitFor(() => expect(input('Title').value).toBe('Fix order sync'))
  expect(input('Description').value).toBe('My text')
  expect(document.querySelector('[data-draft-note]')?.textContent).toContain("couldn't draft")
  expect(screen.getByRole('button', { name: 'Open' }).hasAttribute('disabled')).toBe(false)
})

it('cancels a draft still running when the dialog closes', async () => {
  drafting()
  await draftStarted()
  await new Promise((r) => setTimeout(r, 0))
  cleanup()
  expect(invoke).toHaveBeenCalledWith('forge:draft-cancel', { draftId: 'd1' })
  expect(handlers['forge:draft-chunk']).toBeUndefined()
})
