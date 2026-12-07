// @spec: 017-pull-requests-and-ci
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDatabase } from '../../../src/main/db/client'
import type { OpenedDatabase } from '../../../src/main/db/client'
import { GroupsRepo } from '../../../src/main/db/repositories/groups-repo'
import { PullRequestsRepo } from '../../../src/main/db/repositories/pull-requests-repo'
import { SessionProjectsRepo } from '../../../src/main/db/repositories/session-projects-repo'
import { SessionsRepo } from '../../../src/main/db/repositories/sessions-repo'
import { projects } from '../../../src/main/db/schema'
import { createForgeCli } from '../../../src/main/forge/forge-cli'
import { ForgeService, STATUS_TTL_MS } from '../../../src/main/forge/forge-service'
import type { FoundNotice, ForgeRow, OpenedNotice } from '../../../src/main/forge/forge-service'
import type { GitRunner } from '../../../src/main/git/git'
import { useTempDir } from '../helpers/temp-dir'
import { realMigrations } from '../db/helpers'
import { fixture, scriptedExec, testCli } from './forge-rig'
import type { Answer, ExecCall } from './forge-rig'

const dir = useTempDir()
let opened: OpenedDatabase
let prs: PullRequestsRepo
let spRepo: SessionProjectsRepo
let row: ForgeRow
let clock = 1_000_000

const FOUND = JSON.stringify([
  {
    number: 412,
    title: 'Fix order sync retries',
    url: 'https://github.com/arc-test/api/pull/412',
    state: 'OPEN',
    isDraft: false,
    baseRefName: 'dev',
    headRefOid: 'abc123'
  }
])

beforeEach(() => {
  clock = 1_000_000
  opened = openDatabase({ dbPath: join(dir(), 'arc.db'), migrationsFolder: realMigrations })
  new GroupsRepo(opened.db).insert({
    id: 'g1',
    name: 'g',
    nameKey: 'g',
    createdAt: 1,
    updatedAt: 1
  })
  new SessionsRepo(opened.db).create({
    id: 's1',
    groupId: 'g1',
    name: 's1',
    mode: 'plan_first',
    workerLimit: 3,
    status: 'active',
    createdAt: 1,
    lastActiveAt: 1
  })
  opened.db
    .insert(projects)
    .values({ id: 'p1', path: '/repo/api', displayName: 'api', createdAt: 1 })
    .run()
  spRepo = new SessionProjectsRepo(opened.db)
  spRepo.insertMany([
    {
      sessionId: 's1',
      projectId: 'p1',
      readOnly: false,
      projectPath: '/repo/api',
      projectName: 'api'
    }
  ])
  spRepo.setBranch('s1', 'p1', 'arc/fix-sync', 'dev', null)
  row = { ...spRepo.listBySession('s1')[0]!, projectId: 'p1', branchName: 'arc/fix-sync' }
  prs = new PullRequestsRepo(opened.db)
})
afterEach(() => opened.sqlite.close())

interface Rig {
  svc: ForgeService
  calls: ExecCall[]
  found: FoundNotice[]
  setAnswer: (fn: (args: string[]) => Answer) => void
  setRemoteUrl: (url: string) => void
  chooseRemote: ReturnType<typeof vi.fn>
  log: ReturnType<typeof testCli>['log']
  git: ReturnType<typeof vi.fn>
}

const SIGNED_IN = { exitCode: 0, stdout: fixture('gh', 'auth-status-signed-in.stdout.txt') }

