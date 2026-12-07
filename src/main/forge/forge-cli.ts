import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { forgeErr, forgeOk } from './forge-types'
import type { ForgeError, ForgeErrorKind, ForgeHost, ForgeResult } from './forge-types'

/**
 * The read-only runner of the user's `gh` and `glab` (spec 017, tech spec 2.1). No shell, no tokens of Arc's
 * own: the CLIs use the user's sign-in. Only the invocations in `SPECS` can run, each with exactly the flags
 * listed for it, so a request that creates, merges, comments or changes anything has no way in. Every call
 * names its repository, so nothing depends on the working directory. Commands that publish live in
 * `forge-publish.ts`, never here.
 */

export const READ_TIMEOUT_MS = 20_000
export const LOG_TIMEOUT_MS = 60_000
/** Output beyond this is dropped and the call says so. */
export const MAX_OUTPUT_BYTES = 20 * 1024 * 1024

export const FORGE_DOMAINS: Readonly<Record<ForgeHost, string>> = {
  github: 'github.com',
  gitlab: 'gitlab.com'
}

// ---- the allowlist ----

/** A bool flag, or a value flag with the shape its value must have. */
type FlagSpec = 'bool' | RegExp

interface CommandSpec {
  /** The subcommand words, such as `['pr', 'list']`. */
  words: readonly string[]
  flags: Readonly<Record<string, FlagSpec>>
  /** The call must carry `--repo`. */
  repo: boolean
  /** One regular expression per positional argument, in order. */
  positionals: readonly RegExp[]
}

const ALIASES: Readonly<Record<string, string>> = {
  '-R': '--repo',
  '-i': '--include',
  '-q': '--jq'
}

const JSON_FIELDS = /^[A-Za-z,]+$/
const NUMBER = /^\d+$/
export const GITHUB_REPO = /^[\w.-]+\/[\w.-]+$/
export const GITLAB_REPO = /^[\w.-]+(?:\/[\w.-]+)+$/
/** `user`, or a path under `repos/<owner>/<name>` (never `graphql` or a full URL). */
const GITHUB_API_PATH = /^(?:user|repos\/[\w.-]+\/[\w.-]+(?:\/[\w.%@:+-]+)*(?:\?[\w.%=&,:+@-]*)?)$/
/** `user`, or a path under `projects/<id or encoded path>`. */
const GITLAB_API_PATH = /^(?:user|projects\/[\w.%-]+(?:\/[\w.%:-]+)*(?:\?[\w.%=&,:+@-]*)?)$/

const GITHUB_SPECS: readonly CommandSpec[] = [
  {
    words: ['auth', 'status'],
    flags: { '--hostname': /^github\.com$/ },
    repo: false,
    positionals: []
  },
  {
    words: ['pr', 'list'],
    flags: {
      '--repo': GITHUB_REPO,
      '--head': /^[^-].*$/,
      '--state': /^(?:open|closed|merged|all)$/,
      '--json': JSON_FIELDS,
      '--limit': NUMBER
    },
    repo: true,
    positionals: []
  },
  {
    words: ['pr', 'view'],
    flags: { '--repo': GITHUB_REPO, '--json': JSON_FIELDS },
    repo: true,
    positionals: [NUMBER]
  },
  {
    words: ['pr', 'checks'],
    flags: { '--repo': GITHUB_REPO, '--json': JSON_FIELDS },
    repo: true,
    positionals: [NUMBER]
  },
  {
    words: ['run', 'view'],
    flags: { '--repo': GITHUB_REPO, '--json': JSON_FIELDS },
    repo: true,
    positionals: [NUMBER]
  },
  {
    words: ['api'],
    flags: { '--paginate': 'bool', '--slurp': 'bool', '--include': 'bool', '--jq': /^.+$/ },
    repo: false,
    positionals: [GITHUB_API_PATH]
  }
]

