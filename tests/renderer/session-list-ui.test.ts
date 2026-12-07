import { tick } from 'svelte'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte'
import GroupSidebar from '../../src/renderer/src/lib/components/shell/GroupSidebar.svelte'
import { groups } from '../../src/renderer/src/lib/stores/groups.svelte'
import SessionRow from '../../src/renderer/src/lib/components/sessions/SessionRow.svelte'
import SessionsTab from '../../src/renderer/src/lib/components/sessions/SessionsTab.svelte'
import Conversation from '../../src/renderer/src/lib/components/sessions/Conversation.svelte'
import { sessionsList } from '../../src/renderer/src/lib/stores/sessions-list.svelte'
import { activeSession } from '../../src/renderer/src/lib/stores/active-session.svelte'
import { ui } from '../../src/renderer/src/lib/stores/ui.svelte'
import type {
  SessionListStatus,
  SessionMessage,
  SessionSummary
} from '../../src/shared/types/session'
import { mockArc } from './helpers'

const summary = (
  id: string,
  lastActiveAt: number,
  listStatus: SessionListStatus = 'idle'
): SessionSummary => ({
  id,
  groupId: 'g1',
  name: `Session ${id}`,
  lastActiveAt,
  status: listStatus === 'stopped' ? 'stopped' : 'active',
  listStatus,
  attentionCount: 0,
  skipApprovals: false
})

const message = (id: number): SessionMessage => ({
  id,
  sessionId: 's1',
  role: 'user',
  content: `m${id}`,
  state: 'complete',
  planId: null,
  createdAt: id,
  updatedAt: id
})

beforeEach(() => {
  sessionsList.byGroup = {}
  sessionsList.failedChecksGroups = []
  activeSession.close()
  ui.selectedGroupId = 'g1'
  mockArc(() => ({ ok: true, data: [] }))
})
afterEach(cleanup)

it.each([
  ['working', 'Working', 'text-accent'],
  ['needs-attention', 'Needs attention', 'text-attention'],
  ['idle', 'Idle', 'text-text-muted'],
  ['stopped', 'Stopped', 'text-text-faint']
] as const)('row shows the word and tone for %s', (status, word, tone) => {
  render(SessionRow, { session: summary('a', Date.now(), status), onopen: () => {} })
  const el = screen.getByText(word)
  expect(el.classList.contains(tone)).toBe(true)
})

it('row menu opens, moves with arrows, closes with Escape and returns focus to the trigger', async () => {
  render(SessionRow, { session: summary('a', 1), onopen: () => {} })
  const trigger = screen.getByRole('button', { name: 'Session options' })
  await fireEvent.click(trigger)
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  const rename = screen.getByRole('menuitem', { name: 'Rename' })
  const del = screen.getByRole('menuitem', { name: 'Delete Session' })
  await waitFor(() => expect(document.activeElement).toBe(rename))
  await fireEvent.keyDown(rename, { key: 'ArrowDown' })
  expect(document.activeElement).toBe(del)
  await fireEvent.keyDown(del, { key: 'Escape' })
  expect(screen.queryByRole('menu')).toBeNull()
  expect(document.activeElement).toBe(trigger)
})

it('choosing Rename parks focus on the trigger and calls onrename', async () => {
  const calls: string[] = []
  render(SessionRow, {
    session: summary('a', 1),
    onopen: () => {},
    onrename: (id: string) => calls.push(id)
  })
  const trigger = screen.getByRole('button', { name: 'Session options' })
  await fireEvent.click(trigger)
  await fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
  expect(calls).toEqual(['a'])
  expect(document.activeElement).toBe(trigger)
})

