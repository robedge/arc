// @spec: 017-pull-requests-and-ci
// @regression
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import { eventLog, git } from './sessions-rig'
import type { Rig } from './sessions-rig'
import { closeReview, launchReviewRig, openReview, repoGroup, spawnAndMerge } from './review-rig'

// Opening a pull or merge request from the review (spec 017, 2.2) against the fake gh and glab. Two Arc runs,
// each serial: the first opens requests in api (GitHub) and web (GitLab), the second meets a host rejection.
test.describe.configure({ mode: 'serial' })
test.setTimeout(120_000)

const FIXTURES = resolve('tests/e2e/fixtures')
const scratch: string[] = []

interface Fakes {
  ghLog: string
  glabLog: string
}

interface Call {
  argv: string[]
  exit: number
  stdin?: string
}

function copyScenario(cli: 'gh' | 'glab', name: string, to: string): void {
  mkdirSync(to, { recursive: true })
  cpSync(join(FIXTURES, `${cli}-scenarios`, name), to, { recursive: true })
}

function calls(file: string): Call[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Call)
}

/** Points `origin` at `url`; pushes go to a temporary bare repository that already holds `dev`. */
function fakeRemote(repo: string, url: string): void {
  const root = mkdtempSync(join(tmpdir(), 'arc-forge-remote-'))
  scratch.push(root)
  const bare = join(root, 'remote.git')
  git(root, 'init', '--bare', '-b', 'dev', bare)
  git(repo, 'remote', 'add', 'origin', url)
  git(repo, 'config', `url.${bare}.insteadOf`, url)
  git(repo, 'push', bare, 'dev:dev')
  // The Into list reads remote-tracking branches, as git has them from the last fetch.
  git(repo, 'fetch', 'origin')
}

async function launch(ghScenario: string): Promise<{ rig: Rig; fakes: Fakes }> {
  const root = mkdtempSync(join(tmpdir(), 'arc-forge-open-'))
  scratch.push(root)
  copyScenario('gh', ghScenario, join(root, 'gh'))
  copyScenario('glab', 'create-ok', join(root, 'glab'))
  const fakes = { ghLog: join(root, 'gh.log'), glabLog: join(root, 'glab.log') }
  const rig = await launchReviewRig({
    FAKE_CLAUDE_PR_DRAFT: 'fail',
    HARNESS_GH_BIN: join(FIXTURES, 'fake-gh.mjs'),
    FAKE_GH_SCENARIO: join(root, 'gh'),
    FAKE_GH_LOG: fakes.ghLog,
    HARNESS_GLAB_BIN: join(FIXTURES, 'fake-glab.mjs'),
    FAKE_GLAB_SCENARIO: join(root, 'glab'),
    FAKE_GLAB_LOG: fakes.glabLog
  })
  fakeRemote(rig.repos['api']!, 'https://github.com/arc-test/api.git')
  fakeRemote(rig.repos['web']!, 'git@gitlab.com:arc-test/web.git')
  await spawnAndMerge(rig)
  return { rig, fakes }
}

async function pushBranch(page: Page, repo: string): Promise<void> {
  const group = repoGroup(page, repo)
  await group.getByRole('button', { name: 'Push branch' }).click()
  await page
    .getByRole('dialog', { name: 'Push branch' })
    .getByRole('button', { name: 'Push', exact: true })
    .click()
  await expect(group.locator('[data-push-tag]')).toHaveText(/^Pushed /, { timeout: 30_000 })
}

const dialog = (page: Page, name: string): Locator => page.getByRole('dialog', { name })

test.afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true })
})

