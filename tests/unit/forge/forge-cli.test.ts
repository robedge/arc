// @spec: 017-pull-requests-and-ci
import { describe, expect, it } from 'vitest'
import {
  ForgeNotAllowedError,
  assertForgeReadOnly,
  classifyFailure,
  createForgeCli,
  forgeEnv,
  forgeTarget
} from '../../../src/main/forge/forge-cli'
import { fixture, scriptedExec, testCli } from './forge-rig'

const repo = ['--repo', 'o/r']

describe('the read-only allowlist', () => {
  const allowed: [string, string[]][] = [
    ['github', ['auth', 'status', '--hostname', 'github.com']],
    [
      'github',
      [
        'pr',
        'list',
        ...repo,
        '--head',
        'arc/fix',
        '--state',
        'all',
        '--json',
        'number,title,url,state,isDraft,baseRefName,headRefOid'
      ]
    ],
    ['github', ['pr', 'view', '12', '-R', 'o/r', '--json', 'number']],
    ['github', ['pr', 'checks', '12', ...repo, '--json', 'bucket,name']],
    ['github', ['run', 'view', '123', ...repo, '--json', 'jobs']],
    ['github', ['api', 'user']],
    ['github', ['api', 'repos/o/r/pulls/12/comments?per_page=100', '--paginate', '--slurp']],
    ['gitlab', ['auth', 'status', '--hostname', 'gitlab.com']],
    ['gitlab', ['mr', 'list', ...repo, '--output', 'json']],
    ['gitlab', ['mr', 'view', '4', ...repo]],
    ['gitlab', ['api', 'projects/g%2Fp/merge_requests?source_branch=arc%2Fx&state=all']],
    ['gitlab', ['api', 'user']]
  ]
  it.each(allowed)('allows %s %j', (host, args) => {
    expect(() => assertForgeReadOnly(host as 'github' | 'gitlab', args)).not.toThrow()
  })

  const refused: [string, string, string[]][] = [
    ['github', 'pr create', ['pr', 'create', ...repo, '--title', 't', '--body-file', '-']],
    ['github', 'pr merge', ['pr', 'merge', '12', ...repo]],
    ['github', 'pr close', ['pr', 'close', '12', ...repo]],
    ['github', 'pr edit', ['pr', 'edit', '12', ...repo, '--title', 'x']],
    ['github', 'pr comment', ['pr', 'comment', '12', ...repo, '--body', 'x']],
    ['github', 'pr review', ['pr', 'review', '12', ...repo, '--approve']],
    ['github', 'run rerun', ['run', 'rerun', '123', ...repo, '--failed']],
    ['github', 'run cancel', ['run', 'cancel', '123', ...repo]],
    ['github', 'api -X POST', ['api', '-X', 'POST', 'repos/o/r/issues']],
    ['github', 'api -XPOST', ['api', '-XPOST', 'repos/o/r/issues']],
    ['github', 'api --method POST', ['api', '--method', 'POST', 'repos/o/r/issues']],
    ['github', 'api --method=POST', ['api', '--method=POST', 'repos/o/r/issues']],
    ['github', 'api -f', ['api', 'repos/o/r/issues', '-f', 'title=x']],
    ['github', 'api -fk=v', ['api', 'repos/o/r/issues', '-fk=v']],
    ['github', 'api -F', ['api', 'repos/o/r/issues', '-F', 'n=1']],
    ['github', 'api --field', ['api', 'repos/o/r/issues', '--field', 'n=1']],
    ['github', 'api --raw-field', ['api', 'repos/o/r/issues', '--raw-field', 'n=1']],
    ['github', 'api --input', ['api', 'repos/o/r/issues', '--input', 'body.json']],
    ['github', 'api --input=', ['api', 'repos/o/r/issues', '--input=body.json']],
    ['github', 'api graphql', ['api', 'graphql']],
    ['github', 'api a full address', ['api', 'https://api.github.com/user']],
    ['github', 'api a path with ..', ['api', 'repos/o/r/../../orgs/x']],
    ['github', 'pr view --web', ['pr', 'view', '12', ...repo, '--web']],
    ['github', 'a call with no repository', ['pr', 'list', '--head', 'x']],
    ['github', 'a flag value that is a flag', ['pr', 'list', ...repo, '--head', '--web']],
    ['github', 'a stray argument', ['pr', 'list', ...repo, 'extra']],
    ['github', 'auth login', ['auth', 'login']],
    ['github', 'auth status on another host', ['auth', 'status', '--hostname', 'ghe.corp.com']],
    ['gitlab', 'mr create', ['mr', 'create', ...repo, '--title', 't']],
    ['gitlab', 'mr merge', ['mr', 'merge', '4', ...repo]],
    ['gitlab', 'mr close', ['mr', 'close', '4', ...repo]],
    ['gitlab', 'mr note', ['mr', 'note', '4', ...repo, '-m', 'x']],
    ['gitlab', 'ci retry', ['ci', 'retry', '55']],
    ['gitlab', 'api -X POST', ['api', '-X', 'POST', 'projects/1/jobs/2/' + 'x']],
    ['gitlab', 'api --method POST', ['api', '--method', 'POST', 'projects/1/jobs/2/x']],
    ['gitlab', 'api -f', ['api', 'projects/1/merge_requests', '-f', 'title=x']],
    ['gitlab', 'api --input', ['api', 'projects/1/merge_requests', '--input', 'b.json']],
    ['gitlab', 'api graphql', ['api', 'graphql']]
  ]
  it.each(refused)('refuses %s %s', (host, _name, args) => {
    expect(() => assertForgeReadOnly(host as 'github' | 'gitlab', args)).toThrow(
      ForgeNotAllowedError
    )
  })

  it('never reaches the process runner with a refused command', async () => {
    const { exec, calls } = scriptedExec(() => ({}))
    const { cli } = testCli(exec)
    await expect(cli.run('github', ['pr', 'create', ...repo])).rejects.toBeInstanceOf(
      ForgeNotAllowedError
    )
    await expect(cli.run('gitlab', ['api', '-X', 'POST', 'projects/1/x'])).rejects.toBeInstanceOf(
      ForgeNotAllowedError
    )
    expect(calls).toEqual([])
  })
})

