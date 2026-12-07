// @spec: 017-pull-requests-and-ci
import { cpSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ForgeCliDeps } from '../../../src/main/forge/forge-cli'
import {
  CREATE_TIMEOUT_MS,
  DESCRIPTION_PLACEHOLDER,
  buildCreateCommand,
  buildRerunCommands,
  createRequest,
  previewCreateCommand,
  rerunChecks
} from '../../../src/main/forge/forge-publish'
import type { CreateRequestInput } from '../../../src/main/forge/forge-publish'
import { useTempDir } from '../helpers/temp-dir'
import { fixture, scriptedExec } from './forge-rig'
import type { Answer } from './forge-rig'

const GH: CreateRequestInput = {
  host: 'github',
  slug: 'arc-test/api',
  base: 'dev',
  head: 'arc/fix-sync',
  title: 'Fix order sync retries',
  body: '- Retry with backoff\n\nCloses `$HOME` "quoted"',
  draft: false
}
const GL: CreateRequestInput = { ...GH, host: 'gitlab' }

function deps(answer: (args: string[]) => Answer, env: NodeJS.ProcessEnv = {}) {
  const { exec, calls } = scriptedExec((args) => answer(args))
  const log = { debug: vi.fn(), warn: vi.fn() }
  const runtime: ForgeCliDeps = {
    exec,
    env: { HARNESS_GH_BIN: '/fake/gh', HARNESS_GLAB_BIN: '/fake/glab', ...env },
    isPackaged: false,
    resolvePath: () => Promise.resolve('/resolved/bin:/usr/bin'),
    log
  }
  return { runtime, calls, log }
}

describe('buildCreateCommand', () => {
  it('GitHub: the recorded argv of spike F3, body on stdin', () => {
    const c = buildCreateCommand(GH)
    expect(c.binary).toBe('gh')
    expect(c.args).toEqual([
      'pr',
      'create',
      '--repo',
      'arc-test/api',
      '--base',
      'dev',
      '--head',
      'arc/fix-sync',
      '--title',
      'Fix order sync retries',
      '--body-file',
      '-'
    ])
    expect(c.stdin).toBe(GH.body)
    expect(c.args).not.toContain(GH.body)
  })

  it('GitLab: the description is one argv element, nothing on stdin, --yes last', () => {
    const c = buildCreateCommand(GL)
    expect(c.binary).toBe('glab')
    expect(c.args).toEqual([
      'mr',
      'create',
      '--repo',
      'arc-test/api',
      '--source-branch',
      'arc/fix-sync',
      '--target-branch',
      'dev',
      '--title',
      'Fix order sync retries',
      '--description',
      GL.body,
      '--yes'
    ])
    expect(c.stdin).toBeNull()
  })

  it('the draft flag is added on both hosts, and only when asked for', () => {
    expect(buildCreateCommand({ ...GH, draft: true }).args).toContain('--draft')
    expect(buildCreateCommand({ ...GH, draft: false }).args).not.toContain('--draft')
    const gitlab = buildCreateCommand({ ...GL, draft: true }).args
    expect(gitlab).toContain('--draft')
    // glab adds the "Draft:" prefix itself, so the title is passed as written.
    expect(gitlab[gitlab.indexOf('--title') + 1]).toBe('Fix order sync retries')
    expect(gitlab.at(-1)).toBe('--yes')
    expect(buildCreateCommand({ ...GL, draft: false }).args).not.toContain('--draft')
  })

  it('shows the command shell-quoted, with the GitLab description left out', () => {
    expect(buildCreateCommand(GH).display).toBe(
      "gh pr create --repo arc-test/api --base dev --head arc/fix-sync --title 'Fix order sync retries' --body-file -"
    )
    const gitlab = buildCreateCommand({ ...GL, draft: true, title: "It's fixed" }).display
    expect(gitlab).toBe(
      `glab mr create --repo arc-test/api --source-branch arc/fix-sync --target-branch dev --title 'It'\\''s fixed' --description ${DESCRIPTION_PLACEHOLDER} --draft --yes`
    )
    expect(gitlab).not.toContain('Retry with backoff')
  })

  it('the preview is derived from the same builder as the run, whatever the body', () => {
    for (const input of [GH, GL, { ...GH, draft: true }, { ...GL, draft: true }]) {
      const { body, ...withoutBody } = input
      expect(body).not.toBe('')
      const run = buildCreateCommand(input)
      expect(previewCreateCommand(withoutBody)).toBe(run.display)
      expect(previewCreateCommand(withoutBody)).toBe(
        buildCreateCommand({ ...input, body: 'another body' }).display
      )
    }
  })

  it('refuses values the hosts do not take, so nothing from the renderer can start a flag', () => {
    expect(() => buildCreateCommand({ ...GH, slug: '--web' })).toThrow()
    expect(() => buildCreateCommand({ ...GH, slug: 'only-one-part' })).toThrow()
    expect(() => buildCreateCommand({ ...GL, slug: 'group/project' })).not.toThrow()
    expect(() => buildCreateCommand({ ...GH, base: '--body' })).toThrow()
    expect(() => buildCreateCommand({ ...GH, base: 'a..b' })).toThrow()
    expect(() => buildCreateCommand({ ...GH, base: 'release/1.2' })).not.toThrow()
    expect(() => buildCreateCommand({ ...GH, head: 'main' })).toThrow()
    expect(() => buildCreateCommand({ ...GH, head: 'arc/x y' })).toThrow()
    expect(() => buildCreateCommand({ ...GH, title: 'two\nlines' })).toThrow()
  })
})

