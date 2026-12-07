// @spec: 017-pull-requests-and-ci
// @regression
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import { git } from './sessions-rig'
import type { Rig } from './sessions-rig'
import {
  closeReview,
  fileRow,
  launchReviewRig,
  openReview,
  reopenSession,
  repoGroup,
  sessionBranch,
  spawnAndMerge
} from './review-rig'

// Reviewers' comments (spec 017, 2.7 and 2.8) against the fake gh. One Arc run, tests in order. The `comments`
// scenario holds four comments on PR #412: a line comment by reviewer-sam on src/queue.ts line 2, a general
// comment and a review text by reviewer-ann, and a general comment by the viewer (`fake-user`), so the panel
// says "4 comments · 3 new". The `comment-edited` scenario is the same with the line comment edited.
test.describe.configure({ mode: 'serial' })
test.setTimeout(180_000)

const FIXTURES = resolve('tests/e2e/fixtures')
const scratch: string[] = []
let rig: Rig
let scenarioDir = ''
let sessionId = ''

function switchScenario(name: string): void {
  cpSync(join(FIXTURES, 'gh-scenarios', name), scenarioDir, { recursive: true })
}

function setAuth(auth: 'signed-in' | 'offline'): void {
  const file = join(scenarioDir, 'scenario.json')
  const scenario = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  writeFileSync(file, JSON.stringify({ ...scenario, auth }))
}

/** A reviewer comment left on the host while Arc is closed. */
function addIssueComment(): void {
  const file = join(scenarioDir, 'api-issue-comments.json')
  const list = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>[]
  list.push({
    id: 5006,
    user: { login: 'reviewer-lee', type: 'User' },
    body: 'One more thing: please squash the commits.',
    created_at: '2026-12-05T11:00:00Z',
    updated_at: '2026-12-05T11:00:00Z',
    html_url: 'https://github.com/arc-test/api/pull/412#issuecomment-5006'
  })
  writeFileSync(file, JSON.stringify(list))
}

function fakeRemote(repo: string, url: string): void {
  const root = mkdtempSync(join(tmpdir(), 'arc-forge-remote-'))
  scratch.push(root)
  const bare = join(root, 'remote.git')
  git(root, 'init', '--bare', '-b', 'dev', bare)
  git(repo, 'remote', 'add', 'origin', url)
  git(repo, 'config', `url.${bare}.insteadOf`, url)
}

async function refresh(): Promise<void> {
  await rig.app.evaluate(
    (_, id) =>
      (
        globalThis as unknown as { __e2e: { refreshRequests(id: string): Promise<void> } }
      ).__e2e.refreshRequests(id),
    sessionId
  )
}

async function forceUnfocused(): Promise<void> {
  await rig.app.evaluate(() => {
    ;(globalThis as unknown as { __e2e: { forceUnfocused: boolean } }).__e2e.forceUnfocused = true
  })
}

async function commentNotices(): Promise<string[]> {
  const all = await rig.app.evaluate(
    () =>
      (
        globalThis as unknown as {
          __e2e: { notifications: { title: string; body: string; key: string }[] }
        }
      ).__e2e.notifications
  )
  return all.map((n) => n.body).filter((body) => /comment/.test(body))
}

/** The checked-out folder of the session branch: a worktree, or the repository itself. */
function sessionFolder(repo: string): string {
  const branch = sessionBranch(repo)
  const blocks = git(repo, 'worktree', 'list', '--porcelain').trim().split('\n\n')
  for (const block of blocks) {
    if (block.includes(`branch refs/heads/${branch}`)) {
      return block.split('\n')[0]!.replace(/^worktree /, '')
    }
  }
  throw new Error(`session branch ${branch} is not checked out anywhere`)
}

const chip = (page: Page): Locator => page.locator('[data-prs-chip]')
const panel = (page: Page): Locator => page.locator('[data-prs-panel]')
const summary = (page: Page): Locator => panel(page).locator('[data-pr-comments-summary]')
const comment = (page: Page, text: string): Locator =>
  panel(page).locator('[data-pr-comment]', { hasText: text })
const sentMessages = (page: Page): Locator =>
  page.locator('[data-message-role="user"]', { hasText: 'Review comments on' })

async function openPanel(page: Page): Promise<void> {
  await chip(page).click()
  await expect(panel(page)).toBeVisible()
  const row = panel(page).locator('[data-pr-row] button[aria-expanded]').first()
  if ((await row.getAttribute('aria-expanded')) === 'false') await row.click()
}