describe('which program runs', () => {
  it('uses a named double unless the app is packaged', () => {
    expect(forgeTarget({ HARNESS_GH_BIN: '/x/gh' }, 'github', false)).toEqual({
      binary: '/x/gh',
      fake: true
    })
    expect(forgeTarget({ HARNESS_GLAB_BIN: '/x/glab' }, 'gitlab', false)).toEqual({
      binary: '/x/glab',
      fake: true
    })
    expect(forgeTarget({ HARNESS_GH_BIN: '/x/gh' }, 'github', true)).toEqual({
      binary: 'gh',
      fake: false
    })
  })

  it('runs nothing under e2e or Vitest unless a double is named', () => {
    expect(forgeTarget({ HARNESS_E2E: '1' }, 'github', false)).toBeUndefined()
    expect(forgeTarget({ VITEST: 'true' }, 'gitlab', false)).toBeUndefined()
    expect(forgeTarget({ HARNESS_E2E: '1', HARNESS_GH_BIN: '/x/gh' }, 'github', false)?.fake).toBe(
      true
    )
    expect(forgeTarget({}, 'github', true)).toEqual({ binary: 'gh', fake: false })
  })

  it('refuses to start a real binary under Vitest: the real process runner is never reached', async () => {
    // process.env here is Vitest's: no double is named, so the target is off and no process starts.
    const { exec, calls } = scriptedExec(() => ({}))
    const cli = createForgeCli({
      exec,
      isPackaged: false,
      resolvePath: () => Promise.resolve('/bin'),
      log: { debug: () => undefined, warn: () => undefined }
    })
    expect(cli.enabled('github')).toBe(false)
    const result = await cli.run('github', ['auth', 'status'])
    expect(result).toMatchObject({ ok: false, error: { kind: 'not-installed' } })
    expect(calls).toEqual([])
  })
})

