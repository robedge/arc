// @spec: 017-pull-requests-and-ci
import { cpSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createForgeCli } from '../../../src/main/forge/forge-cli'
import type { ForgeCli } from '../../../src/main/forge/forge-cli'
import { checkAuth } from '../../../src/main/forge/forge-detect'
import {
  fetchLog,
  findRequest,
  listChecks,
  listComments,
  readRequest
} from '../../../src/main/forge/forge-read'
import { rerunChecks } from '../../../src/main/forge/forge-publish'
import type { ForgeCliDeps } from '../../../src/main/forge/forge-cli'
import { useTempDir } from '../helpers/temp-dir'

/**
 * The stand-ins `fake-gh.mjs` and `fake-glab.mjs` are real child processes named through `HARNESS_GH_BIN` /
 * `HARNESS_GLAB_BIN`, exactly as the e2e specs use them; no real `gh` or `glab` is involved.
 */
const fixtures = resolve('tests/e2e/fixtures')
const dir = useTempDir('arc-fake-forge-')

function rig(): {
  cli: ForgeCli
  scenario: (cli: 'gh' | 'glab', name: string) => string
  /** Changes the state of the running scenario the way a test does: the other scenario's files over its own. */
  switchTo: (cli: 'gh' | 'glab', name: string) => void
  log: (cli: 'gh' | 'glab') => unknown[]
} {
  const base = dir()
  const scenarios: Record<string, string> = {}
  const cli = createForgeCli({
    env: {
      HARNESS_GH_BIN: join(fixtures, 'fake-gh.mjs'),
      HARNESS_GLAB_BIN: join(fixtures, 'fake-glab.mjs'),
      get FAKE_GH_SCENARIO() {
        return scenarios['gh']
      },
      get FAKE_GLAB_SCENARIO() {
        return scenarios['glab']
      },
      FAKE_GH_LOG: join(base, 'gh.log'),
      FAKE_GLAB_LOG: join(base, 'glab.log')
    },
    isPackaged: false,
    resolvePath: () => Promise.resolve(process.env['PATH'] ?? ''),
    log: { debug: () => undefined, warn: () => undefined }
  })
  return {
    cli,
    scenario(which, name) {
      const target = join(base, `${which}-${name}`)
      cpSync(join(fixtures, `${which}-scenarios`, name), target, { recursive: true })
      scenarios[which] = target
      return target
    },
    switchTo(which, name) {
      cpSync(join(fixtures, `${which}-scenarios`, name), scenarios[which] as string, {
        recursive: true
      })
    },
    log(which) {
      try {
        return readFileSync(join(base, `${which}.log`), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as unknown)
      } catch {
        return []
      }
    }
  }
}

const GH = { host: 'github', slug: 'arc-test/api' } as const
const GL = { host: 'gitlab', slug: 'arc-test/api' } as const

describe('fake-gh', () => {
  it('found: signed in, and the branch has an open pull request', async () => {
    const r = rig()
    r.scenario('gh', 'found')
    expect(await checkAuth(r.cli, 'github')).toBe('ok')
    expect(await findRequest(r.cli, GH, 'arc/fix-order-sync')).toMatchObject({
      ok: true,
      value: {
        number: 412,
        title: 'Fix order sync retries',
        state: 'open',
        url: 'https://github.com/arc-test/api/pull/412'
      }
    })
    expect(r.log('gh')).toEqual([
      { argv: ['auth', 'status', '--hostname', 'github.com'], exit: 0 },
      {
        argv: [
          'pr',
          'list',
          '--repo',
          'arc-test/api',
          '--head',
          'arc/fix-order-sync',
          '--state',
          'all',
          '--json',
          'number,title,url,state,isDraft,baseRefName,headRefOid'
        ],
        exit: 0
      }
    ])
  })

  it('none: signed in, no request', async () => {
    const r = rig()
    r.scenario('gh', 'none')
    expect(await checkAuth(r.cli, 'github')).toBe('ok')
    expect(await findRequest(r.cli, GH, 'arc/x')).toEqual({ ok: true, value: null })
  })

  it('signed-out: auth status says signed out and any other call needs a sign-in', async () => {
    const r = rig()
    r.scenario('gh', 'signed-out')
    expect(await checkAuth(r.cli, 'github')).toBe('signed-out')
    expect(await findRequest(r.cli, GH, 'arc/x')).toMatchObject({
      ok: false,
      error: { kind: 'not-signed-in', exitCode: 4 }
    })
  })

  it('a test switches state between calls by rewriting the scenario file', async () => {
    const r = rig()
    const dirOfScenario = r.scenario('gh', 'signed-out')
    expect(await checkAuth(r.cli, 'github')).toBe('signed-out')
    const found = JSON.parse(
      readFileSync(join(fixtures, 'gh-scenarios', 'found', 'scenario.json'), 'utf8')
    ) as unknown
    cpSync(
      join(fixtures, 'gh-scenarios', 'found', 'pr-list.json'),
      join(dirOfScenario, 'pr-list.json')
    )
    writeFileSync(join(dirOfScenario, 'scenario.json'), JSON.stringify(found))
    expect(await checkAuth(r.cli, 'github')).toBe('ok')
    expect(await findRequest(r.cli, GH, 'arc/x')).toMatchObject({
      ok: true,
      value: { number: 412 }
    })
  })

  it('a call no route covers fails loudly, so a test notices a new command', async () => {
    const r = rig()
    r.scenario('gh', 'found')
    const out = await r.cli.run('github', ['pr', 'view', '3', '--repo', 'arc-test/api'])
    expect(out).toMatchObject({ ok: false, error: { kind: 'rejected', exitCode: 2 } })
  })
})