function make(
  answer: (args: string[]) => Answer,
  options: { remoteUrl?: string; remote?: string | null } = {}
): Rig {
  let current = answer
  const { exec, calls } = scriptedExec((args) => current(args))
  const { cli, log } = testCli(exec)
  let url = options.remoteUrl ?? 'git@github.com:arc-test/api.git'
  const git = vi.fn<GitRunner>(() => Promise.resolve(url))
  const chooseRemote = vi.fn(() =>
    Promise.resolve(options.remote === undefined ? 'origin' : options.remote)
  )
  const found: FoundNotice[] = []
  const svc = new ForgeService({
    cli,
    git,
    pushGit: { chooseRemote },
    sessionProjectsRepo: spRepo,
    pullRequestsRepo: prs,
    onFound: (n) => found.push(n),
    onOpened: () => undefined,
    now: () => clock,
    log
  })
  return {
    svc,
    calls,
    found,
    setAnswer: (fn) => (current = fn),
    setRemoteUrl: (u) => (url = u),
    chooseRemote,
    log,
    git
  }
}

function argsOf(calls: ExecCall[]): string[][] {
  return calls.map((c) => c.args)
}

const github = (args: string[]): Answer => {
  if (args[0] === 'auth') return SIGNED_IN
  if (args[0] === 'pr') return { stdout: FOUND }
  return undefined
}
const prLists = (rig: Rig): number => argsOf(rig.calls).filter((a) => a[0] === 'pr').length