describe('a call', () => {
  it('runs the program with the resolved PATH, a minimal environment and no repository as its folder', async () => {
    const { exec, calls } = scriptedExec(() => ({ stdout: '[]' }))
    const { cli } = testCli(exec, {
      HOME: '/home/u',
      GH_TOKEN: 'secret-token',
      GITHUB_TOKEN: 'secret-token',
      ANTHROPIC_API_KEY: 'secret-key',
      FAKE_GH_SCENARIO: '/scenario',
      FAKE_GLAB_SCENARIO: '/other'
    })
    const out = await cli.run('github', ['pr', 'list', ...repo, '--head', 'arc/x'])
    expect(out).toMatchObject({ ok: true, value: { stdout: '[]', exitCode: 0 } })
    const call = calls[0]!
    expect(call.file).toBe('/fake/gh')
    expect(call.args).toEqual(['pr', 'list', ...repo, '--head', 'arc/x'])
    expect(call.options.timeout).toBe(20_000)
    expect(call.options.maxBuffer).toBe(20 * 1024 * 1024)
    expect(call.options.env).toEqual({
      HOME: '/home/u',
      PATH: '/resolved/bin:/usr/bin',
      NO_COLOR: '1',
      GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1',
      FAKE_GH_SCENARIO: '/scenario'
    })
    expect(call.options.cwd).not.toBe(process.cwd())
  })

  it('has glab prompt-free and passes only its own double variables', () => {
    const env = forgeEnv(
      'gitlab',
      { FAKE_GLAB_LOG: '/l', FAKE_GH_LOG: '/g', HOME: '/h' },
      '/p',
      true
    )
    expect(env).toEqual({
      HOME: '/h',
      PATH: '/p',
      NO_COLOR: '1',
      NO_PROMPT: '1',
      GLAB_CHECK_UPDATE: 'false',
      FAKE_GLAB_LOG: '/l'
    })
    expect(forgeEnv('gitlab', { FAKE_GLAB_LOG: '/l' }, '/p', false)).not.toHaveProperty(
      'FAKE_GLAB_LOG'
    )
  })

  it('says the tool is not installed when the program is not found', async () => {
    const { exec } = scriptedExec(() => ({ exitCode: null, errorCode: 'ENOENT' }))
    const { cli } = testCli(exec)
    expect(await cli.run('github', ['api', 'user'])).toMatchObject({
      ok: false,
      error: { kind: 'not-installed' }
    })
  })

  it('reports a timeout, and a cut output as a truncated result', async () => {
    const timed = testCli(scriptedExec(() => ({ exitCode: null, timedOut: true })).exec)
    expect(await timed.cli.run('github', ['api', 'user'])).toMatchObject({
      ok: false,
      error: { kind: 'timeout' }
    })
    const big = testCli(
      scriptedExec(() => ({ exitCode: null, stdout: 'abc', truncated: true })).exec
    )
    expect(await big.cli.run('github', ['api', 'user'])).toMatchObject({
      ok: true,
      value: { stdout: 'abc', truncated: true }
    })
  })

  it('uses the longer timeout for a log when asked', async () => {
    const { exec, calls } = scriptedExec(() => ({}))
    await testCli(exec).cli.run('github', ['api', 'user'], { timeoutMs: 60_000 })
    expect(calls[0]!.options.timeout).toBe(60_000)
  })
})

describe('failures are told apart (recorded output of gh 2.83.1 and glab 1.92.1)', () => {
  it('gh: signed out is exit 4, offline is a transport error, anything else is a rejection', () => {
    expect(classifyFailure('github', 4, fixture('gh', 'pr-list-signed-out.stderr.txt'))).toBe(
      'not-signed-in'
    )
    expect(classifyFailure('github', 1, fixture('gh', 'pr-list-offline.stderr.txt'))).toBe(
      'network'
    )
    expect(classifyFailure('github', 1, fixture('gh', 'api-offline.stderr.txt'))).toBe('network')
    expect(classifyFailure('github', 1, fixture('gh', 'f3-create-duplicate.stderr.txt'))).toBe(
      'rejected'
    )
  })

  it('glab: Unauthenticated and No token found are signed out; transport errors are network', () => {
    expect(classifyFailure('gitlab', 1, fixture('glab', 'api-signed-out.stderr.txt'))).toBe(
      'not-signed-in'
    )
    expect(classifyFailure('gitlab', 1, fixture('glab', 'api-user-offline.stderr.txt'))).toBe(
      'network'
    )
    expect(classifyFailure('gitlab', 1, fixture('glab', 'api-404.stderr.txt'))).toBe('rejected')
  })

  it('a failed call carries the kind, the exit code and the host message, and logs only the kind and code', async () => {
    const { exec } = scriptedExec(() => ({
      exitCode: 1,
      stderr: fixture('gh', 'f3-create-duplicate.stderr.txt')
    }))
    const { cli, log } = testCli(exec)
    const out = await cli.run('github', ['pr', 'list', ...repo, '--head', 'arc/x'])
    expect(out).toMatchObject({ ok: false, error: { kind: 'rejected', exitCode: 1 } })
    if (out.ok) throw new Error('unreachable')
    expect(out.error.message.length).toBeGreaterThan(0)
    expect(log.warn.mock.calls.flat().join(' ')).toBe(
      'forge: github call failed (rejected, exit 1)'
    )
  })
})
