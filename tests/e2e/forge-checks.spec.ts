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
  launchReviewRig,
  openReview,
  reopenSession,
  repoGroup,
  spawnAndMerge
} from './review-rig'

// The session's requests and their checks (spec 017, 2.3 and 2.8) against the fake gh. One Arc run, tests in
// order: a found request whose checks run, then fail, then the request is merged. The fake's state is switched
// by copying scenario files over the working folder; reads are forced through the test-only
// `__e2e.refreshRequests` hook instead of waiting a real minute.
test.describe.configure({ mode: 'serial' })
test.setTimeout(180_000)

const FIXTURES = resolve('tests/e2e/fixtures')
const scratch: string[] = []
let rig: Rig
let scenarioDir = ''
let sessionId = ''

/** Replaces the fake gh's scenario files with those of a named scenario (it is read again on every call). */
function switchScenario(name: string): void {
  cpSync(join(FIXTURES, 'gh-scenarios', name), scenarioDir, { recursive: true })
}

function setAuth(auth: 'signed-in' | 'offline'): void {
  const file = join(scenarioDir, 'scenario.json')
  const scenario = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  writeFileSync(file, JSON.stringify({ ...scenario, auth }))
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

async function notices(): Promise<{ title: string; body: string; key: string }[]> {
  return rig.app.evaluate(
    () =>
      (
        globalThis as unknown as {
          __e2e: { notifications: { title: string; body: string; key: string }[] }
        }
      ).__e2e.notifications
  )
}

const chip = (page: Page): Locator => page.locator('[data-prs-chip]')
const panel = (page: Page): Locator => page.locator('[data-prs-panel]')
const checkRow = (page: Page, name: string): Locator =>
  panel(page).locator('[data-check-row]', { hasText: name })

async function openPanel(page: Page): Promise<void> {
  await chip(page).click()
  await expect(panel(page)).toBeVisible()
  // Rows start collapsed or open depending on state; make sure the checks are listed.
  const row = panel(page).locator('[data-pr-row] button[aria-expanded]').first()
  if ((await row.getAttribute('aria-expanded')) === 'false') await row.click()
}

async function closePanel(page: Page): Promise<void> {
  await page.keyboard.press('Escape')
  await expect(panel(page)).toHaveCount(0)
}

test.beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), 'arc-forge-checks-'))
  scratch.push(root)
  scenarioDir = join(root, 'scenario')
  mkdirSync(scenarioDir)
  switchScenario('checks-running')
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

test('2.3: a found request with running checks shows "PRs · 1" amber', async () => {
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
  await expect(chip(page)).toContainText('PRs · 1')
  await expect(chip(page)).toHaveAttribute('data-state', 'running')
  await expect(chip(page)).toHaveAttribute('aria-label', /checks running/)
  await expect(chip(page).locator('[data-prs-dot]')).toHaveClass(/bg-attention/)
  expect(await notices()).toEqual([])
})

test('2.3: after the fake moves to failed and a forced refresh, the chip is red and the panel lists the checks', async () => {
  const { page } = rig
  switchScenario('checks-failed')
  await refresh()
  await expect(chip(page)).toHaveAttribute('data-state', 'failed')
  await expect(chip(page)).toContainText('PRs · 1')
  await expect(chip(page).locator('[data-prs-dot]')).toHaveClass(/bg-danger/)

  await openPanel(page)
  await expect(panel(page).locator('[data-pr-row]')).toHaveCount(1)
  await expect(panel(page).locator('[data-pr-repo]')).toHaveText('arc-test/api')
  await expect(panel(page).locator('[data-pr-tag-text]')).toHaveText('PR #412')
  await expect(panel(page).locator('[data-pr-state]')).toHaveText('Open')
  await expect(checkRow(page, 'build').locator('[data-check-state]')).toHaveText('Failed')
  await expect(checkRow(page, 'lint').locator('[data-check-state]')).toHaveText('Passed')
  await expect(checkRow(page, 'preview').locator('[data-check-state]')).toHaveText('Passed')
  await page.screenshot({ path: 'docs/screenshots/017-pull-requests-checks-panel.png' })
  await closePanel(page)
})

test('2.3: the session row and its group show the red dot', async () => {
  const { page } = rig
  await page.getByRole('button', { name: 'Sessions', exact: true }).click()
  const row = page.locator('[data-session-row]').first()
  await expect(row.getByRole('img', { name: 'Checks failed' })).toBeVisible()
  await expect(
    page.getByRole('navigation', { name: 'Groups' }).getByRole('img', { name: 'Checks failed' })
  ).toBeVisible()
  await row.click()
  await expect(page.locator('[data-session-screen]')).toBeVisible()
})

test('2.8: with Arc unfocused, one notification says 1 check failed, and not again after a read or a relaunch', async () => {
  const sent = await notices()
  expect(sent).toHaveLength(1)
  expect(sent[0]!.body).toMatch(/PR #412: 1 check failed$/)
  await refresh()
  expect(await notices()).toHaveLength(1)
})

test('2.3: quit and relaunch shows the same panel before any read, and no second notification', async () => {
  // While the host cannot be reached every read fails, so only the stored state can be on screen.
  setAuth('offline')
  await rig.relaunch()
  const { page } = rig
  await reopenSession(page)
  await expect(chip(page)).toHaveAttribute('data-state', 'failed')
  await expect(chip(page)).toContainText('PRs · 1')
  await openPanel(page)
  await expect(checkRow(page, 'build').locator('[data-check-state]')).toHaveText('Failed')
  await expect(checkRow(page, 'lint').locator('[data-check-state]')).toHaveText('Passed')
  await expect(panel(page).locator('[data-pr-state]')).toHaveText('Open')
  await closePanel(page)

  // Back online with the same failed checks: the stored mark means nothing is said again.
  setAuth('signed-in')
  await forceUnfocused()
  await refresh()
  await expect(chip(page)).toHaveAttribute('data-state', 'failed')
  expect(await notices()).toEqual([])
})

test('2.3: once the request is merged the panel says Merged and the chip disappears', async () => {
  const { page } = rig
  await openPanel(page)
  switchScenario('merged')
  await refresh()
  await expect(panel(page).locator('[data-pr-state]')).toHaveText('Merged')
  await closePanel(page)
  await expect(chip(page)).toHaveCount(0)
  await page.getByRole('button', { name: 'Sessions', exact: true }).click()
  await expect(
    page.locator('[data-session-row]').first().getByRole('img', { name: 'Checks failed' })
  ).toHaveCount(0)
})