describe('createRequest', () => {
  it('GitHub: runs the built argv with the body on stdin, in the project folder, within 60 s', async () => {
    const { runtime, calls, log } = deps(() => ({
      stdout: fixture('gh', 'f3-create-ready.stdout.txt')
    }))
    const out = await createRequest(runtime, GH, '/repo/api')
    expect(out).toEqual({
      ok: true,
      value: {
        number: 2,
        url: 'https://github.com/scratch-owner/arc-forge-scratch/pull/2'
      }
    })
    expect(calls).toHaveLength(1)
    const [call] = calls
    expect(call?.file).toBe('/fake/gh')
    // The preview and the run come from one builder: the arguments are exactly the displayed command's.
    expect(call?.args).toEqual(buildCreateCommand(GH).args)
    expect(call?.options).toMatchObject({
      input: GH.body,
      cwd: '/repo/api',
      timeout: CREATE_TIMEOUT_MS
    })
    expect(CREATE_TIMEOUT_MS).toBe(60_000)
    expect(call?.options.env['PATH']).toBe('/resolved/bin:/usr/bin')
    expect(call?.options.env['GH_PROMPT_DISABLED']).toBe('1')
    expect(log.debug).toHaveBeenCalledWith('forge: github call finished (exit 0)')
  })

  it('GitLab: no stdin, the description on argv, and the number comes from the printed address', async () => {
    const { runtime, calls } = deps(() => ({
      stdout: fixture('glab', 'f3-create-draft.stdout.txt'),
      stderr: fixture('glab', 'f3-create-draft.stderr.txt')
    }))
    const out = await createRequest(runtime, { ...GL, draft: true }, '/repo/api')
    expect(out).toEqual({
      ok: true,
      value: {
        number: 1,
        url: 'https://gitlab.com/scratch-owner/arc-forge-scratch/-/merge_requests/1'
      }
    })
    expect(calls[0]?.file).toBe('/fake/glab')
    expect(calls[0]?.args).toEqual(buildCreateCommand({ ...GL, draft: true }).args)
    expect(calls[0]?.options).not.toHaveProperty('input')
    expect(calls[0]?.options.env['NO_PROMPT']).toBe('1')
  })

  it('a duplicate on GitHub is refused with the host message and the existing address', async () => {
    const { runtime } = deps(() => ({
      exitCode: 1,
      stderr: fixture('gh', 'f3-create-duplicate.stderr.txt')
    }))
    expect(await createRequest(runtime, GH, '/repo/api')).toMatchObject({
      ok: false,
      error: {
        kind: 'rejected',
        exitCode: 1,
        message:
          'a pull request for branch "arc/f3-scratch" into branch "main" already exists:\nhttps://github.com/scratch-owner/arc-forge-scratch/pull/1'
      }
    })
  })

  it('a duplicate on GitLab is refused with the 409 text, not the recovery-file lines', async () => {
    const { runtime } = deps(() => ({
      exitCode: 1,
      stderr: fixture('glab', 'f3-create-duplicate.stderr.txt')
    }))
    const out = await createRequest(runtime, GL, '/repo/api')
    expect(out).toMatchObject({ ok: false, error: { kind: 'rejected', exitCode: 1 } })
    if (out.ok) throw new Error('unreachable')
    expect(out.error.message).toBe(
      '409 {message: [Another open merge request already exists for this source branch: !1]}.'
    )
    expect(out.error.message).not.toContain('recovery')
  })

  it('a branch that is not on the remote is refused with the host message', async () => {
    const { runtime } = deps(() => ({
      exitCode: 1,
      stderr: fixture('glab', 'f3-create-unpushed-branch.stderr.txt')
    }))
    const out = await createRequest(runtime, GL, '/repo/api')
    if (out.ok) throw new Error('unreachable')
    expect(out.error.message).toContain('source_branch: [does not exist]')
  })

  it('a gh warning about uncommitted changes does not hide the reason', async () => {
    const { runtime } = deps(() => ({
      exitCode: 1,
      stderr: 'Warning: 3 uncommitted changes\npull request create failed: GraphQL: boom\n'
    }))
    const out = await createRequest(runtime, GH, '/repo/api')
    if (out.ok) throw new Error('unreachable')
    expect(out.error.message).toBe('pull request create failed: GraphQL: boom')
  })

  it('signed out and offline keep their own kinds', async () => {
    const signedOut = deps(() => ({
      exitCode: 4,
      stderr: 'To get started with GitHub CLI, please run:  gh auth login'
    }))
    expect(await createRequest(signedOut.runtime, GH, '/repo/api')).toMatchObject({
      ok: false,
      error: { kind: 'not-signed-in', message: 'You are not signed in.' }
    })
    const offline = deps(() => ({
      exitCode: 1,
      stderr: 'Post "https://api.github.com/graphql": dial tcp: lookup api.github.com: no such host'
    }))
    expect(await createRequest(offline.runtime, GH, '/repo/api')).toMatchObject({
      ok: false,
      error: { kind: 'network' }
    })
  })

  it('success without an address, a timeout and a missing program are failures', async () => {
    expect(
      await createRequest(deps(() => ({ stdout: 'created!\n' })).runtime, GH, '/repo/api')
    ).toMatchObject({ ok: false, error: { kind: 'rejected' } })
    expect(
      await createRequest(deps(() => ({ exitCode: null, timedOut: true })).runtime, GH, '/r')
    ).toMatchObject({ ok: false, error: { kind: 'timeout' } })
    expect(
      await createRequest(deps(() => ({ exitCode: null, errorCode: 'ENOENT' })).runtime, GH, '/r')
    ).toMatchObject({ ok: false, error: { kind: 'not-installed' } })
  })

  it('an address on another host is not taken for the created request', async () => {
    const { runtime } = deps(() => ({ stdout: 'https://evil.example/o/r/pull/9\n' }))
    expect(await createRequest(runtime, GH, '/repo/api')).toMatchObject({ ok: false })
  })

  it('runs nothing without a named double under Vitest or E2E, and never a real binary', async () => {
    const { exec, calls } = scriptedExec(() => ({ stdout: 'x' }))
    const out = await createRequest(
      {
        exec,
        env: { VITEST: 'true' },
        isPackaged: false,
        resolvePath: () => Promise.resolve('/usr/bin'),
        log: { debug: vi.fn(), warn: vi.fn() }
      },
      GH,
      '/repo/api'
    )
    expect(out).toMatchObject({ ok: false, error: { kind: 'not-installed' } })
    expect(calls).toHaveLength(0)
  })

  it('logs the host, the exit code and the error kind only', async () => {
    const { runtime, log } = deps(() => ({
      exitCode: 1,
      stderr: 'PRIVATE-STDERR already exists https://github.com/o/r/pull/1'
    }))
    await createRequest(
      runtime,
      { ...GH, title: 'PRIVATE-TITLE', body: 'PRIVATE-BODY' },
      '/private/dir'
    )
    const logged = JSON.stringify([...log.debug.mock.calls, ...log.warn.mock.calls])
    expect(logged).toContain('forge: github call failed (rejected, exit 1)')
    for (const secret of ['PRIVATE', 'o/r', '/private/dir', 'arc/fix-sync']) {
      expect(logged).not.toContain(secret)
    }
  })
})