describe('request status', () => {
  it('is unsupported, with no CLI started, for a repository with no remote or another host', async () => {
    const none = make(github, { remote: null })
    expect(await none.svc.requestFor(row, true)).toEqual({ status: 'unsupported' })
    const ghe = make(github, { remoteUrl: 'git@github.example.com:arc-test/api.git' })
    expect(await ghe.svc.requestFor(row, true)).toEqual({ status: 'unsupported' })
    const alias = make(github, { remoteUrl: 'git@github-work:arc-test/api.git' })
    expect(await alias.svc.requestFor(row, true)).toEqual({ status: 'unsupported' })
    expect([none, ghe, alias].map((r) => argsOf(r.calls).length)).toEqual([0, 0, 0])
  })

  it('is unsupported when no program may run (tests and e2e without a named double)', async () => {
    const { exec, calls } = scriptedExec(() => ({}))
    const cli = createForgeCli({
      exec,
      env: { HARNESS_E2E: '1' },
      isPackaged: false,
      resolvePath: () => Promise.resolve('/bin'),
      log: { debug: vi.fn(), warn: vi.fn() }
    })
    const svc = new ForgeService({
      cli,
      git: () => Promise.resolve('git@github.com:a/b.git'),
      pushGit: { chooseRemote: () => Promise.resolve('origin') },
      sessionProjectsRepo: spRepo,
      pullRequestsRepo: prs,
      onFound: vi.fn(),
      onOpened: vi.fn(),
      log: { debug: vi.fn(), warn: vi.fn() }
    })
    expect(await svc.requestFor(row, true)).toEqual({ status: 'unsupported' })
    expect(calls).toEqual([])
  })

  it('uses the remote Push used, else the one Push would use', async () => {
    const used = make(github)
    await used.svc.requestFor({ ...row, pushedRemote: 'upstream', pushedAt: 5 }, true)
    expect(used.git).toHaveBeenCalledWith('/repo/api', ['config', '--get', 'remote.upstream.url'])
    expect(used.chooseRemote).not.toHaveBeenCalled()
    const chosen = make(github)
    await chosen.svc.requestFor(row, false)
    expect(chosen.chooseRemote).toHaveBeenCalledWith('/repo/api', 'arc/fix-sync')
  })

  it('is signed-out with the banner text and command, or the install text when the CLI is missing', async () => {
    const out = make((args) =>
      args[0] === 'auth'
        ? { exitCode: 1, stderr: fixture('gh', 'auth-status-signed-out.stderr.txt') }
        : undefined
    )
    expect(await out.svc.requestFor(row, true)).toEqual({
      status: 'signed-out',
      host: 'github',
      reason: 'signed-out',
      message: 'Sign in to GitHub to open pull requests',
      command: 'gh auth login'
    })
    const gitlab = make(
      (args) =>
        args[0] === 'auth'
          ? { exitCode: 1, stderr: fixture('glab', 'auth-status-signed-out.stderr.txt') }
          : undefined,
      { remoteUrl: 'git@gitlab.com:group/api.git' }
    )
    expect(await gitlab.svc.requestFor(row, true)).toMatchObject({
      status: 'signed-out',
      host: 'gitlab',
      message: 'Sign in to GitLab to open merge requests',
      command: 'glab auth login'
    })
    const missing = make(() => ({ exitCode: null, errorCode: 'ENOENT' }))
    expect(await missing.svc.requestFor(row, true)).toEqual({
      status: 'signed-out',
      host: 'github',
      reason: 'missing-cli',
      message: 'Install the GitHub CLI (gh) to open pull requests',
      command: 'brew install gh'
    })
  })

  it('is not-pushed without looking the branch up, ready when pushed and nothing is open', async () => {
    const rig = make(github)
    expect(await rig.svc.requestFor(row, false)).toEqual({ status: 'not-pushed', host: 'github' })
    expect(prLists(rig)).toBe(0)
    rig.setAnswer((args) => (args[0] === 'auth' ? SIGNED_IN : { stdout: '[]' }))
    expect(await rig.svc.requestFor({ ...row, pushedAt: 9 }, true)).toEqual({
      status: 'ready',
      host: 'github'
    })
  })

  it('is open for an existing request, stores it as found, and says so once', async () => {
    const rig = make(github)
    const first = await rig.svc.requestFor({ ...row, pushedAt: 9 }, true)
    const stored = prs.currentForProject(row.id)!
    expect(first).toEqual({
      status: 'open',
      host: 'github',
      request: {
        id: stored.id,
        number: 412,
        title: 'Fix order sync retries',
        url: 'https://github.com/arc-test/api/pull/412',
        state: 'open'
      }
    })
    expect(stored).toMatchObject({
      host: 'github',
      repoRef: 'arc-test/api',
      number: 412,
      state: 'open',
      targetBranch: 'dev',
      headSha: 'abc123',
      openedBy: 'found'
    })
    expect(rig.found).toEqual([
      {
        sessionId: 's1',
        projectId: 'p1',
        kind: 'pr-found',
        text: 'Found PR #412 in api',
        data: { repo: 'api', host: 'github', number: 412 }
      }
    ])
    // Later reads, after the cache expired and after a recheck, do not say it again.
    clock += STATUS_TTL_MS + 1
    await rig.svc.requestFor({ ...row, pushedAt: 9 }, true)
    await rig.svc.recheckAuth('github')
    await rig.svc.requestFor({ ...row, pushedAt: 9 }, true)
    expect(prLists(rig)).toBe(3)
    expect(rig.found).toHaveLength(1)
    expect(prs.listForSession('s1')).toHaveLength(1)
  })

  it('says "Found MR !412" for a merge request, and is open for a draft', async () => {
    const rig = make(
      (args) =>
        args[0] === 'auth'
          ? { exitCode: 0, stderr: fixture('glab', 'auth-status-signed-in.stderr.txt') }
          : {
              stdout: JSON.stringify([
                {
                  iid: 412,
                  title: 'WIP',
                  state: 'opened',
                  draft: true,
                  target_branch: 'main',
                  sha: 'abc',
                  web_url: 'https://gitlab.com/group/api/-/merge_requests/412'
                }
              ])
            },
      { remoteUrl: 'https://gitlab.com/group/api.git' }
    )
    expect(await rig.svc.requestFor({ ...row, pushedAt: 9 }, true)).toMatchObject({
      status: 'open',
      host: 'gitlab',
      request: { number: 412, state: 'draft' }
    })
    expect(rig.found[0]!.text).toBe('Found MR !412 in api')
  })

  it('keeps an existing row as it was opened: a request Arc opened is not "found"', async () => {
    prs.upsert({
      sessionProjectId: row.id,
      host: 'github',
      repoRef: 'arc-test/api',
      number: 412,
      url: 'https://github.com/arc-test/api/pull/412',
      title: 'Old title',
      state: 'open',
      targetBranch: 'dev',
      openedBy: 'arc'
    })
    const rig = make(github)
    await rig.svc.requestFor({ ...row, pushedAt: 9 }, true)
    expect(rig.found).toEqual([])
    expect(prs.currentForProject(row.id)).toMatchObject({
      openedBy: 'arc',
      title: 'Fix order sync retries'
    })
  })

  it('is ready, not open, when the newest request is merged or closed, and stores nothing', async () => {
    const closed = JSON.stringify([
      {
        number: 9,
        title: 't',
        url: 'https://github.com/arc-test/api/pull/9',
        state: 'MERGED',
        isDraft: false,
        baseRefName: 'dev',
        headRefOid: 'x'
      }
    ])
    const rig = make((args) => (args[0] === 'auth' ? SIGNED_IN : { stdout: closed }))
    expect(await rig.svc.requestFor({ ...row, pushedAt: 9 }, true)).toEqual({
      status: 'ready',
      host: 'github'
    })
    expect(prs.listForSession('s1')).toEqual([])
    expect(rig.found).toEqual([])
  })
})

