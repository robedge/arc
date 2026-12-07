// @spec: 017-pull-requests-and-ci
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionProjectRow } from '../../../src/main/db/repositories/session-projects-repo'
import { createGit } from '../../../src/main/git/git'
import { createMergeGit } from '../../../src/main/git/merge'
import { createReviewGit } from '../../../src/main/git/review-git'
import { createSessionGit } from '../../../src/main/git/session-git'
import type { Attribution } from '../../../src/main/review/attribution'
import { ReviewService } from '../../../src/main/review/review-service'
import type { ReviewServiceDeps } from '../../../src/main/review/review-service'
import type { ReviewRequest } from '../../../src/shared/types/review'
import { createGitFixture, git, gitFixtureEnv } from '../../helpers/git-fixtures'
import type { GitFixture } from '../../helpers/git-fixtures'

const noAttribution: Attribution = { attribute: async () => new Map(), version: () => '' }
const runner = createGit({ env: gitFixtureEnv })
const BRANCH = 'arc/work'

let fixture: GitFixture | undefined
afterEach(() => {
  fixture?.cleanup()
  fixture = undefined
})

function setup(over: Partial<SessionProjectRow> = {}): SessionProjectRow {
  fixture = createGitFixture()
  const repo = fixture.path
  writeFileSync(join(repo, 'a.txt'), 'one\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'Seed')
  const base = git(repo, 'rev-parse', 'HEAD').trim()
  git(repo, 'checkout', '-b', BRANCH)
  writeFileSync(join(repo, 'b.txt'), 'two\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'Work')
  return {
    id: 7,
    sessionId: 's1',
    projectId: 'api',
    branchName: BRANCH,
    baseBranch: 'dev',
    previousBranch: 'dev',
    readOnly: false,
    dirtyHandling: 'none',
    stashRef: null,
    baseSha: base,
    pushedRemote: null,
    pushedBranch: null,
    pushedSha: null,
    pushedAt: null,
    projectPath: repo,
    projectName: 'api',
    membership: 'active',
    ...over
  }
}

function service(
  rows: SessionProjectRow[],
  forge: ReviewServiceDeps['forge'] | undefined,
  remote: string | null = 'origin'
) {
  const log = { warn: vi.fn() }
  const svc = new ReviewService({
    sessionProjectsRepo: { listBySession: () => rows, setBaseSha: vi.fn() },
    mergeGit: createMergeGit(runner, createSessionGit(runner)),
    pushGit: { chooseRemote: () => Promise.resolve(remote) },
    reviewGit: createReviewGit(runner),
    attribution: noAttribution,
    marksRepo: { listByProject: () => [], mark: vi.fn(), unmark: vi.fn() },
    log,
    ...(forge ? { forge } : {})
  })
  return { svc, log }
}

const OPEN: ReviewRequest = {
  status: 'open',
  host: 'github',
  request: {
    id: 'r1',
    number: 412,
    title: 'Fix order sync retries',
    url: 'https://github.com/arc-test/api/pull/412',
    state: 'open'
  }
}

describe('ReviewPush.request', () => {
  it('is absent where no forge is wired, so the push state is exactly what it was', async () => {
    const { svc } = service([setup()], undefined)
    expect((await svc.getReview('s1')).repos[0]!.push).toEqual({ state: 'never' })
  })

  it('is attached to every push state, and the forge is told whether Arc pushed', async () => {
    const requestFor = vi.fn<NonNullable<ReviewServiceDeps['forge']>['requestFor']>(() =>
      Promise.resolve(OPEN)
    )
    const never = service([setup()], { requestFor })
    expect((await never.svc.getReview('s1')).repos[0]!.push).toEqual({
      state: 'never',
      request: OPEN
    })
    expect(requestFor.mock.calls[0]![1]).toBe(false)

    const pushed = service([setup({ pushedRemote: 'origin', pushedAt: 5, pushedSha: null })], {
      requestFor
    })
    expect((await pushed.svc.getReview('s1')).repos[0]!.push).toEqual({
      state: 'pushed',
      remote: 'origin',
      at: 5,
      newerCommits: 0,
      request: OPEN
    })
    expect(requestFor.mock.calls[1]![1]).toBe(true)
  })

  it('is unsupported for a repository with no remote, without asking the forge', async () => {
    const requestFor = vi.fn(() => Promise.resolve(OPEN))
    const { svc } = service([setup()], { requestFor }, null)
    expect((await svc.getReview('s1')).repos[0]!.push).toEqual({
      state: 'no-remote',
      request: { status: 'unsupported' }
    })
    expect(requestFor).not.toHaveBeenCalled()
  })

  it('a failing forge read leaves the repository in the review with an unsupported request', async () => {
    const requestFor = vi.fn(() => Promise.reject(new Error('forge exploded')))
    const { svc, log } = service([setup()], { requestFor })
    const repo = (await svc.getReview('s1')).repos[0]!
    expect(repo.files.map((f) => f.path)).toEqual(['b.txt'])
    expect(repo.push).toEqual({ state: 'never', request: { status: 'unsupported' } })
    expect(log.warn).toHaveBeenCalled()
  })
})