describe('createRequest against the fake gh and glab (real child processes)', () => {
  const fixtures = resolve('tests/e2e/fixtures')
  const dir = useTempDir('arc-publish-')

  function rig(cli: 'gh' | 'glab', scenario: string) {
    const base = dir()
    const target = join(base, scenario)
    cpSync(join(fixtures, `${cli}-scenarios`, scenario), target, { recursive: true })
    const logFile = join(base, `${cli}.log`)
    const runtime: ForgeCliDeps = {
      env: {
        HARNESS_GH_BIN: join(fixtures, 'fake-gh.mjs'),
        HARNESS_GLAB_BIN: join(fixtures, 'fake-glab.mjs'),
        FAKE_GH_SCENARIO: target,
        FAKE_GLAB_SCENARIO: target,
        FAKE_GH_LOG: logFile,
        FAKE_GLAB_LOG: logFile
      },
      isPackaged: false,
      resolvePath: () => Promise.resolve(process.env['PATH'] ?? ''),
      log: { debug: () => undefined, warn: () => undefined }
    }
    const lines = (): Array<{ argv: string[]; exit: number; stdin?: string }> =>
      readFileSync(logFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { argv: string[]; exit: number; stdin?: string })
    return { runtime, lines }
  }

  it('create-ok on GitHub numbers the requests and the fake received the body on stdin', async () => {
    const r = rig('gh', 'create-ok')
    const first = await createRequest(r.runtime, GH, dir())
    const second = await createRequest(r.runtime, { ...GH, body: 'second' }, dir())
    expect(first).toEqual({
      ok: true,
      value: { number: 412, url: 'https://github.com/arc-test/api/pull/412' }
    })
    expect(second).toMatchObject({ ok: true, value: { number: 413 } })
    expect(r.lines()[0]).toMatchObject({
      argv: buildCreateCommand(GH).args,
      exit: 0,
      stdin: GH.body
    })
    expect(r.lines()[1]?.stdin).toBe('second')
  })

  it('create-ok on GitLab prints the merge request address; the body is on argv', async () => {
    const r = rig('glab', 'create-ok')
    expect(await createRequest(r.runtime, { ...GL, draft: true }, dir())).toEqual({
      ok: true,
      value: { number: 412, url: 'https://gitlab.com/arc-test/api/-/merge_requests/412' }
    })
    expect(r.lines()[0]?.argv).toContain(GL.body)
  })

  it('create-rejected and create-duplicate give the host message on both hosts', async () => {
    const messages: string[] = []
    for (const [cli, input] of [
      ['gh', GH],
      ['glab', GL]
    ] as const) {
      for (const scenario of ['create-rejected', 'create-duplicate']) {
        const out = await createRequest(rig(cli, scenario).runtime, input, dir())
        expect(out).toMatchObject({ ok: false, error: { kind: 'rejected', exitCode: 1 } })
        if (!out.ok) messages.push(out.error.message)
      }
    }
    expect(messages[0]).toContain('GraphQL')
    expect(messages[1]).toContain('already exists')
    expect(messages[2]).toContain('source_branch: [does not exist]')
    expect(messages[3]).toContain('Another open merge request already exists')
  })
})