const GITLAB_SPECS: readonly CommandSpec[] = [
  {
    words: ['auth', 'status'],
    flags: { '--hostname': /^gitlab\.com$/ },
    repo: false,
    positionals: []
  },
  {
    words: ['mr', 'list'],
    flags: { '--repo': GITLAB_REPO, '--output': /^json$/, '--per-page': NUMBER },
    repo: true,
    positionals: []
  },
  {
    words: ['mr', 'view'],
    flags: { '--repo': GITLAB_REPO, '--output': /^json$/ },
    repo: true,
    positionals: [NUMBER]
  },
  {
    words: ['api'],
    flags: { '--paginate': 'bool', '--include': 'bool' },
    repo: false,
    positionals: [GITLAB_API_PATH]
  }
]

const SPECS: Readonly<Record<ForgeHost, readonly CommandSpec[]>> = {
  github: GITHUB_SPECS,
  gitlab: GITLAB_SPECS
}

export class ForgeNotAllowedError extends Error {
  readonly args: readonly string[]

  constructor(args: readonly string[], why: string) {
    super(`${args.join(' ')} is not allowed: ${why}`)
    this.name = 'ForgeNotAllowedError'
    this.args = args
  }
}

/**
 * Throws `ForgeNotAllowedError` unless `args` (the argv after the binary) is a permitted read. Unknown flags
 * are refused, which is what keeps a method override, a field, a body file or a browser launch out.
 */
export function assertForgeReadOnly(host: ForgeHost, args: readonly string[]): void {
  const fail = (why: string): never => {
    throw new ForgeNotAllowedError(args, why)
  }
  const spec = SPECS[host].find((s) => s.words.every((w, i) => args[i] === w))
  if (spec === undefined) return fail('not a read-only command Arc runs')
  const rest = args.slice(spec.words.length)
  const positionals: string[] = []
  let hasRepo = false
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string
    if (arg === '--') return fail('"--" is not allowed')
    if (!arg.startsWith('-') || arg === '-') {
      positionals.push(arg)
      continue
    }
    let name = arg
    let inline: string | undefined
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      if (eq > 0) {
        name = arg.slice(0, eq)
        inline = arg.slice(eq + 1)
      }
    }
    name = ALIASES[name] ?? name
    const flag = spec.flags[name]
    if (flag === undefined) return fail(`the flag ${name} is not allowed`)
    if (flag === 'bool') {
      if (inline !== undefined) return fail(`${name} takes no value`)
      continue
    }
    const value = inline ?? rest[++i]
    if (value === undefined || !flag.test(value)) return fail(`the value of ${name} is not allowed`)
    if (name === '--repo') hasRepo = true
  }
  if (spec.repo && !hasRepo) return fail('a repository must be named with --repo')
  if (positionals.length !== spec.positionals.length) return fail('unexpected arguments')
  positionals.forEach((value, i) => {
    if (!(spec.positionals[i] as RegExp).test(value) || value.includes('..')) {
      fail('an argument is not allowed')
    }
  })
}

// ---- which program ----

export interface ForgeTarget {
  binary: string
  /** A test double named by `HARNESS_GH_BIN` / `HARNESS_GLAB_BIN`. */
  fake: boolean
}

/**
 * Which program runs for a host, as for the plan check: a named test double wins (never in a packaged app);
 * otherwise under `HARNESS_E2E=1` or Vitest nothing runs (`undefined`), so a test can never reach a real
 * `gh` or `glab` or the user's sign-in; otherwise the real CLI by name.
 */
export function forgeTarget(
  env: NodeJS.ProcessEnv,
  host: ForgeHost,
  isPackaged: boolean
): ForgeTarget | undefined {
  const override = env[host === 'github' ? 'HARNESS_GH_BIN' : 'HARNESS_GLAB_BIN']
  if (override && !isPackaged) return { binary: override, fake: true }
  if (env['HARNESS_E2E'] === '1' || env['VITEST']) return undefined
  return { binary: host === 'github' ? 'gh' : 'glab', fake: false }
}

