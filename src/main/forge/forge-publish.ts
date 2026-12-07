import { FORGE_LABELS } from '../../shared/forge'
import {
  KIND_MESSAGES,
  MAX_OUTPUT_BYTES,
  classifyFailure,
  defaultForgeExec,
  firstUsefulLine,
  forgeEnv,
  forgeTarget,
  GITHUB_REPO,
  GITLAB_REPO
} from './forge-cli'
import type { ForgeCliDeps } from './forge-cli'
import { forgeErr, forgeOk } from './forge-types'
import type { CreatedRequest, ForgeError, ForgeHost, ForgeResult, RerunInput } from './forge-types'

export type { RerunInput, RerunScope } from './forge-types'

/**
 * The only module that builds the commands that publish: open a pull or merge request (spec 017, tech spec
 * 2.1), and later rerun a check. `forge-cli.ts` refuses all of them, and `tests/unit/forge/publish-guard.test.ts`
 * keeps it that way: only this file may hold their argument lists, and only `ipc/handlers/forge.ts` may import
 * it, so nothing runs one unless the user clicked Open and the channel carried `confirm: true`.
 *
 * The preview the user confirms and the command that runs come from the same `buildCreateCommand` call.
 */

export const CREATE_TIMEOUT_MS = 60_000

/** What the dialog shows in place of a GitLab description, which travels on the command line. */
export const DESCRIPTION_PLACEHOLDER = '<description below>'

export interface CreateRequestInput {
  host: ForgeHost
  /** `owner/name` on GitHub, the project path on GitLab. */
  slug: string
  /** The branch the request asks to merge into. */
  base: string
  /** The session branch, `arc/<slug>`. */
  head: string
  title: string
  body: string
  draft: boolean
}

export interface CreateCommand {
  /** The CLI's name, `gh` or `glab` (the program that really runs is chosen by `forgeTarget`). */
  binary: string
  /** The arguments after the binary, exactly as they run. */
  args: string[]
  /** What goes to standard input: the GitHub body. Null on GitLab. */
  stdin: string | null
  /** The command for the dialog: the same arguments, shell-quoted, with the GitLab description left out. */
  display: string
}

const BASE_BRANCH = /^[\w][\w./-]*$/
const HEAD_BRANCH = /^arc\/[a-z0-9-]+$/

