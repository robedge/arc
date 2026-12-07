// @spec: 017-pull-requests-and-ci
// @regression
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import {
  createGroupWithProjects,
  git,
  launchRig,
  readFakeLog,
  startSession,
  workerCard
} from './sessions-rig'
import type { Rig } from './sessions-rig'
import { closeReview, openReview, repoGroup } from './review-rig'

// Send to brain on a failed check (spec 017, 2.6) with a Plan-first fake Claude brain and the fake gh. One Arc
// run, tests in order: the session's first worker is approved and merged, the branch is pushed and the fake
// reports a failed build; Send to brain puts one message in the conversation; the brain answers with a plan and
// no worker starts until it is approved; the merged fix makes the review offer Push branch again, and pushing
// makes the request's checks run.
test.describe.configure({ mode: 'serial' })
test.setTimeout(180_000)

const FIXTURES = resolve('tests/e2e/fixtures')
const scratch: string[] = []
let rig: Rig
let scenarioDir = ''
let sessionId = ''

const ERROR_LINES = [
  'AssertionError: retry queue gave up after 1 attempt, expected 3',
  '    at src/queue.test.ts:42',
  '##[error]Process completed with exit code 1.'
]

function switchScenario(name: string): void {
  cpSync(join(FIXTURES, 'gh-scenarios', name), scenarioDir, { recursive: true })
}

/** The failed build's log, GitHub's shape (a timestamp before every line); the first error is its fifth line. */
function writeBuildLog(): void {
  const lines = [
    'Run npm test',
    '> api@1.0.0 test',
    '> vitest run',
    'RUN  v2.1.0',
    `##[error]${ERROR_LINES[0]}`,
    ERROR_LINES[1],
    ERROR_LINES[2]
  ]
  const stamped = lines.map((l, i) => `2026-12-06T04:19:0${i}.0000000Z ${l}`)
  writeFileSync(join(scenarioDir, 'job-log.txt'), stamped.join('\n') + '\n')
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

const chip = (page: Page): Locator => page.locator('[data-prs-chip]')
const panel = (page: Page): Locator => page.locator('[data-prs-panel]')
const checkRow = (page: Page, name: string): Locator =>
  panel(page).locator('[data-check-row]', { hasText: name })
const sentMessages = (page: Page): Locator =>
  page.locator('[data-message-role="user"]', { hasText: 'Failed check:' })

async function openPanel(page: Page): Promise<void> {
  await chip(page).click()
  await expect(panel(page)).toBeVisible()
  const row = panel(page).locator('[data-pr-row] button[aria-expanded]').first()
  if ((await row.getAttribute('aria-expanded')) === 'false') await row.click()
}

async function pushApi(page: Page): Promise<void> {
  const api = repoGroup(page, 'api')
  await api.getByRole('button', { name: 'Push branch' }).click()
  await page
    .getByRole('dialog', { name: 'Push branch' })
    .getByRole('button', { name: 'Push', exact: true })
    .click()
  await expect(api.locator('[data-push-tag]')).toHaveText(/^Pushed /, { timeout: 30_000 })
}

/** Whether the middle of a message is inside the conversation's scrolling area (a long message may not fit whole). */
async function inView(message: Locator): Promise<boolean> {
  return message.evaluate((el) => {
    let scroller: HTMLElement | null = el.parentElement
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) {
      scroller = scroller.parentElement
    }
    if (!scroller) return false
    const [m, s] = [el.getBoundingClientRect(), scroller.getBoundingClientRect()]
    const middle = m.top + m.height / 2
    return middle >= s.top && middle <= s.bottom
  })
}

/** Scrolls the conversation to its top; says whether it has anything to scroll. */
async function scrollConversationToTop(page: Page): Promise<boolean> {
  return page
    .locator('[data-message-role]')
    .first()
    .evaluate((el) => {
      let scroller: HTMLElement | null = el.parentElement
      while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) {
        scroller = scroller.parentElement
      }
      if (!scroller) return false
      scroller.scrollTop = 0
      return scroller.scrollHeight > scroller.clientHeight
    })
}