describe('the cache', () => {
  it('reuses an answer for 30 seconds, shares a read that is in flight, and expires', async () => {
    const rig = make(github)
    const pushed = { ...row, pushedAt: 9 }
    const [a, b] = await Promise.all([
      rig.svc.requestFor(pushed, true),
      rig.svc.requestFor(pushed, true)
    ])
    expect(a).toEqual(b)
    expect(prLists(rig)).toBe(1)
    expect(rig.found).toHaveLength(1)
    clock += STATUS_TTL_MS - 1
    await rig.svc.requestFor(pushed, true)
    expect(prLists(rig)).toBe(1)
    clock += 2
    await rig.svc.requestFor(pushed, true)
    // Sign-in was checked once for the whole period; only the lookup ran again.
    expect(prLists(rig)).toBe(2)
  })

  it('follows a push at once: the same branch pushed is looked up, not served from before the push', async () => {
    const rig = make(github)
    expect(await rig.svc.requestFor(row, false)).toMatchObject({ status: 'not-pushed' })
    expect(await rig.svc.requestFor({ ...row, pushedAt: 9, pushedSha: 'abc' }, true)).toMatchObject(
      {
        status: 'open'
      }
    )
  })

  it('does not keep an offline or timed-out answer, and shows the stored request meanwhile', async () => {
    const rig = make(github)
    const pushed = { ...row, pushedAt: 9 }
    await rig.svc.requestFor(pushed, true) // stores #412
    clock += STATUS_TTL_MS + 1
    rig.setAnswer((args) => ({
      exitCode: 1,
      stderr:
        args[0] === 'auth'
          ? fixture('gh', 'auth-status-offline-signed-in.stderr.txt')
          : fixture('gh', 'api-offline.stderr.txt')
    }))
    expect(await rig.svc.requestFor(pushed, true)).toMatchObject({
      status: 'open',
      request: { number: 412 }
    })
    // Back online: the very next read asks again, with no wait for the cache.
    rig.setAnswer(github)
    prs.setState(prs.currentForProject(row.id)!.id, 'merged')
    rig.setAnswer((args) => (args[0] === 'auth' ? SIGNED_IN : { stdout: '[]' }))
    expect(await rig.svc.requestFor(pushed, true)).toEqual({ status: 'ready', host: 'github' })
  })

  it('offline with nothing stored is ready or not-pushed, never the sign-in banner', async () => {
    const rig = make(() => ({ exitCode: 1, stderr: fixture('gh', 'api-offline.stderr.txt') }))
    expect(await rig.svc.requestFor({ ...row, pushedAt: 9 }, true)).toEqual({
      status: 'ready',
      host: 'github'
    })
    expect(await rig.svc.requestFor(row, false)).toEqual({ status: 'not-pushed', host: 'github' })
  })

  it('a failed lookup (host error) falls back the same way and is asked again next time', async () => {
    const rig = make((args) => (args[0] === 'auth' ? SIGNED_IN : { exitCode: 1, stderr: 'boom' }))
    const pushed = { ...row, pushedAt: 9 }
    expect(await rig.svc.requestFor(pushed, true)).toEqual({ status: 'ready', host: 'github' })
    await rig.svc.requestFor(pushed, true)
    expect(prLists(rig)).toBe(2)
  })

  it('"Check again" forgets the sign-in and the lookups and returns the host status', async () => {
    let signedIn = false
    const rig = make((args) => {
      if (args[0] === 'auth') {
        return signedIn
          ? SIGNED_IN
          : { exitCode: 1, stderr: fixture('gh', 'auth-status-signed-out.stderr.txt') }
      }
      return { stdout: FOUND }
    })
    const pushed = { ...row, pushedAt: 9 }
    expect(await rig.svc.requestFor(pushed, true)).toMatchObject({ status: 'signed-out' })
    expect(await rig.svc.requestFor(pushed, true)).toMatchObject({ status: 'signed-out' })
    expect(argsOf(rig.calls).filter((a) => a[0] === 'auth')).toHaveLength(1)
    signedIn = true
    expect(await rig.svc.recheckAuth('github')).toEqual({
      host: 'github',
      auth: 'ok',
      signInCommand: 'gh auth login'
    })
    expect(await rig.svc.requestFor(pushed, true)).toMatchObject({ status: 'open' })
  })
})

