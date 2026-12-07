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
import { PrChecksRepo } from '../../../src/main/db/repositories/pr-checks-repo'
import { PrCommentsRepo } from '../../../src/main/db/repositories/pr-comments-repo'
import { createForgeCli } from '../../../src/main/forge/forge-cli'
import { RequestWatcher } from '../../../src/main/forge/request-watcher'
import { ForgeService, STATUS_TTL_MS } from '../../../src/main/forge/forge-service'
import type { ForgeRow } from '../../../src/main/forge/forge-service'
import { useTempDir } from '../helpers/temp-dir'
import { realMigrations } from '../db/helpers'
import { scriptedExec } from './forge-rig'
import type { Answer } from './forge-rig'

const dir = useTempDir()
let opened: OpenedDatabase

/** Strings that belong to the user or to a third party: none may reach a log (tech spec 3, privacy). */
const MARKERS = [
  'SECRET-TOKEN-91',
  'private-owner',
  'private-repo',
  'private-branch-77',
  'PRIVATE-TITLE-55',
  'PRIVATE-STDERR-33',
  'private-home-22',
  'PRIVATE-COMMENT-44',
  'PRIVATE-AUTHOR-88',
  'PRIVATE-BODY-77',
  'PRIVATE-VIEWER-66',
  'pull/412',
  'private-project-name'
]