describe('buildRerunCommands', () => {
  const gh = (scope: 'check' | 'failed', refs: string[]) =>
    buildRerunCommands({ host: 'github', slug: 'arc-test/api', scope, refs })
  const gl = (scope: 'check' | 'failed', refs: string[]) =>
    buildRerunCommands({ host: 'gitlab', slug: 'arc-test/api', scope, refs })

  it('GitHub, one check: gh run rerun --job <job> (spike F3)', () => {
    expect(gh('check', ['run:1001/job:2001'])).toEqual([
      { binary: 'gh', args: ['run', 'rerun', '--job', '2001', '--repo', 'arc-test/api'] }
    ])
  })

  it('GitHub, failed checks: gh run rerun <run> --failed, once for each distinct run', () => {
    expect(gh('failed', ['run:1001/job:2001', 'run:1001/job:2003', 'run:1002/job:2004'])).toEqual([
      { binary: 'gh', args: ['run', 'rerun', '1001', '--repo', 'arc-test/api', '--failed'] },
      { binary: 'gh', args: ['run', 'rerun', '1002', '--repo', 'arc-test/api', '--failed'] }
    ])
  })

  it('GitLab: each job is retried with a POST to its own project, whether one or all failed', () => {
    const post = (job: string) => ({
      binary: 'glab',
      args: ['api', '-X', 'POST', `projects/89928074/jobs/${job}/retry`]
    })
    expect(gl('check', ['project:89928074/job:3001'])).toEqual([post('3001')])
    expect(gl('failed', ['project:89928074/job:3001', 'project:89928074/job:3004'])).toEqual([
      post('3001'),
      post('3004')
    ])
  })

  it('refuses a repository or a ref that is not shaped as forge-read writes it', () => {
    expect(() =>
      buildRerunCommands({ host: 'github', slug: '--web', scope: 'check', refs: ['run:1/job:2'] })
    ).toThrow()
    expect(() => gh('check', ['run:1/job:2; rm'])).toThrow()
    expect(() => gh('check', ['project:1/job:2'])).toThrow()
    expect(() => gl('check', ['run:1/job:2'])).toThrow()
    expect(() => gh('check', [])).toThrow()
    expect(() => gh('check', ['run:1/job:2', 'run:1/job:3'])).toThrow()
  })
})