describe('never throws', () => {
  it('an unexpected failure reading the remote is unsupported, and is logged without its text', async () => {
    const rig = make(github)
    rig.git.mockRejectedValue(new Error('secret-path-/Users/me exploded'))
    expect(await rig.svc.requestFor(row, true)).toEqual({ status: 'unsupported' })
    expect(JSON.stringify(rig.log.warn.mock.calls)).not.toContain('secret-path')
  })

  it('a failing event log does not lose the request', async () => {
    const rig = make(github)
    const svc = new ForgeService({
      cli: testCli(scriptedExec(github).exec).cli,
      git: () => Promise.resolve('git@github.com:arc-test/api.git'),
      pushGit: { chooseRemote: () => Promise.resolve('origin') },
      sessionProjectsRepo: spRepo,
      pullRequestsRepo: prs,
      onOpened: () => undefined,
      onFound: () => {
        throw new Error('event log down')
      },
      log: rig.log
    })
    expect(await svc.requestFor({ ...row, pushedAt: 9 }, true)).toMatchObject({ status: 'open' })
  })
})

describe('forge:status and the stored address', () => {
  it('lists each repository of the session with its host, slug and sign-in command', async () => {
    const rig = make(github)
    expect(await rig.svc.status('s1')).toEqual([
      {
        projectId: 'p1',
        host: 'github',
        slug: 'arc-test/api',
        auth: 'ok',
        signInCommand: 'gh auth login'
      }
    ])
    rig.setRemoteUrl('git@github-work:arc-test/api.git')
    expect(await rig.svc.status('s1')).toEqual([
      { projectId: 'p1', host: null, slug: null, auth: 'unsupported', signInCommand: null }
    ])
    expect(await rig.svc.status('nobody')).toEqual([])
  })

  it('reports a signed-out host and tells offline apart: offline is not a reason to sign in', async () => {
    const out = make(() => ({
      exitCode: 1,
      stderr: fixture('gh', 'auth-status-signed-out.stderr.txt')
    }))
    expect((await out.svc.status('s1'))[0]!.auth).toBe('signed-out')
    const offline = make(() => ({
      exitCode: 1,
      stderr: fixture('gh', 'api-offline.stderr.txt')
    }))
    expect((await offline.svc.status('s1'))[0]!.auth).toBe('ok')
  })

  it('gives the stored address of a request, and nothing for an unknown id', async () => {
    const rig = make(github)
    await rig.svc.requestFor({ ...row, pushedAt: 9 }, true)
    const stored = prs.currentForProject(row.id)!
    expect(rig.svc.requestUrl(stored.id)).toBe('https://github.com/arc-test/api/pull/412')
    expect(rig.svc.requestUrl('nope')).toBeUndefined()
  })

  it('reads the viewer login lazily, once', async () => {
    const rig = make((args) => (args[0] === 'api' ? { stdout: '{"login":"me"}' } : github(args)))
    await rig.svc.requestFor({ ...row, pushedAt: 9 }, true)
    expect(argsOf(rig.calls).some((a) => a[0] === 'api')).toBe(false)
    expect(await rig.svc.viewerLogin('github')).toBe('me')
    expect(await rig.svc.viewerLogin('github')).toBe('me')
    expect(argsOf(rig.calls).filter((a) => a[0] === 'api')).toHaveLength(1)
  })
})

