// @spec: 017-pull-requests-and-ci
// @regression
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import { git } from './sessions-rig'
import type { Rig } from './sessions-rig'
import { launchReviewRig, openReview, repoGroup, spawnAndMerge } from './review-rig'

// The brain drafts the title and description of a pull request (spec 017, 2.2) against the fake Claude's
// `pr-draft` scenario. Two Arc runs, each serial: one where the draft streams, one where the fake never answers.
test.describe.configure({ mode: 'serial' })
test.setTimeout(120_000)

const FIXTURES = resolve('tests/e2e/fixtures')
const scratch: string[] = []
const DRAFT_PROCESS = 'You write pull request text'
const DRAFTED_TITLE = 'Rate limit POST /auth/login to 5 attempts per IP'

function fakeRemote(repo: string, url: string): void {
  const root = mkdtempSync(join(tmpdir(), 'arc-forge-remote-'))
  scratch.push(root)
  const bare = join(root, 'remote.git')
  git(root, 'init', '--bare', '-b', 'dev', bare)
  git(repo, 'remote', 'add', 'origin', url)
  git(repo, 'config', `url.${bare}.insteadOf`, url)
  git(repo, 'push', bare, 'dev:dev')
  git(repo, 'fetch', 'origin')
}

async function launch(draftEnv: Record<string, string>): Promise<Rig> {
  const root = mkdtempSync(join(tmpdir(), 'arc-forge-draft-'))
  scratch.push(root)
  for (const [cli, name] of [
    ['gh', 'create-ok'],
    ['glab', 'create-ok']
  ] as const) {
    mkdirSync(join(root, cli), { recursive: true })
    cpSync(join(FIXTURES, `${cli}-scenarios`, name), join(root, cli), { recursive: true })
  }
  const rig = await launchReviewRig({
    HARNESS_GH_BIN: join(FIXTURES, 'fake-gh.mjs'),
    FAKE_GH_SCENARIO: join(root, 'gh'),
    FAKE_GH_LOG: join(root, 'gh.log'),
    HARNESS_GLAB_BIN: join(FIXTURES, 'fake-glab.mjs'),
    FAKE_GLAB_SCENARIO: join(root, 'glab'),
    FAKE_GLAB_LOG: join(root, 'glab.log'),
    ...draftEnv
  })
  fakeRemote(rig.repos['api']!, 'https://github.com/arc-test/api.git')
  fakeRemote(rig.repos['web']!, 'git@gitlab.com:arc-test/web.git')
  await spawnAndMerge(rig)
  await openReview(rig.page)
  const group = repoGroup(rig.page, 'api')
  await group.getByRole('button', { name: 'Push branch' }).click()
  await rig.page
    .getByRole('dialog', { name: 'Push branch' })
    .getByRole('button', { name: 'Push', exact: true })
    .click()
  await expect(group.locator('[data-push-tag]')).toHaveText(/^Pushed /, { timeout: 30_000 })
  return rig
}

const dialog = (page: Page): Locator => page.getByRole('dialog', { name: 'Open pull request' })

async function openDialog(page: Page): Promise<Locator> {
  await repoGroup(page, 'api').getByRole('button', { name: 'Open pull request' }).click()
  return dialog(page)
}

/** The drafting runs the test started, by the instruction only they carry. */
function draftProcesses(): string {
  try {
    return execFileSync('pgrep', ['-fl', DRAFT_PROCESS], { encoding: 'utf8' }).trim()
  } catch {
    return '' // pgrep exits 1 when nothing matches
  }
}

test.afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true })
})

test.describe('the draft streams in', () => {
  let rig: Rig

  test.beforeAll(async () => {
    rig = await launch({ FAKE_CLAUDE_PR_DRAFT_DELAY: '700' })
  })
  test.afterAll(async () => {
    await rig?.dispose()
  })

  test('2.2: placeholders show while drafting, then the drafted title and description fill in', async () => {
    const dlg = await openDialog(rig.page)
    await expect(dlg.getByLabel('Title')).toHaveAttribute('placeholder', 'The brain is drafting…')
    await expect(dlg.getByLabel('Description')).toHaveAttribute(
      'placeholder',
      'The brain is drafting…'
    )
    await expect(dlg.getByLabel('Title')).toHaveValue(DRAFTED_TITLE, { timeout: 15_000 })
    await expect(dlg.getByLabel('Description')).toHaveValue(/Adds a sliding-window rate limiter\./)
    await expect(dlg.getByLabel('Description')).toHaveValue(/All tests pass\.$/)
    await expect(dlg.getByLabel('Title')).not.toHaveAttribute('placeholder', /drafting/)
    await expect(dlg.locator('[data-draft-note]')).toHaveCount(0)
    await expect(dlg.locator('[data-request-command]')).toContainText(`--title '${DRAFTED_TITLE}'`)
    await dlg.getByRole('button', { name: 'Cancel' }).click()
    await expect(dlg).toHaveCount(0)
  })

  test('2.2: typing in Title during drafting keeps the typed text; the description still fills in', async () => {
    const dlg = await openDialog(rig.page)
    const title = dlg.getByLabel('Title')
    await expect(title).toHaveAttribute('placeholder', 'The brain is drafting…')
    await title.fill('My own title')
    await expect(dlg.locator('[data-title-touched="true"]')).toHaveCount(1)
    await expect(dlg.getByLabel('Description')).toHaveValue(/All tests pass\.$/, {
      timeout: 15_000
    })
    await expect(title).toHaveValue('My own title')
    await dlg.getByRole('button', { name: 'Cancel' }).click()
  })
})

test.describe('the fake never answers', () => {
  let rig: Rig

  test.beforeAll(async () => {
    rig = await launch({ FAKE_CLAUDE_PR_DRAFT: 'hang', HARNESS_DRAFT_TIMEOUT_MS: '2000' })
  })
  test.afterAll(async () => {
    await rig?.dispose()
  })

  test('2.2: after the timeout the template appears with the note, and the draft process is gone', async () => {
    const dlg = await openDialog(rig.page)
    await expect(dlg.getByLabel('Title')).toHaveAttribute('placeholder', 'The brain is drafting…')
    await expect(dlg.getByLabel('Title')).toHaveValue('Fix order sync', { timeout: 15_000 })
    await expect(dlg.getByLabel('Description')).toHaveValue(/^- \S/)
    await expect(dlg.locator('[data-draft-note]')).toBeVisible()
    await expect.poll(draftProcesses, { timeout: 10_000 }).toBe('')
    await dlg.getByRole('button', { name: 'Cancel' }).click()
  })

  test('2.2: closing the dialog mid-draft leaves no draft process running', async () => {
    const dlg = await openDialog(rig.page)
    await expect(dlg.getByLabel('Title')).toHaveAttribute('placeholder', 'The brain is drafting…')
    await expect.poll(draftProcesses, { timeout: 10_000 }).not.toBe('')
    await dlg.getByRole('button', { name: 'Cancel' }).click()
    await expect(dlg).toHaveCount(0)
    await expect.poll(draftProcesses, { timeout: 10_000 }).toBe('')
  })
})