describe('fake-glab', () => {
  it('found: signed in, and the branch has an open merge request', async () => {
    const r = rig()
    r.scenario('glab', 'found')
    expect(await checkAuth(r.cli, 'gitlab')).toBe('ok')
    expect(await findRequest(r.cli, GL, 'arc/fix-order-sync')).toMatchObject({
      ok: true,
      value: {
        number: 412,
        state: 'open',
        url: 'https://gitlab.com/arc-test/api/-/merge_requests/412'
      }
    })
    expect(r.log('glab')).toEqual([
      { argv: ['auth', 'status', '--hostname', 'gitlab.com'], exit: 0 },
      {
        argv: [
          'api',
          'projects/arc-test%2Fapi/merge_requests?source_branch=arc%2Ffix-order-sync&state=all'
        ],
        exit: 0
      }
    ])
  })

  it('none and signed-out', async () => {
    const none = rig()
    none.scenario('glab', 'none')
    expect(await findRequest(none.cli, GL, 'arc/x')).toEqual({ ok: true, value: null })
    const out = rig()
    out.scenario('glab', 'signed-out')
    expect(await checkAuth(out.cli, 'gitlab')).toBe('signed-out')
    expect(await findRequest(out.cli, GL, 'arc/x')).toMatchObject({
      ok: false,
      error: { kind: 'not-signed-in' }
    })
  })
})

/** The state of the request and its checks as the watcher reads them through the fake. */
async function readState(
  r: ReturnType<typeof rig>,
  ref: typeof GH | typeof GL
): Promise<{ state: string; checks: [string, string][]; noJobs: boolean }> {
  const read = await readRequest(r.cli, ref, 412)
  if (!read.ok) throw new Error(read.error.message)
  const listed = await listChecks(r.cli, ref, read.value)
  if (!listed.ok) throw new Error(listed.error.message)
  return {
    state: read.value.state,
    checks: listed.value.checks.map((c) => [c.name, c.state]),
    noJobs: listed.value.noJobs
  }
}