describe('opening a request (spec 017, slice 3)', () => {
  const REMOTE_BRANCHES = [
    'refs/remotes/origin/HEAD',
    'refs/remotes/origin/main',
    'refs/remotes/origin/dev',
    'refs/remotes/origin/arc/fix-sync',
    'refs/remotes/origin/release/1.2',
    'refs/remotes/upstream/other'
  ].join('\n')

  function open(
    options: {
      remoteUrl?: string
      branches?: string
      opened?: (n: OpenedNotice) => void
      refreshNow?: (id: string) => void
      answer?: (args: string[]) => Answer
    } = {}
  ) {
    const { exec, calls } = scriptedExec((args) => (options.answer ?? github)(args))
    const { cli, log } = testCli(exec)
    const git = vi.fn<GitRunner>((_repo, args) =>
      Promise.resolve(
        args[0] === 'branch'
          ? (options.branches ?? REMOTE_BRANCHES)
          : (options.remoteUrl ?? 'git@github.com:arc-test/api.git')
      )
    )
    const svc = new ForgeService({
      cli,
      git,
      pushGit: { chooseRemote: () => Promise.resolve('origin') },
      sessionProjectsRepo: spRepo,
      pullRequestsRepo: prs,
      onFound: () => undefined,
      onOpened: options.opened ?? (() => undefined),
      ...(options.refreshNow ? { refreshNow: options.refreshNow } : {}),
      now: () => clock,
      log
    })
    return { svc, git, calls }
  }

  it('lists the remote branches of the pushed remote, the base first, without the remote or the session branch', async () => {
    const { svc, git } = open()
    expect(await svc.branches('s1', 'p1')).toEqual(['dev', 'main', 'release/1.2'])
    expect(git).toHaveBeenCalledWith('/repo/api', ['branch', '-r', '--format=%(refname)'])
    spRepo.recordPush(row.id, { remote: 'upstream', branch: 'arc/fix-sync', sha: 'a', at: 5 })
    expect(await open().svc.branches('s1', 'p1')).toEqual(['other'])
  })

  it('has no branches without a remote, or when the base is not on the remote it stays out of the list', async () => {
    expect(await open({ branches: '' }).svc.branches('s1', 'p1')).toEqual([])
    expect(
      await open({ branches: 'refs/remotes/origin/main\nrefs/remotes/origin/zeta' }).svc.branches(
        's1',
        'p1'
      )
    ).toEqual(['main', 'zeta'])
    await expect(open().svc.branches('s1', 'nope')).rejects.toMatchObject({
      code: 'SESSION_NOT_FOUND'
    })
  })

  it('knows where a request would be opened, and refuses an unsupported repository', async () => {
    const { svc } = open()
    expect(await svc.publishTarget('s1', 'p1')).toMatchObject({
      baseBranch: 'dev',
      ref: { host: 'github', slug: 'arc-test/api' },
      row: { branchName: 'arc/fix-sync', projectPath: '/repo/api' }
    })
    await expect(
      open({ remoteUrl: 'git@github.example.com:arc-test/api.git' }).svc.publishTarget('s1', 'p1')
    ).rejects.toMatchObject({ code: 'FORGE_REJECTED' })
    await expect(svc.publishTarget('s1', 'nope')).rejects.toMatchObject({
      code: 'SESSION_NOT_FOUND'
    })
  })

  it('stores a request Arc opened, logs it, refreshes at once and the review shows it open', async () => {
    const opened: OpenedNotice[] = []
    const refreshNow = vi.fn()
    // The host does not list the new request yet (it may lag): the review must still show it.
    const { svc, calls } = open({
      opened: (n) => opened.push(n),
      refreshNow,
      answer: (args) =>
        args[0] === 'auth' ? SIGNED_IN : args[0] === 'pr' ? { stdout: '[]' } : undefined
    })
    expect(await svc.requestFor(row, true)).toEqual({ status: 'ready', host: 'github' })
    const target = await svc.publishTarget('s1', 'p1')
    const summary = svc.recordCreated(
      target,
      { number: 412, url: 'https://github.com/arc-test/api/pull/412' },
      { title: 'Fix order sync retries', draft: false, base: 'dev' }
    )
    expect(summary).toMatchObject({
      number: 412,
      title: 'Fix order sync retries',
      url: 'https://github.com/arc-test/api/pull/412',
      state: 'open'
    })
    expect(prs.get(summary.id)).toMatchObject({
      openedBy: 'arc',
      state: 'open',
      targetBranch: 'dev',
      host: 'github',
      repoRef: 'arc-test/api',
      sessionProjectId: row.id
    })
    expect(opened).toEqual([
      {
        sessionId: 's1',
        projectId: 'p1',
        kind: 'pr-opened',
        text: 'You opened PR #412 in api',
        data: { repo: 'api', host: 'github', number: 412 }
      }
    ])
    expect(refreshNow).toHaveBeenCalledWith('s1')
    const lists = calls.filter((c) => c.args[0] === 'pr').length
    expect(await svc.requestFor(row, true)).toMatchObject({
      status: 'open',
      host: 'github',
      request: { id: summary.id, number: 412, state: 'open' }
    })
    expect(calls.filter((c) => c.args[0] === 'pr').length).toBe(lists)
  })

  it('stores a draft as draft, and a GitLab draft with the prefix glab puts on the title', async () => {
    const gitlab = open({ remoteUrl: 'git@gitlab.com:arc-test/api.git' })
    const target = await gitlab.svc.publishTarget('s1', 'p1')
    const draft = gitlab.svc.recordCreated(
      target,
      { number: 7, url: 'https://gitlab.com/arc-test/api/-/merge_requests/7' },
      { title: 'Fix it', draft: true, base: 'dev' }
    )
    expect(draft).toMatchObject({ state: 'draft', title: 'Draft: Fix it' })
    expect(prs.get(draft.id)?.state).toBe('draft')
    expect(
      gitlab.svc.recordCreated(
        target,
        { number: 8, url: 'https://gitlab.com/arc-test/api/-/merge_requests/8' },
        { title: 'Draft: Fix it', draft: true, base: 'dev' }
      ).title
    ).toBe('Draft: Fix it')
  })

  it('a failing event log does not lose the stored request', async () => {
    const { svc } = open({
      opened: () => {
        throw new Error('log failed')
      }
    })
    const target = await svc.publishTarget('s1', 'p1')
    const summary = svc.recordCreated(
      target,
      { number: 5, url: 'https://github.com/arc-test/api/pull/5' },
      { title: 'T', draft: false, base: 'dev' }
    )
    expect(prs.get(summary.id)).toBeDefined()
  })
})