describe('rerunChecks', () => {
  const input = {
    host: 'github',
    slug: 'arc-test/api',
    scope: 'failed',
    refs: ['run:1001/job:2001', 'run:1002/job:2004']
  } as const

  it('GitHub: succeeds on exit 0 with no output, one call per run, stdin closed, in the project folder', async () => {
    const { runtime, calls, log } = deps(() => ({}))
    expect(await rerunChecks(runtime, input, '/repo/api')).toEqual({ ok: true, value: undefined })
    expect(calls.map((c) => c.args)).toEqual([
      ['run', 'rerun', '1001', '--repo', 'arc-test/api', '--failed'],
      ['run', 'rerun', '1002', '--repo', 'arc-test/api', '--failed']
    ])
    for (const call of calls) {
      expect(call.file).toBe('/fake/gh')
      expect(call.options).not.toHaveProperty('input')
      expect(call.options).toMatchObject({ cwd: '/repo/api', timeout: CREATE_TIMEOUT_MS })
      expect(call.options.env['GH_PROMPT_DISABLED']).toBe('1')
    }
    expect(log.debug).toHaveBeenCalledWith('forge: github call finished (exit 0)')
  })

  it('GitHub: a running workflow is refused in the host words (spike F3), and the run stops there', async () => {
    const { runtime, calls } = deps(() => ({
      exitCode: 1,
      stderr: fixture('gh', 'f3-rerun-failed-while-running.stderr.txt')
    }))
    expect(await rerunChecks(runtime, input, '/repo/api')).toMatchObject({
      ok: false,
      error: {
        kind: 'rejected',
        exitCode: 1,
        message: 'run 47607465525 cannot be rerun; This workflow is already running'
      }
    })
    expect(calls).toHaveLength(1)
  })

  it('GitLab: a 403 is a refusal with the host message, not a rate limit', async () => {
    const { runtime, calls } = deps(() => ({
      exitCode: 1,
      stdout: fixture('glab', 'f3-retry-running.stdout.txt'),
      stderr: fixture('glab', 'f3-retry-running.stderr.txt')
    }))
    const out = await rerunChecks(
      runtime,
      { host: 'gitlab', slug: 'arc-test/api', scope: 'check', refs: ['project:89928074/job:3001'] },
      '/repo/api'
    )
    expect(out).toMatchObject({
      ok: false,
      error: { kind: 'rejected', exitCode: 1, message: '403 Forbidden - Job is not retryable' }
    })
    expect(calls[0]?.args).toEqual(['api', '-X', 'POST', 'projects/89928074/jobs/3001/retry'])
  })

  it('GitLab: a retry that works prints the new job, which is not needed', async () => {
    const { runtime } = deps(() => ({ stdout: fixture('glab', 'f3-retry-failed.stdout.json') }))
    expect(
      await rerunChecks(
        runtime,
        { host: 'gitlab', slug: 'arc-test/api', scope: 'failed', refs: ['project:1/job:2'] },
        '/repo/api'
      )
    ).toEqual({ ok: true, value: undefined })
  })

  it('a real rate limit stays a rate limit, and signed out stays signed out', async () => {
    const limited = deps(() => ({ exitCode: 1, stderr: 'HTTP 403: API rate limit exceeded' }))
    expect(await rerunChecks(limited.runtime, input, '/repo/api')).toMatchObject({
      ok: false,
      error: { kind: 'rate-limited' }
    })
    const out = deps(() => ({
      exitCode: 4,
      stderr: 'To get started with GitHub CLI, please run:  gh auth login'
    }))
    expect(await rerunChecks(out.runtime, input, '/repo/api')).toMatchObject({
      ok: false,
      error: { kind: 'not-signed-in' }
    })
  })

  it('names only the host, the exit code and the error kind in the log', async () => {
    const { runtime, log } = deps(() => ({
      exitCode: 1,
      stderr: fixture('gh', 'f3-rerun-failed-while-running.stderr.txt')
    }))
    await rerunChecks(runtime, input, '/repo/api')
    expect(log.warn).toHaveBeenCalledWith('forge: github call failed (rejected, exit 1)')
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('47607465525')
  })

  it('no program named for the host: not installed, nothing runs', async () => {
    const { runtime, calls } = deps(() => ({}), { HARNESS_GH_BIN: '' })
    expect(
      await rerunChecks({ ...runtime, env: { VITEST: '1' } }, input, '/repo/api')
    ).toMatchObject({
      ok: false,
      error: { kind: 'not-installed' }
    })
    expect(calls).toHaveLength(0)
  })
})