test.describe('open a pull or merge request', () => {
  let rig: Rig
  let fakes: Fakes

  test.beforeAll(async () => {
    ;({ rig, fakes } = await launch('create-ok'))
  })
  test.afterAll(async () => {
    await rig?.dispose()
  })

  test('2.2: before pushing, Open pull request is disabled and says to push first', async () => {
    const { page } = rig
    await openReview(page)
    const group = repoGroup(page, 'api')
    const button = group.getByRole('button', { name: 'Open pull request' })
    await expect(button).toHaveAttribute('aria-disabled', 'true')
    await expect(group.locator('[data-pr-open-why]')).toHaveText('Push the branch first')
    await button.click({ force: true })
    await expect(dialog(page, 'Open pull request')).toHaveCount(0)
  })

  test('2.2: after Push, the dialog shows Into dev, the template text, Draft unticked and the command; Cancel creates nothing', async () => {
    const { page } = rig
    await pushBranch(page, 'api')
    const group = repoGroup(page, 'api')
    await group.getByRole('button', { name: 'Open pull request' }).click()
    const dlg = dialog(page, 'Open pull request')
    await expect(dlg.getByLabel('Into')).toHaveValue('dev')
    await expect(dlg.getByLabel('Title')).toHaveValue('Fix order sync')
    await expect(dlg.getByLabel('Description')).toHaveValue(/^- \S/)
    await expect(dlg.getByLabel('Description')).not.toHaveValue(/Related:/)
    await expect(dlg.getByLabel('Draft')).not.toBeChecked()
    const command = dlg.locator('[data-request-command]')
    await expect(command).toContainText('gh pr create --repo arc-test/api --base dev --head arc/')
    await expect(command).toContainText("--title 'Fix order sync' --body-file -")
    await expect(command).not.toContainText('--draft')
    await page.screenshot({ path: 'docs/screenshots/017-pull-requests-open-dialog.png' })

    await dlg.getByRole('button', { name: 'Cancel' }).click()
    await expect(dlg).toHaveCount(0)
    expect(calls(fakes.ghLog).filter((c) => c.argv[1] === 'create')).toHaveLength(0)
    await expect(group.getByRole('button', { name: 'Open pull request' })).toBeVisible()
    await expect(group.locator('[data-pr-tag]')).toHaveCount(0)
  })

  test('2.2: Open creates the request: the body goes on stdin, the group shows PR #412, the event log says so', async () => {
    const { page } = rig
    const group = repoGroup(page, 'api')
    await group.getByRole('button', { name: 'Open pull request' }).click()
    const dlg = dialog(page, 'Open pull request')
    await expect(dlg.getByLabel('Description')).toHaveValue(/^- \S/)
    const body = await dlg.getByLabel('Description').inputValue()
    await expect(dlg.locator('[data-request-command]')).toBeVisible()
    await dlg.getByRole('button', { name: 'Open', exact: true }).click()
    await expect(dlg).toHaveCount(0)
    await expect(group.locator('[data-pr-tag]')).toHaveText('PR #412 · Fix order sync')
    await expect(group.getByRole('button', { name: 'Open pull request' })).toHaveCount(0)

    const created = calls(fakes.ghLog).filter((c) => c.argv[0] === 'pr' && c.argv[1] === 'create')
    expect(created).toHaveLength(1)
    expect(created[0]!.stdin).toBe(body)
    expect(created[0]!.argv).not.toContain(body)
    expect(created[0]!.argv).not.toContain('--draft')
    expect(created[0]!.argv).toEqual(
      expect.arrayContaining(['--repo', 'arc-test/api', '--base', 'dev', '--body-file', '-'])
    )

    await closeReview(page)
    await expect(eventLog(page).filter({ hasText: 'You opened PR #412 in api' })).toHaveCount(1)
    await openReview(page)
  })

  test('2.2: a second repository on GitLab shows Open merge request, the glab command and a Related line', async () => {
    const { page } = rig
    await pushBranch(page, 'web')
    const group = repoGroup(page, 'web')
    await expect(group.getByRole('button', { name: 'Open pull request' })).toHaveCount(0)
    await group.getByRole('button', { name: 'Open merge request' }).click()
    const dlg = dialog(page, 'Open merge request')
    await expect(dlg.getByLabel('Into')).toHaveValue('dev')
    await expect(dlg.getByLabel('Description')).toHaveValue(/Related: arc-test\/api#412$/)
    await expect(dlg.getByLabel('Description')).toHaveValue(/^- \S[\s\S]*\n\nRelated:/)
    const command = dlg.locator('[data-request-command]')
    await expect(command).toContainText('glab mr create --repo arc-test/web --source-branch arc/')
    await expect(command).toContainText('--target-branch dev')
    await expect(command).toContainText('--description')
    await expect(command).toContainText('--yes')
    const description = await dlg.getByLabel('Description').inputValue()

    await dlg.getByRole('button', { name: 'Open', exact: true }).click()
    await expect(dlg).toHaveCount(0)
    await expect(group.locator('[data-pr-tag]')).toHaveText(/^MR !\d+ · Fix order sync$/)

    const created = calls(fakes.glabLog).filter((c) => c.argv[0] === 'mr' && c.argv[1] === 'create')
    expect(created).toHaveLength(1)
    const argv = created[0]!.argv
    expect(argv[argv.indexOf('--description') + 1]).toBe(description)
    expect(argv).toEqual(expect.arrayContaining(['--yes', '--target-branch', 'dev']))
  })
})

test.describe('the host rejects the request', () => {
  let rig: Rig

  test.beforeAll(async () => {
    ;({ rig } = await launch('create-rejected'))
  })
  test.afterAll(async () => {
    await rig?.dispose()
  })

  test('2.2: the dialog shows the host message and keeps what the user wrote', async () => {
    const { page } = rig
    await openReview(page)
    await pushBranch(page, 'api')
    const group = repoGroup(page, 'api')
    await group.getByRole('button', { name: 'Open pull request' }).click()
    const dlg = dialog(page, 'Open pull request')
    await dlg.getByLabel('Title').fill('My own title')
    await dlg.getByLabel('Description').fill('My own description')
    await dlg.getByRole('button', { name: 'Open', exact: true }).click()
    await expect(dlg.locator('[data-request-error]')).toContainText(
      "pull request create failed: GraphQL: Head sha can't be blank"
    )
    await expect(dlg).toBeVisible()
    await expect(dlg.getByLabel('Title')).toHaveValue('My own title')
    await expect(dlg.getByLabel('Description')).toHaveValue('My own description')
    await dlg.getByRole('button', { name: 'Cancel' }).click()
    await expect(group.getByRole('button', { name: 'Open pull request' })).toBeVisible()
    await expect(group.locator('[data-pr-tag]')).toHaveCount(0)
  })
})
