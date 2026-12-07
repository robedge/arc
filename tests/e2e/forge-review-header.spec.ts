// @spec: 017-pull-requests-and-ci
// @regression
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import { git } from './sessions-rig'
import type { Rig } from './sessions-rig'
import { launchReviewRig, openReview, repoGroup, spawnAndMerge } from './review-rig'

// One Arc run for the whole file: the tests build on each other, in this order.
test.describe.configure({ mode: 'serial' })
test.setTimeout(120_000)

const FIXTURES = resolve('tests/e2e/fixtures')

let rig: Rig
const scratch: string[] = []
let scenarioDir = ''
let ghLog = ''

/** Rewrites the fake gh's scenario (it is read again on every call). */
function setAuth(auth: 'signed-in' | 'signed-out'): void {
  const file = join(scenarioDir, 'scenario.json')
  const scenario = JSON.parse(
    readFileSync(join(FIXTURES, 'gh-scenarios', 'found', 'scenario.json'), 'utf8')
  )
  writeFileSync(file, JSON.stringify({ ...scenario, auth }))
}

/** Points a repository's `origin` at `url` while pushes still go to a temporary bare repository. */
function fakeRemote(repo: string, url: string): void {
  const root = mkdtempSync(join(tmpdir(), 'arc-forge-remote-'))
  scratch.push(root)
  const bare = join(root, 'remote.git')
  git(root, 'init', '--bare', '-b', 'dev', bare)
  git(repo, 'remote', 'add', 'origin', url)
  git(repo, 'config', `url.${bare}.insteadOf`, url)
}

test.beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), 'arc-forge-fake-'))
  scratch.push(root)
  scenarioDir = join(root, 'scenario')
  mkdirSync(scenarioDir)
  cpSync(join(FIXTURES, 'gh-scenarios', 'found'), scenarioDir, { recursive: true })
  ghLog = join(root, 'gh.log')
  setAuth('signed-out')
  rig = await launchReviewRig({
    HARNESS_GH_BIN: join(FIXTURES, 'fake-gh.mjs'),
    FAKE_GH_SCENARIO: scenarioDir,
    FAKE_GH_LOG: ghLog
  })
  fakeRemote(rig.repos['api']!, 'https://github.com/arc-test/api.git')
  fakeRemote(rig.repos['web']!, 'https://git.example.com/arc-test/web.git')
  await spawnAndMerge(rig)
})
test.afterAll(async () => {
  await rig?.dispose()
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true })
})

const banner = (page: Page): Locator => repoGroup(page, 'api').locator('[data-forge-banner]')
const prTag = (page: Page, repo: string): Locator => repoGroup(page, repo).locator('[data-pr-tag]')

test('2.2: signed out of GitHub, the group shows the sign-in command; a repo on another host shows only Push branch', async () => {
  const { page } = rig
  await openReview(page)
  await expect(banner(page)).toContainText('Sign in to GitHub to open pull requests')
  await expect(banner(page).locator('[data-forge-command]')).toHaveText('gh auth login')
  await expect(banner(page).getByRole('button', { name: 'Check again' })).toBeVisible()
  await page.screenshot({ path: 'docs/screenshots/017-pull-requests-sign-in-banner.png' })

  const web = repoGroup(page, 'web')
  await expect(web.getByRole('button', { name: 'Push branch' })).toBeVisible()
  await expect(web.locator('[data-forge-banner]')).toHaveCount(0)
  await expect(web.locator('[data-pr-tag]')).toHaveCount(0)
})

test('2.2: after signing in, Check again clears the banner and shows the next state', async () => {
  const { page } = rig
  setAuth('signed-in')
  await banner(page).getByRole('button', { name: 'Check again' }).click()
  await expect(banner(page)).toHaveCount(0)
  // Nothing was pushed yet, so there is no request to show.
  await expect(prTag(page, 'api')).toHaveCount(0)
  await expect(repoGroup(page, 'api').getByRole('button', { name: 'Push branch' })).toBeVisible()
})

test('2.1: a pushed branch with an open pull request shows PR #412 and clicking it opens the stored address', async () => {
  const { page, app } = rig
  await openReview(page)
  const api = repoGroup(page, 'api')
  await api.getByRole('button', { name: 'Push branch' }).click()
  await page
    .getByRole('dialog', { name: 'Push branch' })
    .getByRole('button', { name: 'Push', exact: true })
    .click()
  await expect(api.locator('[data-push-tag]')).toHaveText(/^Pushed /, { timeout: 30_000 })

  const tag = prTag(page, 'api')
  await expect(tag).toHaveText('PR #412 · Fix order sync retries', { timeout: 30_000 })
  await tag.click()
  await expect
    .poll(() =>
      app.evaluate(() =>
        (
          globalThis as unknown as { __e2e: { getShellCalls(): { kind: string; url?: string }[] } }
        ).__e2e.getShellCalls()
      )
    )
    .toContainEqual({ kind: 'openUrl', url: 'https://github.com/arc-test/api/pull/412' })
})

test('2.1: a repository on an unsupported host shows only Push branch, even after pushing', async () => {
  const { page } = rig
  await openReview(page)
  const web = repoGroup(page, 'web')
  await web.getByRole('button', { name: 'Push branch' }).click()
  await page
    .getByRole('dialog', { name: 'Push branch' })
    .getByRole('button', { name: 'Push', exact: true })
    .click()
  await expect(web.locator('[data-push-tag]')).toHaveText(/^Pushed /, { timeout: 30_000 })
  await expect(web.getByRole('button', { name: 'Push branch' })).toBeVisible()
  await expect(web.locator('[data-forge-banner]')).toHaveCount(0)
  await expect(web.locator('[data-pr-tag]')).toHaveCount(0)
  // Only the supported repository was ever looked up.
  const calls = readFileSync(ghLog, 'utf8')
  expect(calls).toContain('arc-test/api')
  expect(calls).not.toContain('git.example.com')
})
