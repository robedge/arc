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

// Spec 017, 2.8 and the "all checks passed" notification of 2.3, against the fake gh. The request's checks are
// running when the session is closed; while Arc is closed they finish and pass. On reopening the stored state
// shows first (the host cannot be reached), and the first read afterwards shows the new state and announces it.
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
  const row = panel(page).locator('[data-pr-row] button[aria-expanded]').first()
  if ((await row.getAttribute('aria-expanded')) === 'false') await row.click()
}

test.beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), 'arc-forge-resume-'))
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

test('2.8: a request with running checks is shown amber before the session is closed', async () => {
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
  await expect(chip(page)).toHaveAttribute('data-state', 'running')
})

test('2.8: after close and reopen the same request shows, and checks that finished meanwhile show their new state', async () => {
  // The checks pass while Arc is closed; until the host can be read the stored state is what shows.
  switchScenario('checks-passed')
  setAuth('offline')
  await rig.relaunch()
  const { page } = rig
  await reopenSession(page)
  await expect(chip(page)).toContainText('PRs · 1')
  await expect(chip(page)).toHaveAttribute('data-state', 'running')
  await openPanel(page)
  await expect(panel(page).locator('[data-pr-tag-text]')).toHaveText('PR #412')
  await expect(checkRow(page, 'build').locator('[data-check-state]')).toHaveText('Running')
  await page.keyboard.press('Escape')
  await expect(panel(page)).toHaveCount(0)

  // Back online: the first read shows what finished while closed.
  setAuth('signed-in')
  await forceUnfocused()
  await refresh()
  await expect(chip(page)).toHaveAttribute('data-state', 'passed')
  await expect(chip(page).locator('[data-prs-dot]')).toHaveClass(/bg-success/)
  await openPanel(page)
  await expect(panel(page).locator('[data-pr-tag-text]')).toHaveText('PR #412')
  await expect(checkRow(page, 'build').locator('[data-check-state]')).toHaveText('Passed')
  await page.keyboard.press('Escape')
})

test('2.3: with Arc unfocused, the finished checks raise one notification naming the repository, the request and "all checks passed"', async () => {
  const sent = await notices()
  expect(sent).toHaveLength(1)
  expect(sent[0]!.body).toBe('api PR #412: all checks passed')
  await refresh()
  expect(await notices()).toHaveLength(1)
})
