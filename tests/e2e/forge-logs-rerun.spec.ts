// @spec: 017-pull-requests-and-ci
// @regression
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import { git } from './sessions-rig'
import type { Rig } from './sessions-rig'
import { closeReview, launchReviewRig, openReview, repoGroup, spawnAndMerge } from './review-rig'

// A failed check's log and the rerun buttons (spec 017, 2.4 and 2.5) against the fake gh. One Arc run, tests in
// order. The 1,200-line log is built here (GitHub's own shape: a timestamp before every line) and written over
// the scenario's job-log.txt; its first error is line 1,000, inside the last 500 lines the view starts with.
// "In view" is measured on the real layout: the marked row's box against the log scroller's box.
test.describe.configure({ mode: 'serial' })
test.setTimeout(180_000)

const FIXTURES = resolve('tests/e2e/fixtures')
const TOTAL_LINES = 1200
const ERROR_LINE = 1000
const scratch: string[] = []
let rig: Rig
let scenarioDir = ''
let sessionId = ''

function switchScenario(name: string): void {
  cpSync(join(FIXTURES, 'gh-scenarios', name), scenarioDir, { recursive: true })
}

function writeLongLog(): void {
  const lines: string[] = []
  for (let n = 1; n <= TOTAL_LINES; n++) {
    const stamp = `2026-12-06T04:${String(Math.floor(n / 60) % 60).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}.0000000Z`
    const text =
      n === ERROR_LINE ? `##[error]assertion broke in step ${n}` : `step output line ${n}`
    lines.push(`${stamp} ${text}`)
  }
  writeFileSync(join(scenarioDir, 'job-log.txt'), lines.join('\n') + '\n')
}

/** Makes the outside check (`preview`, a link that is no GitHub job) fail too. */
function failOutsideCheck(): void {
  const file = join(scenarioDir, 'pr-checks.json')
  const checks = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>[]
  for (const c of checks) {
    if (c['name'] === 'preview') {
      c['bucket'] = 'fail'
      c['state'] = 'FAILURE'
    }
  }
  writeFileSync(file, JSON.stringify(checks))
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

const prsChip = (page: Page): Locator => page.locator('[data-prs-chip]')
const panel = (page: Page): Locator => page.locator('[data-prs-panel]')
const checkRow = (page: Page, name: string): Locator =>
  panel(page).locator('[data-check-row]', { hasText: name })

async function openPanel(page: Page): Promise<void> {
  await prsChip(page).click()
  await expect(panel(page)).toBeVisible()
  const row = panel(page).locator('[data-pr-row] button[aria-expanded]').first()
  if ((await row.getAttribute('aria-expanded')) === 'false') await row.click()
}

async function closePanel(page: Page): Promise<void> {
  await page.keyboard.press('Escape')
  await expect(panel(page)).toHaveCount(0)
}

test.beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), 'arc-forge-logs-'))
  scratch.push(root)
  scenarioDir = join(root, 'scenario')
  mkdirSync(scenarioDir)
  switchScenario('log')
  writeLongLog()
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

