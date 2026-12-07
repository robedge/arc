// @spec: 017-pull-requests-and-ci
import { describe, expect, it, vi } from 'vitest'
import { GitError } from '../../../src/main/git/git'
import type { GitRunner } from '../../../src/main/git/git'
import {
  checkAuth,
  createViewerLogins,
  detectRepo,
  parseRemoteUrl
} from '../../../src/main/forge/forge-detect'
import { fixture, scriptedExec, testCli } from './forge-rig'

describe('parseRemoteUrl', () => {
  const github = (slug: string) => ({ host: 'github', slug })
  const gitlab = (slug: string) => ({ host: 'gitlab', slug })

  it.each([
    ['https://github.com/arc-test/api.git', github('arc-test/api')],
    ['https://github.com/arc-test/api', github('arc-test/api')],
    ['https://github.com/arc-test/api/', github('arc-test/api')],
    ['https://user:token@github.com/arc-test/api.git', github('arc-test/api')],
    ['https://GitHub.com/arc-test/api.git', github('arc-test/api')],
    ['git@github.com:arc-test/api.git', github('arc-test/api')],
    ['git@github.com:arc-test/api', github('arc-test/api')],
    ['ssh://git@github.com/arc-test/api.git', github('arc-test/api')],
    ['ssh://git@github.com:22/arc-test/api.git', github('arc-test/api')],
    ['https://gitlab.com/arc-test/api.git', gitlab('arc-test/api')],
    ['git@gitlab.com:arc-test/api.git', gitlab('arc-test/api')],
    ['git@gitlab.com:group/sub/project.git', gitlab('group/sub/project')],
    ['ssh://git@gitlab.com:2222/group/sub/project.git', gitlab('group/sub/project')],
    ['https://gitlab.com/group/sub/project', gitlab('group/sub/project')],
    ['  git@github.com:arc-test/my.repo.git\n', github('arc-test/my.repo')]
  ])('reads %s', (url, ref) => {
    expect(parseRemoteUrl(url)).toEqual(ref)
  })

  it.each([
    // aliases, Enterprise and self-hosted are unsupported
    'git@github-work:arc-test/api.git',
    'git@github.example.com:arc-test/api.git',
    'https://github.example.com/arc-test/api.git',
    'https://gitlab.example.com/group/project.git',
    'git@gitlab.internal:group/project.git',
    'https://www.github.com/arc-test/api.git',
    'https://github.com.evil.example/arc-test/api.git',
    'https://evil.example/github.com/arc-test/api.git',
    // not a repository path
    'https://github.com/arc-test',
    'https://github.com/a/b/c',
    'https://gitlab.com/onlyone',
    'git@github.com:arc-test',
    'https://github.com/../etc',
    'https://github.com/a b/c',
    // not a remote
    '/Users/me/remotes/origin.git',
    'file:///tmp/origin.git',
    'http://github.com/arc-test/api.git',
    'ssh://github.com/arc-test/api.git',
    ''
  ])('does not read %j', (url) => {
    expect(parseRemoteUrl(url)).toBeNull()
  })
})

describe('detectRepo', () => {
  it('reads the remote URL through git config --get', async () => {
    const git = vi.fn<GitRunner>(() => Promise.resolve('git@github.com:arc-test/api.git\n'))
    expect(await detectRepo(git, '/repo', 'origin')).toEqual({
      host: 'github',
      slug: 'arc-test/api'
    })
    expect(git).toHaveBeenCalledWith('/repo', ['config', '--get', 'remote.origin.url'])
  })

  it('is null for an unknown remote, an unsupported host and a remote name that is not a name', async () => {
    const missing = vi.fn<GitRunner>(() =>
      Promise.reject(new GitError('failed', ['config'], 'no such key', '', 1))
    )
    expect(await detectRepo(missing, '/repo', 'origin')).toBeNull()
    const other = vi.fn<GitRunner>(() => Promise.resolve('https://git.example.com/a/b.git'))
    expect(await detectRepo(other, '/repo', 'origin')).toBeNull()
    const never = vi.fn<GitRunner>(() => Promise.resolve('git@github.com:a/b.git'))
    expect(await detectRepo(never, '/repo', '--get')).toBeNull()
    expect(never).not.toHaveBeenCalled()
  })
})

/** The recorded `auth status` and `api user` outputs of both CLIs, by what each call was. */
function auth(
  cli: 'gh' | 'glab',
  status: { exit: number; file: string; stream: 'stdout' | 'stderr' },
  user?: { exit: number; file: string } | 'signed-in'
) {
  const { exec, calls } = scriptedExec((args) => {
    if (args[0] === 'auth') {
      return { exitCode: status.exit, [status.stream]: fixture(cli, status.file) }
    }
    if (args[0] === 'api' && args[1] === 'user' && user !== undefined) {
      if (user === 'signed-in') return { stdout: '{"login":"viewer-login"}' }
      return { exitCode: user.exit, stderr: fixture(cli, user.file) }
    }
    return undefined
  })
  return { ...testCli(exec), calls }
}