// ---- running ----

export interface ForgeExecOptions {
  timeout: number
  env: NodeJS.ProcessEnv
  cwd: string
  maxBuffer: number
  /** Written to the process's standard input before it is closed (the body of a GitHub request). */
  input?: string
}

/** What a finished (or failed to start) process left. Never rejects. */
export interface ForgeExecResult {
  stdout: string
  stderr: string
  /** null when the process did not run to an exit (killed, or never started). */
  exitCode: number | null
  /** The spawn error code, such as `ENOENT`. */
  errorCode?: string
  timedOut: boolean
  /** Output went past the cap and was cut. */
  truncated: boolean
}

export type ForgeExecFn = (
  file: string,
  args: string[],
  options: ForgeExecOptions
) => Promise<ForgeExecResult>

export const defaultForgeExec: ForgeExecFn = (file, args, { input, ...options }) =>
  new Promise((resolvePromise) => {
    const child = execFile(
      file,
      args,
      { ...options, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ stdout, stderr, exitCode: 0, timedOut: false, truncated: false })
          return
        }
        const e = error as NodeJS.ErrnoException & { killed?: boolean }
        const code = e.code
        resolvePromise({
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
          exitCode: typeof code === 'number' ? code : null,
          ...(typeof code === 'string' ? { errorCode: code } : {}),
          timedOut: e.killed === true && code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
          truncated: code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
        })
      }
    )
    // The CLIs must never wait for input: standard input is closed after the body, if there is one. A CLI that
    // exits before reading it all must not take Arc down with a broken pipe.
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(input)
  })

export interface ForgeOutput {
  stdout: string
  stderr: string
  exitCode: number
  truncated: boolean
}

export interface ForgeRunOptions {
  timeoutMs?: number
  /** Exit codes besides 0 that still count as a result (none for the reads of this module). */
  okExitCodes?: readonly number[]
}

export interface ForgeCli {
  /** False when no program may run for the host (tests without a named double). */
  enabled(host: ForgeHost): boolean
  run(
    host: ForgeHost,
    args: readonly string[],
    options?: ForgeRunOptions
  ): Promise<ForgeResult<ForgeOutput>>
}

/** What the runner may say about itself. Only the host, exit codes and error kinds are ever written. */
export interface ForgeCliLog {
  debug: (message: string, ...rest: unknown[]) => void
  warn: (message: string, ...rest: unknown[]) => void
}

export interface ForgeCliDeps {
  exec?: ForgeExecFn
  /** Where the override variables are read; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv
  isPackaged: boolean
  /** The login-shell PATH, so a Homebrew install is found. */
  resolvePath: () => Promise<string>
  /** A folder that is not a repository. */
  cwd?: string
  log: ForgeCliLog
}

const PASSTHROUGH_ENV = [
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  // Where the CLIs keep their own sign-in; no secret is read from here.
  'XDG_CONFIG_HOME',
  'GH_CONFIG_DIR',
  'GLAB_CONFIG_DIR'
]

/** The environment of a call: a few basics, the resolved PATH, and no prompts, updates or colour. */
export function forgeEnv(
  host: ForgeHost,
  base: NodeJS.ProcessEnv,
  path: string,
  fake: boolean
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of PASSTHROUGH_ENV) {
    const value = base[key]
    if (value !== undefined) env[key] = value
  }
  env['PATH'] = path
  env['NO_COLOR'] = '1'
  if (host === 'github') {
    env['GH_PROMPT_DISABLED'] = '1'
    env['GH_NO_UPDATE_NOTIFIER'] = '1'
  } else {
    env['NO_PROMPT'] = '1'
    env['GLAB_CHECK_UPDATE'] = 'false'
  }
  if (fake) {
    // A named double reads its scenario from these.
    const prefix = host === 'github' ? 'FAKE_GH_' : 'FAKE_GLAB_'
    for (const [key, value] of Object.entries(base)) {
      if (key.startsWith(prefix) && value !== undefined) env[key] = value
    }
  }
  return env
}