it('delete dialog states the consequences and confirm calls sessions:delete and removes the row', async () => {
  sessionsList.byGroup = { g1: [summary('a', 2), summary('b', 1)] }
  const invoke = mockArc((channel) =>
    channel === 'sessions:delete'
      ? { ok: true, data: undefined }
      : { ok: true, data: sessionsList.for('g1') }
  )
  render(SessionsTab, { showBanner: false })
  await fireEvent.click(screen.getAllByRole('button', { name: 'Session options' })[0]!)
  await fireEvent.click(screen.getByRole('menuitem', { name: 'Delete Session' }))
  const text = screen.getByRole('dialog').textContent?.replace(/\s+/g, ' ') ?? ''
  expect(text).toContain('Its branches are kept in your repositories')
  expect(text).toContain('unmerged worker working copies will be removed')
  await fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('sessions:delete', { sessionId: 'a' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(sessionsList.for('g1').some((s) => s.id === 'a')).toBe(false)
  expect(screen.queryByText('Session a')).toBeNull()
})

it('deleting the open session returns to the list', async () => {
  const { default: Dialog } =
    await import('../../src/renderer/src/lib/components/sessions/DeleteSessionDialog.svelte')
  sessionsList.byGroup = { g1: [summary('s1', 1)] }
  activeSession.sessionId = 's1'
  mockArc(() => ({ ok: true, data: undefined }))
  render(Dialog, { session: { id: 's1', name: 'x' }, onclose: () => {} })
  await fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
  await waitFor(() => expect(activeSession.sessionId).toBeNull())
})

it('Rename from the row calls sessions:rename and updates the row', async () => {
  sessionsList.byGroup = { g1: [summary('a', 1)] }
  const invoke = mockArc((channel, req) =>
    channel === 'sessions:rename'
      ? { ok: true, data: { ...summary('a', 1), name: (req as { name: string }).name } }
      : { ok: true, data: sessionsList.for('g1') }
  )
  render(SessionsTab, { showBanner: false })
  await fireEvent.click(screen.getByRole('button', { name: 'Session options' }))
  await fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
  const input = screen.getByLabelText('Session name') as HTMLInputElement
  await fireEvent.input(input, { target: { value: 'Fresh name' } })
  await fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith('sessions:rename', { sessionId: 'a', name: 'Fresh name' })
  )
  await waitFor(() => expect(sessionsList.for('g1')[0]!.name).toBe('Fresh name'))
})

it('a session:summary push upserts the row and re-sorts newest first', () => {
  sessionsList.byGroup = { g1: [summary('a', 30), summary('b', 20), summary('c', 10)] }
  sessionsList.applySummary({ groupId: 'g1', summary: summary('c', 40, 'working') })
  expect(sessionsList.for('g1').map((s) => s.id)).toEqual(['c', 'a', 'b'])
  expect(sessionsList.for('g1')[0]!.listStatus).toBe('working')
  sessionsList.applySummary({ groupId: 'g1', summary: summary('n', 25) })
  expect(sessionsList.for('g1').map((s) => s.id)).toEqual(['c', 'a', 'n', 'b'])
})

it('Load earlier appears for a full snapshot, pages with the smallest id and prepends', async () => {
  const first = Array.from({ length: 100 }, (_, i) => message(101 + i))
  const older = Array.from({ length: 5 }, (_, i) => message(96 + i))
  const invoke = mockArc(() => ({ ok: true, data: older }))
  activeSession.setSnapshot({
    header: {
      id: 's1',
      groupId: 'g1',
      name: 'x',
      mode: 'plan_first',
      workerLimit: 3,
      workers: { mode: 'auto' },
      brainModel: 'sonnet',
      autoApprove: false,
      skipApprovals: false,
      allowRules: [],
      status: 'active',
      createdAt: 1,
      lastActiveAt: 1,
      branches: []
    },
    messages: first,
    events: [],
    workers: [],
    plan: null,
    attention: [],
    knowledgeSuggestions: [],
    brainState: 'idle',
    changedFileCount: 0,
    seq: 0
  })
  render(Conversation)
  await tick()
  await fireEvent.click(screen.getByRole('button', { name: 'Load earlier' }))
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith('sessions:page-messages', {
      sessionId: 's1',
      beforeId: 101,
      limit: 100
    })
  )
  await waitFor(() => expect(activeSession.messages[0]!.id).toBe(96))
  expect(activeSession.messages).toHaveLength(105)
  expect(screen.queryByRole('button', { name: 'Load earlier' })).toBeNull()
})

it('shows the Skipping approvals marker only on the skipping row', () => {
  render(SessionRow, {
    session: { ...summary('a', 1), skipApprovals: true },
    onopen: () => {}
  })
  expect(screen.getByRole('img', { name: 'Skipping approvals' })).toBeTruthy()
  cleanup()
  render(SessionRow, { session: summary('b', 1), onopen: () => {} })
  expect(screen.queryByRole('img', { name: 'Skipping approvals' })).toBeNull()
})

it('row shows a red dot named "Checks failed" only when the summary says so', () => {
  render(SessionRow, {
    session: { ...summary('a', 1), failedChecks: true },
    onopen: () => {}
  })
  expect(screen.getByRole('img', { name: 'Checks failed' })).toBeTruthy()
  cleanup()
  render(SessionRow, { session: summary('b', 1), onopen: () => {} })
  expect(screen.queryByRole('img', { name: 'Checks failed' })).toBeNull()
})

it('the group reports a failed check from the summary, loaded or not', async () => {
  mockArc((channel) =>
    channel === 'sessions:attention-summary'
      ? { ok: true, data: { byGroup: {}, failedChecksGroups: ['g1'] } }
      : { ok: true, data: [] }
  )
  expect(sessionsList.byGroup).toEqual({})
  await sessionsList.loadAttention()
  expect(sessionsList.hasFailedChecks('g1')).toBe(true)
  expect(sessionsList.hasFailedChecks('g2')).toBe(false)
  expect(sessionsList.hasFailedChecks('unknown')).toBe(false)
})

it('a session summary whose failed-checks flag changes refetches the summary', async () => {
  const invoke = mockArc(() => ({
    ok: true,
    data: { byGroup: {}, failedChecksGroups: ['g2'] }
  }))
  sessionsList.applySummary({ groupId: 'g2', summary: summary('a', 1) })
  expect(invoke).not.toHaveBeenCalled()
  sessionsList.applySummary({ groupId: 'g2', summary: { ...summary('a', 1), failedChecks: true } })
  await waitFor(() => expect(sessionsList.hasFailedChecks('g2')).toBe(true))
})

it('the sidebar shows a red dot beside the group, apart from the amber attention dot', () => {
  groups.list = [
    { id: 'g1', name: 'Alpha', createdAt: 1, updatedAt: 1 },
    { id: 'g2', name: 'Beta', createdAt: 2, updatedAt: 2 }
  ]
  sessionsList.failedChecksGroups = ['g1']
  sessionsList.attentionByGroup = { g1: 1 }
  render(GroupSidebar)
  const alpha = screen.getByRole('button', { name: /Alpha/ })
  const beta = screen.getByRole('button', { name: /Beta/ })
  expect(alpha.querySelector('[data-failed-checks-dot]')?.getAttribute('aria-label')).toBe(
    'Checks failed'
  )
  expect(alpha.querySelector('[data-attention-dot]')).toBeTruthy()
  expect(beta.querySelector('[data-failed-checks-dot]')).toBeNull()
  sessionsList.attentionByGroup = {}
})