async function closePanel(page: Page): Promise<void> {
  await page.keyboard.press('Escape')
  await expect(panel(page)).toHaveCount(0)
}

/** Opens src/queue.ts in the review and gives back the comment slot under its line 2. */
async function openQueueLine2(page: Page): Promise<Locator> {
  await openReview(page)
  await fileRow(page, 'api', 'src/queue.ts').click()
  const slot = page.locator('[data-note-slot="new:2"]')
  await expect(slot.locator('[data-pr-comment]')).toBeVisible()
  return slot
}

test.beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), 'arc-forge-comments-'))
  scratch.push(root)
  scenarioDir = join(root, 'scenario')
  mkdirSync(scenarioDir)
  switchScenario('comments')
  rig = await launchReviewRig({
    HARNESS_GH_BIN: join(FIXTURES, 'fake-gh.mjs'),
    FAKE_GH_SCENARIO: scenarioDir,
    FAKE_GH_LOG: join(root, 'gh.log')
  })
  fakeRemote(rig.repos['api']!, 'https://github.com/arc-test/api.git')
  await spawnAndMerge(rig)
  const groups = await rig.page.evaluate(() => window.arc.invoke('groups:list', {}))
  if (!groups.ok) throw new Error('groups:list failed')
  const list = await rig.page.evaluate(
    (id) => window.arc.invoke('sessions:list', { groupId: id }),
    groups.data[0]!.id
  )
  if (!list.ok) throw new Error('sessions:list failed')
  sessionId = list.data[0]!.id
})
test.afterAll(async () => {
  await rig?.dispose()
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true })
})