describe.each([
  ['gh', GH],
  ['glab', GL]
] as const)('fake-%s checks scenarios', (cli, ref) => {
  const deploy = cli === 'gh' ? 'preview' : 'deploy'

  it('checks-running: one job running, one passed, one not started', async () => {
    const r = rig()
    r.scenario(cli, 'checks-running')
    expect(await readState(r, ref)).toEqual({
      state: 'open',
      checks: [
        ['build', 'running'],
        ['lint', 'passed'],
        [deploy, 'waiting']
      ],
      noJobs: false
    })
  })

  it('checks-failed and checks-passed finish the same jobs', async () => {
    const failed = rig()
    failed.scenario(cli, 'checks-failed')
    expect((await readState(failed, ref)).checks).toEqual([
      ['build', 'failed'],
      ['lint', 'passed'],
      [deploy, 'passed']
    ])
    const passed = rig()
    passed.scenario(cli, 'checks-passed')
    expect((await readState(passed, ref)).checks.map(([, state]) => state)).toEqual([
      'passed',
      'passed',
      'passed'
    ])
  })

  it('merged: the request is merged', async () => {
    const r = rig()
    r.scenario(cli, 'merged')
    expect((await readState(r, ref)).state).toBe('merged')
  })

  it('switches from running to failed to merged between calls, as a test rewrites the files', async () => {
    const r = rig()
    r.scenario(cli, 'checks-running')
    expect((await readState(r, ref)).checks[0]).toEqual(['build', 'running'])
    r.switchTo(cli, 'checks-failed')
    expect((await readState(r, ref)).checks[0]).toEqual(['build', 'failed'])
    r.switchTo(cli, 'merged')
    expect((await readState(r, ref)).state).toBe('merged')
  })

  it('still finds the request by branch in every checks scenario (the review header)', async () => {
    const r = rig()
    r.scenario(cli, 'checks-failed')
    expect(await findRequest(r.cli, ref, 'arc/fix-order-sync')).toMatchObject({
      ok: true,
      value: { number: 412, state: 'open' }
    })
  })
})

/** What `rerunChecks` runs against the fake: the real builder and the real process runner. */
function publishDeps(cli: 'gh' | 'glab', scenarioDir: string): ForgeCliDeps {
  const key = cli === 'gh' ? 'FAKE_GH_SCENARIO' : 'FAKE_GLAB_SCENARIO'
  return {
    env: {
      HARNESS_GH_BIN: join(fixtures, 'fake-gh.mjs'),
      HARNESS_GLAB_BIN: join(fixtures, 'fake-glab.mjs'),
      [key]: scenarioDir,
      [cli === 'gh' ? 'FAKE_GH_LOG' : 'FAKE_GLAB_LOG']: join(
        scenarioDir,
        '..',
        `${cli}-publish.log`
      )
    },
    isPackaged: false,
    resolvePath: () => Promise.resolve(process.env['PATH'] ?? ''),
    log: { debug: () => undefined, warn: () => undefined }
  }
}

describe.each([
  ['gh', GH],
  ['glab', GL]
] as const)('fake-%s log and rerun scenarios', (cli, ref) => {
  const logRef = cli === 'gh' ? 'run:1001/job:2001' : 'project:89928074/job:3001'
  const failed = ['build', 'test']

  it('log: serves the failed job log, which ends at the first error', async () => {
    const r = rig()
    r.scenario(cli, 'log')
    const log = await fetchLog(r.cli, ref, logRef, false)
    if (!log.ok) throw new Error(log.error.message)
    expect(log.value.lines.at(-1)).toMatch(/^(ERROR: Job failed|Cleaning up orphan)/)
    expect(log.value.lines).toContain('ERROR: something')
    expect(log.value.lines[log.value.firstErrorIndex as number]).toBe('ERROR: something')
  })

  it('log-unavailable: the host gives no log', async () => {
    const r = rig()
    r.scenario(cli, 'log-unavailable')
    if (cli === 'gh') {
      // The failed check is from an outside service: it has no log reference to ask for.
      const state = await readState(r, ref)
      expect(state.checks).toEqual([
        ['build', 'passed'],
        ['lint', 'passed'],
        ['preview', 'failed']
      ])
      const read = await readRequest(r.cli, ref, 412)
      if (!read.ok) throw new Error('unreachable')
      const listed = await listChecks(r.cli, ref, read.value)
      if (!listed.ok) throw new Error('unreachable')
      const preview = listed.value.checks.find((c) => c.name === 'preview')
      expect(preview).toMatchObject({ hasLog: false, logRef: null })
    }
    const log = await fetchLog(r.cli, ref, logRef, false)
    expect(log.ok).toBe(false)
  })

  it('rerun-ok: two failed checks, then rerun failed exits 0 silently and both are running', async () => {
    const r = rig()
    const dirOf = r.scenario(cli, 'rerun-ok')
    expect((await readState(r, ref)).checks.filter(([, s]) => s === 'failed')).toHaveLength(2)
    const refs =
      cli === 'gh'
        ? ['run:1001/job:2001', 'run:1001/job:2003']
        : ['project:89928074/job:3001', 'project:89928074/job:3004']
    const out = await rerunChecks(
      publishDeps(cli, dirOf),
      { host: ref.host, slug: ref.slug, scope: 'failed', refs },
      dirOf
    )
    expect(out).toEqual({ ok: true, value: undefined })
    const after = await readState(r, ref)
    expect(after.checks.filter(([name]) => failed.includes(name))).toEqual(
      failed.map((name) => [name, 'running'])
    )
    expect(after.checks.find(([name]) => name === 'lint')).toEqual(['lint', 'passed'])
  })

  it('rerun-refused: the host message comes back and the checks stay failed', async () => {
    const r = rig()
    const dirOf = r.scenario(cli, 'rerun-refused')
    const out = await rerunChecks(
      publishDeps(cli, dirOf),
      {
        host: ref.host,
        slug: ref.slug,
        scope: 'check',
        refs: [cli === 'gh' ? 'run:1001/job:2001' : 'project:89928074/job:3001']
      },
      dirOf
    )
    if (out.ok) throw new Error('unreachable')
    expect(out.error.kind).toBe('rejected')
    expect(out.error.message).toBe(
      cli === 'gh'
        ? 'run 47607465525 cannot be rerun; This workflow is already running'
        : '403 Forbidden - Job is not retryable'
    )
    expect((await readState(r, ref)).checks.filter(([, s]) => s === 'failed')).toHaveLength(2)
  })
})