/** A word of the displayed command, quoted so that it can be pasted into a shell. */
function shellWord(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`
}

/**
 * The argument list of `gh pr create` / `glab mr create` (flags as recorded in spike F3). Throws when the
 * repository, the branches or the title are not shaped as the hosts take them, so a value from the renderer can
 * neither start a flag nor name another command.
 */
export function buildCreateCommand(input: CreateRequestInput): CreateCommand {
  const { host, slug, base, head, title, body, draft } = input
  if (!(host === 'github' ? GITHUB_REPO : GITLAB_REPO).test(slug)) {
    throw new Error('The repository is not one Arc can open requests in.')
  }
  if (!BASE_BRANCH.test(base) || base.includes('..'))
    throw new Error('The target branch is not valid.')
  if (!HEAD_BRANCH.test(head)) throw new Error('Only a session branch can be opened as a request.')
  if (title.includes('\n') || title.includes('\r')) throw new Error('The title is one line.')
  const binary = FORGE_LABELS[host].cli
  if (host === 'github') {
    const args = [
      'pr',
      'create',
      '--repo',
      slug,
      '--base',
      base,
      '--head',
      head,
      '--title',
      title,
      '--body-file',
      '-',
      ...(draft ? ['--draft'] : [])
    ]
    return { binary, args, stdin: body, display: [binary, ...args].map(shellWord).join(' ') }
  }
  // glab takes the description as one argument. The draft prefix is added by glab, not by Arc.
  const args = [
    'mr',
    'create',
    '--repo',
    slug,
    '--source-branch',
    head,
    '--target-branch',
    base,
    '--title',
    title,
    '--description',
    body,
    ...(draft ? ['--draft'] : []),
    '--yes'
  ]
  const shown = args.map((word, i) =>
    args[i - 1] === '--description' ? DESCRIPTION_PLACEHOLDER : shellWord(word)
  )
  return { binary, args, stdin: null, display: [binary, ...shown].join(' ') }
}

/** The exact command the dialog shows. The body is not needed for it, so the preview passes none. */
export function previewCreateCommand(input: Omit<CreateRequestInput, 'body'>): string {
  return buildCreateCommand({ ...input, body: '' }).display
}

const GITHUB_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)$/
const GITLAB_URL = /^https:\/\/gitlab\.com\/[\w.-]+(?:\/[\w.-]+)+\/-\/merge_requests\/(\d+)$/

/** The address the CLI printed (its only stdout line), and the request number it carries. */
function parseCreated(host: ForgeHost, stdout: string): CreatedRequest | null {
  const pattern = host === 'github' ? GITHUB_URL : GITLAB_URL
  for (const line of stdout.split('\n')) {
    const text = line.trim()
    const match = pattern.exec(text)
    if (match !== null) return { number: Number(match[1]), url: text }
  }
  return null
}

/** The host's own words for why a create failed, without the recovery-file lines glab adds. */
function hostMessage(host: ForgeHost, text: string): string {
  // eslint-disable-next-line no-control-regex
  const plain = text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
  const lines = plain.split('\n').map((l) => l.trim())
  if (host === 'gitlab') {
    // After the `ERROR` line: `Post <url>: 409 {message: [... already exists ...: !1]}.`, wrapped over lines.
    const at = lines.indexOf('ERROR')
    if (at >= 0) {
      const detail = lines
        .slice(at + 1)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^(?:Post|Get|Put)\s+\S+:\s*/, '')
      if (detail !== '') return detail.slice(0, 400)
    }
    return firstUsefulLine(plain)
  }
  // `gh` prints a warning first when the checkout has uncommitted changes, and the existing request's address
  // on the line after "already exists:".
  const useful = lines.filter((l) => l !== '' && !l.startsWith('Warning:') && l !== 'ERROR')
  return useful.slice(0, 2).join('\n').slice(0, 400)
}

/**
 * Runs one publish command in the project folder and returns its standard output. A failure carries the host's
 * own words (`messageOf`) and is returned, not thrown. Only the host, the exit code and the error kind are logged.
 */
async function execPublish(
  deps: ForgeCliDeps,
  host: ForgeHost,
  command: { args: readonly string[]; stdin: string | null },
  cwd: string,
  messageOf: (text: string) => string
): Promise<ForgeResult<string>> {
  const fail = (error: ForgeError): ForgeResult<never> => {
    deps.log.warn(
      `forge: ${host} call failed (${error.kind}${error.exitCode !== undefined ? `, exit ${error.exitCode}` : ''})`
    )
    return forgeErr(error)
  }
  const base = deps.env ?? process.env
  const target = forgeTarget(base, host, deps.isPackaged)
  if (target === undefined) {
    return fail({ kind: 'not-installed', message: KIND_MESSAGES['not-installed'] })
  }
  const exec = deps.exec ?? defaultForgeExec
  const result = await exec(target.binary, [...command.args], {
    timeout: CREATE_TIMEOUT_MS,
    env: forgeEnv(host, base, await deps.resolvePath(), target.fake),
    cwd,
    maxBuffer: MAX_OUTPUT_BYTES,
    ...(command.stdin !== null ? { input: command.stdin } : {})
  })
  if (result.errorCode === 'ENOENT' || result.errorCode === 'EACCES') {
    return fail({ kind: 'not-installed', message: KIND_MESSAGES['not-installed'] })
  }
  if (result.timedOut) return fail({ kind: 'timeout', message: KIND_MESSAGES.timeout })
  if (result.exitCode === null) return fail({ kind: 'rejected', message: KIND_MESSAGES.rejected })
  if (result.exitCode === 0) {
    deps.log.debug(`forge: ${host} call finished (exit 0)`)
    return forgeOk(result.stdout)
  }
  const text = `${result.stderr}\n${result.stdout}`
  const kind = classifyFailure(host, result.exitCode, text)
  // A refusal (a duplicate, a missing branch, no permission) is answered in the host's own words.
  const message = kind === 'not-signed-in' || kind === 'network' ? '' : messageOf(text)
  return fail({
    kind,
    message: message === '' ? KIND_MESSAGES[kind] : message,
    exitCode: result.exitCode,
    detail: text
  })
}

/**
 * Opens the request on the host. `cwd` is the project folder (spike F3). Nothing is pushed: the branch must
 * already be on the remote. A failure carries the host's message and is returned, not thrown (an input that
 * `buildCreateCommand` refuses does throw). Only the host, the exit code and the error kind are logged.
 */
export async function createRequest(
  deps: ForgeCliDeps,
  input: CreateRequestInput,
  cwd: string
): Promise<ForgeResult<CreatedRequest>> {
  const { host } = input
  const command = buildCreateCommand(input)
  const ran = await execPublish(deps, host, command, cwd, (text) => hostMessage(host, text))
  if (!ran.ok) return ran
  const created = parseCreated(host, ran.value)
  if (created !== null) return forgeOk(created)
  deps.log.warn(`forge: ${host} call failed (rejected, exit 0)`)
  return forgeErr({
    kind: 'rejected',
    message: 'The host answered in a way Arc does not understand.',
    exitCode: 0
  })
}

// ---- rerun ----

export interface RerunCommand {
  binary: string
  /** The arguments after the binary, exactly as they run. */
  args: string[]
}

const GITHUB_RERUN_REF = /^run:(\d+)\/job:(\d+)$/
const GITLAB_RERUN_REF = /^project:(\d+)\/job:(\d+)$/

/**
 * The commands that start checks again (flags as recorded in spike F3). GitHub: one check is `run rerun --job
 * <job>`, the failed checks of a request are `run rerun <run> --failed` once for each distinct run. GitLab: each
 * job is retried with a POST (`api -X POST projects/<project>/jobs/<job>/retry`). Throws when a repository or a
 * ref is not shaped as `forge-read` writes it, so a stored value cannot name another command.
 */
export function buildRerunCommands(input: RerunInput): RerunCommand[] {
  const { host, slug, scope, refs } = input
  if (!(host === 'github' ? GITHUB_REPO : GITLAB_REPO).test(slug)) {
    throw new Error('The repository is not one Arc can rerun checks in.')
  }
  const binary = FORGE_LABELS[host].cli
  const pattern = host === 'github' ? GITHUB_RERUN_REF : GITLAB_RERUN_REF
  const parsed = refs.map((ref) => {
    const match = pattern.exec(ref)
    if (match === null) throw new Error('The check cannot be rerun from Arc.')
    return { first: match[1] as string, job: match[2] as string }
  })
  if (parsed.length === 0) throw new Error('There is nothing to rerun.')
  if (host === 'github') {
    if (scope === 'check') {
      if (parsed.length !== 1) throw new Error('One check is rerun at a time.')
      return [
        {
          binary,
          args: ['run', 'rerun', '--job', (parsed[0] as { job: string }).job, '--repo', slug]
        }
      ]
    }
    return [...new Set(parsed.map((p) => p.first))].map((run) => ({
      binary,
      args: ['run', 'rerun', run, '--repo', slug, '--failed']
    }))
  }
  if (scope === 'check' && parsed.length !== 1) throw new Error('One check is rerun at a time.')
  return parsed.map((p) => ({
    binary,
    args: ['api', '-X', 'POST', `projects/${p.first}/jobs/${p.job}/retry`]
  }))
}

/** The host's own words for a refused rerun: GitHub's stderr line, GitLab's JSON `message` (spike F3). */
function rerunMessage(host: ForgeHost, text: string): string {
  if (host === 'gitlab') {
    for (const line of text.split('\n')) {
      if (!line.trim().startsWith('{')) continue
      try {
        const message = (JSON.parse(line.trim()) as { message?: unknown }).message
        if (typeof message === 'string' && message !== '') return message.slice(0, 300)
      } catch {
        // Not the JSON line.
      }
    }
    return firstUsefulLine(text.replace(/^\s*glab:\s*/, '')).replace(/\s*\(HTTP \d+\)$/, '')
  }
  return firstUsefulLine(text)
}

/**
 * Starts checks again on the host, on the user's click (spec 017, 2.5). `cwd` is the project folder; every call
 * has its standard input closed. Commands run one after the other and the first refusal ends the run: its
 * message is the host's own, such as "run 1 cannot be rerun; This workflow is already running" (GitHub) or
 * "403 Forbidden - Job is not retryable" (GitLab, whatever the reason). A success is the exit code alone: `gh`
 * prints nothing. Job ids change on a rerun, so the caller reads the checks again afterwards.
 */
export async function rerunChecks(
  deps: ForgeCliDeps,
  input: RerunInput,
  cwd: string
): Promise<ForgeResult<void>> {
  const { host } = input
  for (const command of buildRerunCommands(input)) {
    const ran = await execPublish(deps, host, { args: command.args, stdin: null }, cwd, (text) =>
      rerunMessage(host, text)
    )
    if (!ran.ok) {
      // A 403 on a retry is the host saying no, not a rate limit.
      const { error } = ran
      return forgeErr(
        error.kind === 'rate-limited' && !/rate limit|\b429\b/i.test(error.detail ?? '')
          ? { ...error, kind: 'rejected' }
          : error
      )
    }
  }
  return forgeOk(undefined)
}