describe('checkAuth, gh (spike F2)', () => {
  it('signed in: exit 0 and a login line', async () => {
    const { cli, calls } = auth('gh', {
      exit: 0,
      file: 'auth-status-signed-in.stdout.txt',
      stream: 'stdout'
    })
    expect(await checkAuth(cli, 'github')).toBe('ok')
    expect(calls[0]!.args).toEqual(['auth', 'status', '--hostname', 'github.com'])
    expect(calls).toHaveLength(1)
  })

  it('signed out: not logged into any host, with no probe', async () => {
    const { cli, calls } = auth('gh', {
      exit: 1,
      file: 'auth-status-signed-out.stderr.txt',
      stream: 'stderr'
    })
    expect(await checkAuth(cli, 'github')).toBe('signed-out')
    expect(calls).toHaveLength(1)
  })

  it('offline looks like a revoked token, so the probe decides: a transport error is network, not signed out', async () => {
    const { cli, calls } = auth(
      'gh',
      { exit: 1, file: 'auth-status-offline-signed-in.stderr.txt', stream: 'stderr' },
      { exit: 1, file: 'api-offline.stderr.txt' }
    )
    expect(await checkAuth(cli, 'github')).toBe('network')
    expect(calls.map((c) => c.args[0])).toEqual(['auth', 'api'])
  })

  it('a failed status followed by HTTP 401 is a revoked token, so signed out', async () => {
    const { exec } = scriptedExec((args) =>
      args[0] === 'auth'
        ? { exitCode: 1, stdout: fixture('gh', 'auth-status-invalid-token.stdout.txt') }
        : { exitCode: 1, stderr: 'gh: Bad credentials (HTTP 401)' }
    )
    expect(await checkAuth(testCli(exec).cli, 'github')).toBe('signed-out')
  })

  it('a probe that signs in after a failed status counts as signed in', async () => {
    const { cli } = auth(
      'gh',
      { exit: 1, file: 'auth-status-offline-signed-in.stderr.txt', stream: 'stderr' },
      'signed-in'
    )
    expect(await checkAuth(cli, 'github')).toBe('ok')
  })

  it('an unrecognised failure is network, never a sign-in banner', async () => {
    const { exec } = scriptedExec(() => ({ exitCode: 1, stderr: 'something odd' }))
    expect(await checkAuth(testCli(exec).cli, 'github')).toBe('network')
  })

  it('missing program and timeout', async () => {
    const missing = scriptedExec(() => ({ exitCode: null, errorCode: 'ENOENT' }))
    expect(await checkAuth(testCli(missing.exec).cli, 'github')).toBe('missing-cli')
    const timeout = scriptedExec(() => ({ exitCode: null, timedOut: true }))
    expect(await checkAuth(testCli(timeout.exec).cli, 'github')).toBe('network')
  })
})

describe('checkAuth, glab (spike F2)', () => {
  const status = (file: string, exit: number) => auth('glab', { exit, file, stream: 'stderr' }).cli

  it('reads stderr: signed in, signed out, offline signed in, offline signed out', async () => {
    expect(await checkAuth(status('auth-status-signed-in.stderr.txt', 0), 'gitlab')).toBe('ok')
    expect(await checkAuth(status('auth-status-signed-out.stderr.txt', 1), 'gitlab')).toBe(
      'signed-out'
    )
    expect(await checkAuth(status('auth-status-offline-signed-in.stderr.txt', 1), 'gitlab')).toBe(
      'network'
    )
    expect(await checkAuth(status('auth-status-offline-signed-out.stderr.txt', 1), 'gitlab')).toBe(
      'signed-out'
    )
  })

  it('asks for gitlab.com only and does not probe', async () => {
    const { cli, calls } = auth('glab', {
      exit: 0,
      file: 'auth-status-signed-in.stderr.txt',
      stream: 'stderr'
    })
    await checkAuth(cli, 'gitlab')
    expect(calls.map((c) => c.args)).toEqual([['auth', 'status', '--hostname', 'gitlab.com']])
  })
})

describe('the viewer login', () => {
  it('is read once per host and kept', async () => {
    const { exec, calls } = scriptedExec((args, call) =>
      args[0] === 'api' && args[1] === 'user'
        ? { stdout: call.file.endsWith('glab') ? '{"username":"gl-user"}' : '{"login":"gh-user"}' }
        : undefined
    )
    const logins = createViewerLogins(testCli(exec).cli)
    expect(await logins.get('github')).toBe('gh-user')
    expect(await logins.get('github')).toBe('gh-user')
    expect(await logins.get('gitlab')).toBe('gl-user')
    expect(calls).toHaveLength(2)
  })

  it('is null, and asked again later, when the read fails or the answer is not a login', async () => {
    let answer: { stdout?: string; exitCode?: number; stderr?: string } = {
      exitCode: 1,
      stderr: fixture('gh', 'api-offline.stderr.txt')
    }
    const { exec, calls } = scriptedExec(() => answer)
    const logins = createViewerLogins(testCli(exec).cli)
    expect(await logins.get('github')).toBeNull()
    answer = { stdout: 'not json' }
    expect(await logins.get('github')).toBeNull()
    answer = { stdout: '{"login":"back"}' }
    expect(await logins.get('github')).toBe('back')
    expect(calls).toHaveLength(3)
  })
})