test('2.7: the panel says "4 comments · 3 new", the chip has a comment marker, the own comment is listed but not new', async () => {
  const { page } = rig
  await forceUnfocused()
  await openReview(page)
  const api = repoGroup(page, 'api')
  await api.getByRole('button', { name: 'Push branch' }).click()
  await page
    .getByRole('dialog', { name: 'Push branch' })
    .getByRole('button', { name: 'Push', exact: true })
    .click()
  await expect(api.locator('[data-push-tag]')).toHaveText(/^Pushed /, { timeout: 30_000 })
  await expect(api.locator('[data-pr-tag]')).toHaveText(/^PR #412/, { timeout: 30_000 })
  await refresh()
  await closeReview(page)

  await expect(chip(page).locator('[data-prs-comment-marker]')).toHaveText('3')
  await expect(chip(page)).toHaveAttribute('aria-label', /3 new comments/)
  await openPanel(page)
  await expect(panel(page).locator('[data-pr-comment-count]')).toHaveText('4 comments · 3 new')
  await expect(summary(page)).toHaveText('4 comments · 3 new')
  await expect(panel(page).locator('[data-pr-comment]')).toHaveCount(4)

  const line = comment(page, 'Guard against a full queue here.')
  await expect(line.locator('[data-comment-author]')).toHaveText('reviewer-sam')
  await expect(line.locator('[data-comment-where]')).toHaveText('src/queue.ts:2')
  await expect(line.locator('[data-comment-new]')).toBeVisible()

  const own = comment(page, 'I will fix this after lunch.')
  await expect(own).toHaveAttribute('data-own', '')
  await expect(own.locator('[data-comment-author]')).toHaveText('fake-user')
  await expect(own.locator('[data-comment-new]')).toHaveCount(0)
  await expect(own.getByRole('button', { name: /to brain/ })).toHaveCount(0)
  await closePanel(page)
})

test('2.7: with Arc unfocused each of the three new comments raised one notification naming the repository, the request and the reviewer', async () => {
  const sent = await commentNotices()
  expect(sent).toHaveLength(3)
  expect(sent.filter((b) => b === 'api PR #412: new comment from reviewer-sam')).toHaveLength(1)
  expect(sent.filter((b) => b === 'api PR #412: new comment from reviewer-ann')).toHaveLength(2)
  // Reading again announces nothing, and the own comment never did.
  await refresh()
  expect(await commentNotices()).toHaveLength(3)
  expect(sent.join('\n')).not.toContain('fake-user')
})

test('2.7: the line comment shows under its line in the review with the reviewer and "on PR #412"', async () => {
  const { page } = rig
  const slot = await openQueueLine2(page)
  const thread = slot.locator('[data-pr-comment]')
  await expect(thread.locator('[data-comment-author]')).toHaveText('reviewer-sam')
  await expect(thread.locator('[data-comment-on]')).toHaveText('on PR #412')
  await expect(thread.locator('[data-comment-body]')).toHaveText('Guard against a full queue here.')
  await expect(thread.locator('[data-comment-changed]')).toHaveCount(0)
  // It sits directly under line 2 of the file.
  await expect(page.locator('[data-note-slot]')).toHaveCount(1)
  await slot.scrollIntoViewIfNeeded()
  await page.screenshot({ path: 'docs/screenshots/017-pull-requests-diff-comment.png' })
})

test('2.7: a commit changing that line makes the comment show "Changed since this comment"', async () => {
  const { page, repos } = rig
  await closeReview(page)
  const folder = sessionFolder(repos['api']!)
  writeFileSync(
    join(folder, 'src', 'queue.ts'),
    readFileSync(join(folder, 'src', 'queue.ts'), 'utf8').replace(
      'export function push(x) {',
      'export function push(x, limit = 100) {'
    )
  )
  git(folder, 'add', 'src/queue.ts')
  git(folder, 'commit', '-m', 'Guard the queue')

  const slot = await openQueueLine2(page)
  await expect(slot.locator('[data-comment-changed]')).toHaveText('Changed since this comment')
  await closeReview(page)
})

test('2.7: Send new comments to brain puts one message with all three in the conversation and marks them Sent', async () => {
  const { page } = rig
  await openPanel(page)
  await panel(page).getByRole('button', { name: 'Send new comments to brain' }).click()
  // The panel closes and the conversation is in front.
  await expect(panel(page)).toHaveCount(0)

  const message = sentMessages(page)
  await expect(message).toHaveCount(1)
  const text = (await message.locator('p').first().textContent()) ?? ''
  expect(text).toContain('Review comments on api PR #412 (3):')
  expect(text).toContain('reviewer-sam · src/queue.ts · line 2')
  expect(text).toContain('Guard against a full queue here.')
  expect(text).toContain('Looks good once the tests pass.')
  expect(text).toContain('A few small notes inline.')
  // The user's own comment is not part of it.
  expect(text).not.toContain('I will fix this after lunch.')
  const event = page.locator('[data-event-log] [data-event-kind="comments-sent"]')
  await expect(event).toHaveCount(1)

  await openPanel(page)
  await expect(summary(page)).toHaveText('4 comments')
  await expect(panel(page).locator('[data-comment-sent]')).toHaveCount(3)
  await expect(panel(page).locator('[data-comment-new]')).toHaveCount(0)
  await expect(panel(page).getByRole('button', { name: 'Send new comments to brain' })).toHaveCount(
    0
  )
  await expect(chip(page).locator('[data-prs-comment-marker]')).toHaveCount(0)
  await closePanel(page)
})

test('2.7: after the reviewer edits the sent line comment on the host, it shows "Edited since sent"', async () => {
  const { page } = rig
  switchScenario('comment-edited')
  await refresh()
  await openPanel(page)
  const line = comment(page, 'Guard against a full queue here, and add a test for it.')
  await expect(line.locator('[data-comment-edited]')).toHaveText('Edited since sent')
  await expect(line.locator('[data-comment-sent]')).toBeVisible()
  // Only that comment was edited.
  await expect(panel(page).locator('[data-comment-edited]')).toHaveCount(1)
  await closePanel(page)

  const slot = await openQueueLine2(page)
  await expect(slot.locator('[data-comment-edited]')).toHaveText('Edited since sent')
  await closeReview(page)
})

test('2.8: quit and relaunch shows a comment left while Arc was closed as new, and announces it once', async () => {
  // While the host cannot be reached every read fails, so only stored comments can be on screen.
  addIssueComment()
  setAuth('offline')
  await rig.relaunch()
  const { page } = rig
  await reopenSession(page)
  await openPanel(page)
  await expect(summary(page)).toHaveText('4 comments')
  await expect(panel(page).locator('[data-comment-sent]')).toHaveCount(3)
  await closePanel(page)

  setAuth('signed-in')
  await forceUnfocused()
  await refresh()
  await expect(chip(page).locator('[data-prs-comment-marker]')).toHaveText('1')
  await openPanel(page)
  await expect(summary(page)).toHaveText('5 comments · 1 new')
  const added = comment(page, 'please squash the commits')
  await expect(added.locator('[data-comment-author]')).toHaveText('reviewer-lee')
  await expect(added.locator('[data-comment-new]')).toBeVisible()
  await expect(panel(page).locator('[data-comment-sent]')).toHaveCount(3)
  await closePanel(page)

  // The three older comments were not announced again; the new one was, once.
  expect(await commentNotices()).toEqual(['api PR #412: new comment from reviewer-lee'])
  await refresh()
  expect(await commentNotices()).toHaveLength(1)
})
