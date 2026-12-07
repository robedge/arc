import { GitError } from '../git/git'
import type { GitRunner } from '../git/git'
import { FORGE_DOMAINS } from './forge-cli'
import type { ForgeCli } from './forge-cli'
import type { AuthStatus, ForgeHost, RepoRef } from './forge-types'

/**
 * Which host a repository lives on, and whether the user is signed in to it (spec 017, tech spec 2.1).
 * Only the exact hosts github.com and gitlab.com count: SSH aliases (`git@github-work:`), GitHub Enterprise
 * and self-hosted GitLab are "unsupported" and get no request actions.
 */

const SEGMENT = /^[A-Za-z0-9_.-]+$/
const HTTPS_URL = /^https:\/\/(?:[^@/\s]+@)?([^/:@\s]+)(?::443)?\/(.+)$/i
const SSH_URL = /^ssh:\/\/[^@/\s]+@([^/:@\s]+)(?::\d+)?\/(.+)$/i
const SCP_URL = /^[^@/:\s]+@([^/:@\s]+):(?!\/)(.+)$/

function hostOf(name: string): ForgeHost | null {
  const lower = name.toLowerCase()
  if (lower === FORGE_DOMAINS.github) return 'github'
  if (lower === FORGE_DOMAINS.gitlab) return 'gitlab'
  return null
}

function slugOf(host: ForgeHost, rawPath: string): string | null {
  const path = rawPath.replace(/\/+$/, '').replace(/\.git$/, '')
  const segments = path.split('/')
  if (segments.some((s) => !SEGMENT.test(s) || s === '.' || s === '..')) return null
  if (host === 'github' ? segments.length !== 2 : segments.length < 2) return null
  return path
}

/**
 * The repository a remote URL names: https, `ssh://` and the scp form (`git@host:path`) of github.com and
 * gitlab.com. Anything else, including embedded credentials in a form we do not read, gives null.
 */
export function parseRemoteUrl(url: string): RepoRef | null {
  const text = url.trim()
  const match = HTTPS_URL.exec(text) ?? SSH_URL.exec(text) ?? SCP_URL.exec(text)
  if (match === null) return null
  const host = hostOf(match[1] as string)
  if (host === null) return null
  const slug = slugOf(host, match[2] as string)
  return slug === null ? null : { host, slug }
}

const REMOTE_NAME = /^[\w][\w.-]*$/

/** The repository `remote` of `projectPath` points at, or null (no such remote, or an unsupported host). */
export async function detectRepo(
  git: GitRunner,
  projectPath: string,
  remote: string
): Promise<RepoRef | null> {
  if (!REMOTE_NAME.test(remote)) return null
  try {
    return parseRemoteUrl(await git(projectPath, ['config', '--get', `remote.${remote}.url`]))
  } catch (error: unknown) {
    if (error instanceof GitError) return null
    throw error
  }
}

const TRANSPORT =
  /proxyconnect|dial tcp|no such host|connection refused|i\/o timeout|error connecting to|network is unreachable|TLS handshake|could not resolve/i

/**
 * Whether the user is signed in to `host`. Follows spike F2: `gh auth status` says the same thing offline and
 * with a revoked token, so a failed status is followed by `gh api user`, whose error names the cause. glab
 * writes everything to stderr and tells the cases apart by text. Anything unrecognised counts as `network`,
 * so a signed-in user is never told to sign in because of a hiccup.
 */
export async function checkAuth(cli: ForgeCli, host: ForgeHost): Promise<AuthStatus> {
  const status = await cli.run(host, ['auth', 'status', '--hostname', FORGE_DOMAINS[host]])
  if (status.ok) return 'ok'
  const { error } = status
  if (error.kind === 'not-installed') return 'missing-cli'
  if (error.kind === 'timeout') return 'network'
  const text = error.detail ?? ''
  if (host === 'gitlab') {
    if (/No token found/i.test(text)) return 'signed-out'
    if (TRANSPORT.test(text)) return 'network'
    return /\b401\b/.test(text) ? 'signed-out' : 'network'
  }
  if (/not logged into any GitHub hosts/i.test(text)) return 'signed-out'
  const probe = await cli.run(host, ['api', 'user'])
  if (probe.ok) return 'ok'
  if (probe.error.kind === 'not-installed') return 'missing-cli'
  if (probe.error.kind === 'not-signed-in') return 'signed-out'
  const probeText = probe.error.detail ?? ''
  if (/\bHTTP 401\b|Bad credentials/.test(probeText)) return 'signed-out'
  return 'network'
}

/** The signed-in user's login, read once per host and kept for the app run (the "own comment" rule). */
export function createViewerLogins(cli: ForgeCli): {
  get(host: ForgeHost): Promise<string | null>
} {
  const known = new Map<ForgeHost, string>()
  return {
    async get(host) {
      const cached = known.get(host)
      if (cached !== undefined) return cached
      const out = await cli.run(host, ['api', 'user'])
      if (!out.ok) return null
      try {
        const parsed = JSON.parse(out.value.stdout) as Record<string, unknown>
        const login = parsed[host === 'github' ? 'login' : 'username']
        if (typeof login !== 'string' || login === '') return null
        known.set(host, login)
        return login
      } catch {
        return null
      }
    }
  }
}