test('2.4: a failed check opens its log with the first error line in view', async () => {
  const { page } = rig
  await openReview(page)
  const api = repoGroup(page, 'api')
  await api.getByRole('button', { name: 'Push branch' }).click()
  await page
    .getByRole('dialog', { name: 'Push branch' })
    .getByRole('button', { name: 'Push', exact: true })
    .click()
  await expect(api.locator('[data-pr-tag]')).toHaveText(/^PR #412/, { timeout: 30_000 })
  await refresh()
  await closeReview(page)
  await expect(prsChip(page)).toHaveAttribute('data-state', 'failed')

  await openPanel(page)
  await checkRow(page, 'build').getByRole('button', { name: 'View log of build' }).click()
  const view = panel(page).locator('[data-check-log-view]')
  await expect(view).toBeVisible()
  const marked = view.locator('[data-log-marked]')
  await expect(marked).toHaveText(`##[error]assertion broke in step ${ERROR_LINE}`)
  const scroller = view.locator('[data-terminal-log]')
  await expect
    .poll(async () => {
      const [m, s] = [await marked.boundingBox(), await scroller.boundingBox()]
      if (!m || !s) return false
      return m.y >= s.y && m.y + m.height <= s.y + s.height
    })
    .toBe(true)
  await page.screenshot({ path: 'docs/screenshots/017-pull-requests-check-log.png' })
})

test('2.4: a 1,200-line log shows 500 lines, and all of them after Show full log', async () => {
  const { page } = rig
  const view = panel(page).locator('[data-check-log-view]')
  const scroller = view.locator('[data-terminal-log]')
  await expect(view.locator('[data-log-truncated]')).toHaveText(
    /Showing the last 500 of 1200 lines/
  )
  // The scroll height is 18px per row: 500 rows in the tail, 1,200 in the whole log.
  await expect.poll(() => scroller.evaluate((el) => el.scrollHeight)).toBe(500 * 18)
  await scroller.evaluate((el) => (el.scrollTop = 0))
  await expect(view.locator('[data-terminal-line]').first()).toHaveText('step output line 701')

  await view.getByRole('button', { name: 'Show full log' }).click()
  await expect(view.locator('[data-log-truncated]')).toHaveCount(0)
  await expect.poll(() => scroller.evaluate((el) => el.scrollHeight)).toBe(TOTAL_LINES * 18)
  await expect(view.locator('[data-log-marked]')).toHaveText(
    `##[error]assertion broke in step ${ERROR_LINE}`
  )
  await scroller.evaluate((el) => (el.scrollTop = 0))
  await expect(view.locator('[data-terminal-line]').first()).toHaveText('step output line 1')
  await scroller.evaluate((el) => (el.scrollTop = el.scrollHeight))
  await expect(view.locator('[data-terminal-line]').last()).toHaveText(
    `step output line ${TOTAL_LINES}`
  )
  await view.getByRole('button', { name: 'Back to checks' }).click()
  await closePanel(page)
})

test('2.4: an outside check says "Log not available in Arc" and keeps its Open link', async () => {
  const { page } = rig
  failOutsideCheck()
  await refresh()
  await openPanel(page)
  await expect(checkRow(page, 'preview').locator('[data-check-state]')).toHaveText('Failed')
  await checkRow(page, 'preview').getByRole('button', { name: 'View log of preview' }).click()
  const view = panel(page).locator('[data-check-log-view]')
  await expect(view.locator('[data-log-unavailable]')).toHaveText('Log not available in Arc')
  await expect(view.locator('[data-check-open]')).toHaveText('Open on GitHub')
  await view.getByRole('button', { name: 'Back to checks' }).click()
  await closePanel(page)
})

test('2.5: the host refuses a rerun: its message shows and the check stays Failed', async () => {
  const { page } = rig
  switchScenario('rerun-refused')
  await refresh()
  await openPanel(page)
  await expect(checkRow(page, 'build').locator('[data-check-state]')).toHaveText('Failed')
  await checkRow(page, 'build').getByRole('button', { name: 'Rerun build' }).click()
  await expect(checkRow(page, 'build').locator('[data-rerun-error]')).toContainText(
    'This workflow is already running'
  )
  await expect(checkRow(page, 'build').locator('[data-check-state]')).toHaveText('Failed')
  await expect(prsChip(page)).toHaveAttribute('data-state', 'failed')
  await closePanel(page)
})

test('2.5: Rerun failed checks turns both checks to Running and the chip amber', async () => {
  const { page } = rig
  switchScenario('rerun-ok')
  await refresh()
  await openPanel(page)
  await expect(checkRow(page, 'build').locator('[data-check-state]')).toHaveText('Failed')
  await expect(checkRow(page, 'test').locator('[data-check-state]')).toHaveText('Failed')
  await panel(page).getByRole('button', { name: 'Rerun failed checks' }).click()
  await expect(checkRow(page, 'build').locator('[data-check-state]')).toHaveText('Running')
  await expect(checkRow(page, 'test').locator('[data-check-state]')).toHaveText('Running')
  await expect(prsChip(page)).toHaveAttribute('data-state', 'running')
  await expect(prsChip(page).locator('[data-prs-dot]')).toHaveClass(/bg-attention/)
  await closePanel(page)
})