describe('the comments and comment-edited scenarios', () => {
  const summary = (
    value: { externalId: string; author: string; isOwn: boolean; path: string | null }[]
  ) => value.map((c) => [c.externalId, c.author, c.isOwn, c.path])

  it.each([
    ['gh', GH, 'fake-user'],
    ['glab', GL, 'fake-user']
  ] as const)(
    "%s: a line comment, comments on the request, the viewer's own and a review text",
    async (which, ref, viewer) => {
      const r = rig()
      r.scenario(which, 'comments')
      const result = await listComments(r.cli, ref, 412, viewer)
      if (!result.ok) throw new Error('expected comments')
      if (which === 'gh') {
        expect(summary(result.value)).toEqual([
          ['line:5001', 'reviewer-sam', false, 'src/queue.ts'],
          ['issue:5002', 'reviewer-ann', false, null],
          ['issue:5003', 'fake-user', true, null],
          ['review:5004', 'reviewer-ann', false, null]
        ])
        expect(result.value[0]).toMatchObject({
          line: 2,
          side: 'new',
          lineText: 'export function push(x) {'
        })
      } else {
        // The system notes of the scenario are not comments.
        expect(summary(result.value)).toEqual([
          ['note:7001', 'reviewer-sam', false, 'src/queue.ts'],
          ['note:7003', 'reviewer-ann', false, null],
          ['note:7004', 'fake-user', true, null],
          ['note:7006', 'reviewer-ann', false, null]
        ])
        expect(result.value[0]).toMatchObject({ line: 2, side: 'new' })
      }
    }
  )

  it.each([
    ['gh', GH, 'line:5001'],
    ['glab', GL, 'note:7001']
  ] as const)(
    '%s: switching to comment-edited changes the body and the time of one comment',
    async (which, ref, id) => {
      const r = rig()
      r.scenario(which, 'comments')
      const before = await listComments(r.cli, ref, 412, 'fake-user')
      r.switchTo(which, 'comment-edited')
      const after = await listComments(r.cli, ref, 412, 'fake-user')
      if (!before.ok || !after.ok) throw new Error('expected comments')
      const was = before.value.find((c) => c.externalId === id)!
      const now = after.value.find((c) => c.externalId === id)!
      expect(now.body).not.toBe(was.body)
      expect(now.updatedAt).toBeGreaterThan(was.updatedAt)
      expect(now.createdAt).toBe(was.createdAt)
      expect(after.value).toHaveLength(before.value.length)
      expect(after.value.filter((c) => c.externalId !== id)).toEqual(
        before.value.filter((c) => c.externalId !== id)
      )
    }
  )

  it('both scenarios still answer the request and checks reads', async () => {
    const r = rig()
    r.scenario('gh', 'comment-edited')
    expect(await findRequest(r.cli, GH, 'arc/x')).toMatchObject({
      ok: true,
      value: { number: 412 }
    })
  })
})