test.beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), 'arc-forge-send-'))
  scratch.push(root)
  scenarioDir = join(root, 'scenario')
  mkdirSync(scenarioDir)
  switchScenario('log')
  writeBuildLog()
  rig = await launchRig({
    scenario: 'forge-send-check',
    repos: [{ name: 'api' }],
    env: {
      HARNESS_GH_BIN: join(FIXTURES, 'fake-gh.mjs'),
      FAKE_GH_SCENARIO: scenarioDir,
      FAKE_GH_LOG: join(root, 'gh.log')
    }
  })
  const api = rig.repos['api']!
  fakeRemote(api, 'https://github.com/arc-test/api.git')
  await createGroupWithProjects(rig, 'Storefront', [api])
  await startSession(rig.page, { request: 'Fix order sync', mode: 'Plan-first' })
  const { page } = rig
  await page.locator('[data-plan-card="proposed"]').getByRole('button', { name: 'Approve' }).click()
  await expect(workerCard(page, 'api-core')).toHaveAttribute('data-worker-card', 'merged', {
    timeout: 60_000
  })
  const groups = await page.evaluate(() => window.arc.invoke('groups:list', {}))
  if (!groups.ok) throw new Error('groups:list failed')
  const list = await page.evaluate(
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

test('2.6: Send to brain puts one message with the repo, PR #412, the check and the error lines in a fence', async () => {
  const { page } = rig
  await openReview(page)
  await pushApi(page)
  await expect(repoGroup(page, 'api').locator('[data-pr-tag]')).toHaveText(/^PR #412/, {
    timeout: 30_000
  })
  await refresh()
  await closeReview(page)
  await expect(chip(page)).toHaveAttribute('data-state', 'failed')

  await openPanel(page)
  await expect(checkRow(page, 'build').locator('[data-check-state]')).toHaveText('Failed')
  await expect(
    checkRow(page, 'lint').getByRole('button', { name: 'Send lint to brain' })
  ).toHaveCount(0)
  // The conversation is scrolled to the top, away from where the sent message will land.
  expect(await scrollConversationToTop(page)).toBe(true)
  await checkRow(page, 'build').getByRole('button', { name: 'Send build to brain' }).click()
  // The panel closes and the conversation is in front.
  await expect(panel(page)).toHaveCount(0)

  const message = sentMessages(page)
  await expect(message).toHaveCount(1)
  // The brain's answer is held back by the script, so this is the moment the message was scrolled to.
  await expect.poll(() => inView(message)).toBe(true)
  await page.screenshot({ path: 'docs/screenshots/017-pull-requests-send-to-brain.png' })
  const text = (await message.locator('p').first().textContent()) ?? ''
  expect(text).toContain('Failed check: api · PR #412')
  expect(text).toContain('Check: build')
  const open = text.indexOf('```text')
  const close = text.lastIndexOf('```')
  expect(open).toBeGreaterThan(-1)
  expect(close).toBeGreaterThan(open + 7)
  const fenced = text.slice(open, close)
  expect(fenced).toContain('Check: build')
  for (const line of ERROR_LINES) expect(fenced).toContain(line)
  // The host's own text is never repeated outside the fence.
  expect(text.slice(0, open)).not.toContain('Check: build')
  const event = page.locator('[data-event-log] [data-event-kind="check-sent"]')
  await expect(event).toHaveCount(1)
  await expect(event).toContainText('build')

  // The brain was sent exactly one failed-check message.
  const stdin = readFakeLog(rig).filter(
    (r) => 'stdin' in r && JSON.stringify(r['stdin']).includes('Failed check:')
  )
  expect(stdin).toHaveLength(1)
})

test('2.6: the brain answers with a plan and no worker starts before Approve', async () => {
  const { page } = rig
  const plan = page.locator('[data-plan-card="proposed"]')
  await expect(plan).toBeVisible()
  await expect(plan.locator('[data-plan-worker]')).toHaveCount(1)
  await expect(plan.locator('[data-plan-worker]')).toContainText('api-fix')
  // Only the first worker exists.
  await expect(page.locator('[data-worker-card]')).toHaveCount(1)
  await expect(page.getByText('Notes follow.')).toBeVisible()
})

test('2.6: after Approve the fix is merged, the review shows Push branch again, and pushing turns the chip amber', async () => {
  const { page } = rig
  await page.locator('[data-plan-card="proposed"]').getByRole('button', { name: 'Approve' }).click()
  await expect(workerCard(page, 'api-fix')).toHaveAttribute('data-worker-card', 'merged', {
    timeout: 60_000
  })
  await expect(page.getByText('The fix is merged.')).toBeVisible()
  await openReview(page)
  const api = repoGroup(page, 'api')
  await expect(api.getByRole('button', { name: 'Push branch' })).toBeVisible()

  // The host runs the checks again once the branch is pushed.
  switchScenario('checks-running')
  await pushApi(page)
  await closeReview(page)
  // No forced read: the refresh after Push branch is what shows it.
  await expect(chip(page)).toHaveAttribute('data-state', 'running')
  await expect(chip(page).locator('[data-prs-dot]')).toHaveClass(/bg-attention/)
  await openPanel(page)
  await expect(checkRow(page, 'build').locator('[data-check-state]')).toHaveText('Running')
  await page.keyboard.press('Escape')
})