const TRANSPORT =
  /proxyconnect|dial tcp|no such host|connection refused|connection reset|i\/o timeout|error connecting to|network is unreachable|TLS handshake|could not resolve|ETIMEDOUT|ENOTFOUND/i

/** Which kind of failure a non-zero exit was. */
export function classifyFailure(host: ForgeHost, exitCode: number, text: string): ForgeErrorKind {
  const notSignedIn = /No token found|Unauthenticated|gh auth login/.test(text)
  if (notSignedIn) return 'not-signed-in'
  if (TRANSPORT.test(text)) return 'network'
  if (host === 'github' ? exitCode === 4 : /\b401\b/.test(text)) return 'not-signed-in'
  if (/rate limit|\b429\b|\b403\b/i.test(text)) return 'rate-limited'
  return 'rejected'
}

export function firstUsefulLine(text: string): string {
  // eslint-disable-next-line no-control-regex
  const plain = text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
  for (const line of plain.split('\n')) {
    const t = line.trim()
    if (t !== '' && t !== 'ERROR') return t.slice(0, 300)
  }
  return ''
}

export const KIND_MESSAGES: Readonly<Record<ForgeErrorKind, string>> = {
  'not-installed': 'The command line tool is not installed.',
  'not-signed-in': 'You are not signed in.',
  network: 'The host could not be reached.',
  'rate-limited': 'The host is limiting requests. Try again in a minute.',
  timeout: 'The host took too long to answer.',
  rejected: 'The host refused the request.'
}

export function createForgeCli(deps: ForgeCliDeps): ForgeCli {
  const exec = deps.exec ?? defaultForgeExec
  const base = deps.env ?? process.env
  const cwd = deps.cwd ?? tmpdir()
  const targetOf = (host: ForgeHost): ForgeTarget | undefined =>
    forgeTarget(base, host, deps.isPackaged)

  const fail = (host: ForgeHost, error: ForgeError): ForgeResult<never> => {
    deps.log.warn(
      `forge: ${host} call failed (${error.kind}${error.exitCode !== undefined ? `, exit ${error.exitCode}` : ''})`
    )
    return forgeErr(error)
  }

  return {
    enabled: (host) => targetOf(host) !== undefined,
    async run(host, args, options = {}) {
      assertForgeReadOnly(host, args)
      const target = targetOf(host)
      if (target === undefined) {
        return forgeErr({ kind: 'not-installed', message: KIND_MESSAGES['not-installed'] })
      }
      const env = forgeEnv(host, base, await deps.resolvePath(), target.fake)
      const result = await exec(target.binary, [...args], {
        timeout: options.timeoutMs ?? READ_TIMEOUT_MS,
        env,
        cwd,
        maxBuffer: MAX_OUTPUT_BYTES
      })
      if (result.errorCode === 'ENOENT' || result.errorCode === 'EACCES') {
        return fail(host, { kind: 'not-installed', message: KIND_MESSAGES['not-installed'] })
      }
      if (result.timedOut) {
        return fail(host, { kind: 'timeout', message: KIND_MESSAGES.timeout })
      }
      const exitCode = result.exitCode ?? (result.truncated ? 0 : null)
      if (exitCode === null) {
        return fail(host, { kind: 'rejected', message: KIND_MESSAGES.rejected })
      }
      if (exitCode === 0 || options.okExitCodes?.includes(exitCode) === true) {
        deps.log.debug(`forge: ${host} call finished (exit ${exitCode})`)
        return forgeOk({
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode,
          truncated: result.truncated
        })
      }
      const text = `${result.stderr}\n${result.stdout}`
      const kind = classifyFailure(host, exitCode, text)
      const message = kind === 'rejected' ? firstUsefulLine(text) : ''
      return fail(host, {
        kind,
        message: message === '' ? KIND_MESSAGES[kind] : message,
        exitCode,
        detail: text
      })
    }
  }
}