const flat = (calls: unknown[][]): string =>
  JSON.stringify(
    calls.map((args) =>
      args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}\n${a.stack ?? ''}` : a))
    )
  )

/** What the `forge` scope may say: the host, an exit code, an error kind, a request number. */
const ALLOWED = [
  /^forge: (github|gitlab) call finished \(exit \d+\)$/,
  /^forge: (github|gitlab) call failed \([a-z-]+(, exit \d+)?\)$/,
  /^forge: (github|gitlab) lookup failed \([a-z-]+\)$/,
  /^forge: found a (github|gitlab) request \(#\d+\)$/,
  /^forge: opened a (github|gitlab) request \(#\d+\)$/,
  /^forge: could not [a-z ]+ \(\w+\)$/,
  /^forge: backing off \(x\d+\)$/,
  /^forge: (github|gitlab) request \(#\d+\) is (merged|closed)$/,
  /^forge: (github|gitlab) comments not read \([a-z-]+\)$/,
  /^forge: (github|gitlab) request \(#\d+\) comments: \d+ new, \d+ changed, \d+ gone$/
]

beforeEach(() => {
  seeded = false
  opened = openDatabase({ dbPath: join(dir(), 'arc.db'), migrationsFolder: realMigrations })
})
afterEach(() => {
  opened.sqlite.close()
  vi.restoreAllMocks()
})

let seeded = false

function seed(): void {
  if (seeded) return
  seeded = true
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
    .values({
      id: 'p1',
      path: '/Users/private-home-22/api',
      displayName: 'private-project-name',
      createdAt: 1
    })
    .run()
  new SessionProjectsRepo(opened.db).insertMany([
    {
      sessionId: 's1',
      projectId: 'p1',
      readOnly: false,
      projectPath: '/Users/private-home-22/api',
      projectName: 'private-project-name'
    }
  ])
}

function rig(answer: (args: string[]) => Answer, git: () => Promise<string>) {
  seed()
  const spRepo = new SessionProjectsRepo(opened.db)
  spRepo.setBranch('s1', 'p1', 'arc/private-branch-77', 'dev', null)
  const row: ForgeRow = {
    ...spRepo.listBySession('s1')[0]!,
    projectId: 'p1',
    branchName: 'arc/private-branch-77',
    pushedAt: 9
  }
  const calls: unknown[][] = []
  const record = (...args: unknown[]): void => void calls.push(args)
  const log = { debug: record, warn: record }
  let now = 1_000
  const cli = createForgeCli({
    exec: scriptedExec((args) => answer(args)).exec,
    env: { HARNESS_GH_BIN: '/fake/gh' },
    isPackaged: false,
    resolvePath: () => Promise.resolve('/bin'),
    log
  })
  const svc = new ForgeService({
    cli,
    git,
    pushGit: { chooseRemote: () => Promise.resolve('origin') },
    sessionProjectsRepo: spRepo,
    pullRequestsRepo: new PullRequestsRepo(opened.db),
    onFound: () => undefined,
    onOpened: () => undefined,
    now: () => now,
    log
  })
  return {
    svc,
    row,
    calls,
    tick: () => (now += STATUS_TTL_MS + 1)
  }
}

const URL_WITH_SECRET = 'https://user:SECRET-TOKEN-91@github.com/private-owner/private-repo.git'
const SIGNED_IN: Answer = { stdout: 'Logged in to github.com account PRIVATE-STDERR-33' }

describe('the forge log scope', () => {
  it('writes host, request number, exit codes and error kinds only, on every path', async () => {
    const consoleCalls: unknown[][] = []
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void consoleCalls.push(args))
    }
    const found = JSON.stringify([
      {
        number: 412,
        title: 'PRIVATE-TITLE-55',
        url: 'https://github.com/private-owner/private-repo/pull/412',
        state: 'OPEN',
        isDraft: false,
        baseRefName: 'dev',
        headRefOid: 'abc'
      }
    ])
    let phase: 'found' | 'rejected' | 'network' | 'rate' | 'signed-out' | 'timeout' | 'broken' =
      'found'
    const r = rig(
      (args) => {
        if (args[0] === 'auth') {
          return phase === 'signed-out'
            ? {
                exitCode: 1,
                stderr: 'not logged into any GitHub hosts: gh auth login PRIVATE-STDERR-33'
              }
            : SIGNED_IN
        }
        switch (phase) {
          case 'found':
            return { stdout: found }
          case 'rejected':
            return {
              exitCode: 1,
              stderr: 'PRIVATE-STDERR-33 on private-owner/private-repo PRIVATE-COMMENT-44'
            }
          case 'network':
            return { exitCode: 1, stderr: 'dial tcp: lookup private-owner: no such host' }
          case 'rate':
            return { exitCode: 1, stderr: 'HTTP 403 rate limit PRIVATE-STDERR-33' }
          case 'timeout':
            return { exitCode: null, timedOut: true }
          default:
            return { stdout: '{"not":"a list PRIVATE-TITLE-55"}' }
        }
      },
      () => Promise.resolve(URL_WITH_SECRET)
    )

    for (const next of [
      'found',
      'rejected',
      'network',
      'rate',
      'signed-out',
      'timeout',
      'broken'
    ] as const) {
      phase = next
      r.tick()
      await r.svc.requestFor(r.row, true)
      await r.svc.status('s1')
    }
    // A git failure whose message carries a secret.
    const broken = rig(
      () => SIGNED_IN,
      () => Promise.reject(new Error(`config failed for ${URL_WITH_SECRET} PRIVATE-STDERR-33`))
    )
    await broken.svc.requestFor(broken.row, true)
    await broken.svc.status('s1')

    const all = [...r.calls, ...broken.calls]
    expect(all.length).toBeGreaterThan(5)
    const text = flat(all) + flat(consoleCalls)
    for (const marker of MARKERS) expect(text).not.toContain(marker)
    for (const call of all) {
      expect(call).toHaveLength(1)
      expect(ALLOWED.some((re) => re.test(String(call[0])))).toBe(true)
    }
    // And the paths above really logged what they should: kinds and an exit code, a found number.
    const messages = all.map((c) => String(c[0]))
    expect(messages).toContain('forge: github call failed (rejected, exit 1)')
    expect(messages).toContain('forge: github call failed (network, exit 1)')
    expect(messages).toContain('forge: github call failed (rate-limited, exit 1)')
    expect(messages).toContain('forge: github call failed (timeout)')
    expect(messages).toContain('forge: found a github request (#412)')
  })
})

describe('the request watcher in the forge log scope', () => {
  it('writes only host, request number, state and back-off, never a title, a check name or the host text', async () => {
    seed()
    const spRepo = new SessionProjectsRepo(opened.db)
    const prs = new PullRequestsRepo(opened.db)
    prs.upsert({
      sessionProjectId: spRepo.listBySession('s1')[0]!.id,
      host: 'github',
      repoRef: 'private-owner/private-repo',
      number: 412,
      url: 'https://github.com/private-owner/private-repo/pull/412',
      title: 'PRIVATE-TITLE-55',
      state: 'open',
      targetBranch: 'dev',
      headSha: 'abc',
      openedBy: 'arc'
    })
    const calls: unknown[][] = []
    const record = (...args: unknown[]): void => void calls.push(args)
    const consoleCalls: unknown[][] = []
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void consoleCalls.push(args))
    }
    let phase: 'running' | 'rate' | 'merged' = 'running'
    const answer = (args: string[]): Answer => {
      if (phase === 'rate') return { exitCode: 1, stderr: 'HTTP 403 rate limit PRIVATE-STDERR-33' }
      if (args[1] === 'checks') {
        return {
          stdout: JSON.stringify([
            {
              bucket: 'fail',
              name: 'PRIVATE-COMMENT-44',
              state: 'FAILURE',
              link: 'https://github.com/private-owner/private-repo/actions/runs/1/job/2',
              startedAt: '2026-12-05T10:00:00Z',
              completedAt: '2026-12-05T10:01:00Z',
              workflow: 'private-home-22'
            }
          ])
        }
      }
      if (args[0] === 'api') {
        // The comments: a reviewer's text and name are host text and must never reach a log.
        return {
          stdout: JSON.stringify(
            String(args[1]).includes('/issues/')
              ? [
                  {
                    id: 1,
                    user: { login: 'PRIVATE-AUTHOR-88' },
                    body: 'PRIVATE-BODY-77',
                    created_at: '2026-12-05T10:00:00Z',
                    updated_at: '2026-12-05T10:00:00Z'
                  }
                ]
              : []
          )
        }
      }
      return {
        stdout: JSON.stringify({
          number: 412,
          title: 'PRIVATE-TITLE-55',
          url: 'https://github.com/private-owner/private-repo/pull/412',
          state: phase === 'merged' ? 'MERGED' : 'OPEN',
          isDraft: false,
          baseRefName: 'dev',
          headRefOid: 'abc'
        })
      }
    }
    const watcher = new RequestWatcher({
      cli: createForgeCli({
        exec: scriptedExec((args) => answer(args)).exec,
        env: { HARNESS_GH_BIN: '/fake/gh' },
        isPackaged: false,
        resolvePath: () => Promise.resolve('/bin'),
        log: { debug: record, warn: record }
      }),
      pullRequestsRepo: prs,
      checksRepo: new PrChecksRepo(opened.db),
      commentsRepo: new PrCommentsRepo(opened.db),
      viewerLogin: () => Promise.resolve('PRIVATE-VIEWER-66'),
      sessionProjectsRepo: spRepo,
      notices: { checksRead: () => undefined, commentsRead: () => undefined },
      emitRequests: () => undefined,
      onChanged: () => undefined,
      logEvent: () => undefined,
      log: { debug: record, warn: record }
    })
    for (const next of ['running', 'rate', 'merged'] as const) {
      phase = next
      await watcher.refresh('s1')
    }
    // A write that throws is logged by its error name only.
    vi.spyOn(prs, 'listForSession').mockImplementation(() => {
      throw new Error('PRIVATE-STDERR-33 private-owner')
    })
    await watcher.refresh('s1')

    expect(calls.length).toBeGreaterThan(3)
    const text = flat(calls) + flat(consoleCalls)
    for (const marker of MARKERS) expect(text).not.toContain(marker)
    for (const call of calls) {
      expect(call).toHaveLength(1)
      expect(ALLOWED.some((re) => re.test(String(call[0])))).toBe(true)
    }
    const messages = calls.map((c) => String(c[0]))
    expect(messages).toContain('forge: backing off (x2)')
    expect(messages).toContain('forge: github request (#412) is merged')
    expect(messages).toContain('forge: could not refresh requests (Error)')
    // The comments were read while the request was open, and only their counts were logged.
    expect(messages).toContain('forge: github request (#412) comments: 1 new, 0 changed, 0 gone')
  })
})
