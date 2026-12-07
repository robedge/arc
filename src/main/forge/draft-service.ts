import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { AppErrorException } from '../../shared/errors'
import type { ForgeDraftChunk, ForgeDraftDone, ForgeDraftText } from '../../shared/types/forge'
import type { ModelRef, ProviderId } from '../../shared/types/provider'
import { buildAgentEnv, type ProcessSupervisor } from '../agents/process-supervisor'
import type { MessagesRepo } from '../db/repositories/messages-repo'
import type { PullRequestsRepo } from '../db/repositories/pull-requests-repo'
import type {
  SessionProjectRow,
  SessionProjectsRepo
} from '../db/repositories/session-projects-repo'
import type { SessionsRepo } from '../db/repositories/sessions-repo'
import type { WorkersRepo } from '../db/repositories/workers-repo'
import type { MergeGit } from '../git/merge'
import type { DraftUsage } from '../usage/usage-recorder'
import { buildDraftNotes } from './draft-input'
import {
  claudeDraftArgs,
  codexDraftArgs,
  combinedDraftPrompt,
  createDraftLineParser,
  cursorDraftArgs,
  draftMayRun,
  DraftTextParser,
  type DraftTokens
} from './draft-stream'
import type { ForgeHost } from './forge-types'

/**
 * The title and description the Open dialog starts with (spec 017, tech spec 2.1). This is the template the
 * brain's draft falls back to: the first request of the session as the title, the commit subjects as bullets,
 * and a Related line for the session's requests in other repositories. The Related line is always built here,
 * never by a model, so its links resolve across repositories.
 */

export const TITLE_MAX = 72

/** The title: the first line of the user's first request, trimmed to 72 characters. */
export function templateTitle(firstRequest: string | undefined, branch: string): string {
  const line =
    (firstRequest ?? '')
      .split('\n')
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .find((l) => l !== '') ?? ''
  if (line !== '') return line.slice(0, TITLE_MAX).trimEnd()
  // A first message of attachments only: the branch name says what the session was called.
  return branch
    .replace(/^arc\//, '')
    .replace(/-/g, ' ')
    .slice(0, TITLE_MAX)
    .trimEnd()
}

export interface RelatedRef {
  host: ForgeHost
  /** `owner/name` on GitHub, the project path on GitLab. */
  repoRef: string
  number: number
}

/** `Related: owner/repo#412, group/project!7`, or null when there is nothing to link. */
export function relatedLine(refs: readonly RelatedRef[]): string | null {
  if (refs.length === 0) return null
  return `Related: ${refs.map((r) => `${r.repoRef}${r.host === 'github' ? '#' : '!'}${r.number}`).join(', ')}`
}

export interface TemplateInput {
  firstRequest: string | undefined
  branch: string
  /** Commit subjects, oldest first. */
  subjects: readonly string[]
  related: readonly RelatedRef[]
}

export function templateDraft(input: TemplateInput): ForgeDraftText {
  const bullets = input.subjects
    .map((s) => s.trim())
    .filter((s) => s !== '')
    .map((s) => `- ${s}`)
    .join('\n')
  const related = relatedLine(input.related)
  return {
    title: templateTitle(input.firstRequest, input.branch),
    body: [bullets, related ?? ''].filter((part) => part !== '').join('\n\n')
  }
}

export const DRAFT_TIMEOUT_MS = 30_000
const STOP_GRACE_MS = 1000
const KILL_STEP_MS = 1500

export interface DraftServiceDeps {
  sessionProjectsRepo: Pick<SessionProjectsRepo, 'listBySession'>
  messagesRepo: Pick<MessagesRepo, 'firstUser' | 'listUser'>
  mergeGit: Pick<MergeGit, 'sessionTip' | 'commitsOnBranch' | 'diffStat'>
  pullRequestsRepo: Pick<PullRequestsRepo, 'listForSession'>
  sessionsRepo: Pick<SessionsRepo, 'getById'>
  workersRepo: Pick<WorkersRepo, 'listBySession'>
  supervisor: Pick<ProcessSupervisor, 'spawn'>
  models: { cheapestFor: (provider: ProviderId) => ModelRef | undefined }
  /** The program that runs a provider's CLI, or undefined when it is not installed. */
  binaryFor: (provider: ProviderId) => Promise<string | undefined>
  isProviderReady: (provider: ProviderId) => boolean
  resolvePath: () => Promise<string>
  usage: { recordDraft: (usage: DraftUsage) => boolean }
  emit: {
    chunk: (event: ForgeDraftChunk) => void
    done: (event: ForgeDraftDone) => void
  }
  /** The fixed empty folder the CLIs run in (`userData/pr-draft`); it holds whatever chat Cursor keeps. */
  folder: string
  /** Where Claude's `{"disableAllHooks":true}` file is written; beside `folder`, never in it. */
  settingsPath: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  stopGraceMs?: number
  log: { warn: (message: string, ...rest: unknown[]) => void }
}

type Attempt = { ok: true } | { ok: false; kind: string }

interface ActiveDraft {
  id: string
  key: string
  sessionId: string
  projectId: string
  cancelled: boolean
  proc: ReturnType<ProcessSupervisor['spawn']> | undefined
}

/**
 * Drafts the title and description of a pull or merge request (spec 017). The template above is the fallback;
 * `start` asks the session's brain provider, on its lightest model, for a better one: one call with no tools
 * where the CLI allows it and no saved session, fed with what the user asked, what the workers reported and the
 * commits of this repository. Its text streams to the dialog as it arrives; after 30 seconds, on any failure, or
 * when the CLI is not there, the template is sent instead. The Related line is added here, never by the model.
 */
export class DraftService {
  private readonly active = new Map<string, ActiveDraft>()
  private readonly byKey = new Map<string, string>()

  constructor(private readonly deps: DraftServiceDeps) {}

  /** `forge:draft-template`. Error `SESSION_NOT_FOUND`. Never fails on git: the bullets are then left out. */
  async template(sessionId: string, projectId: string): Promise<ForgeDraftText> {
    const { messagesRepo } = this.deps
    const row = this.findRow(sessionId, projectId)
    return templateDraft({
      firstRequest: messagesRepo.firstUser(sessionId)?.content,
      branch: row.branchName,
      subjects: await this.subjects(row.projectPath, row.branchName, baseOf(row)),
      related: this.relatedRefs(sessionId, row)
    })
  }

  /**
   * `forge:draft-start`. Returns the id at once and drafts later, so no event can reach the dialog before it
   * has the id. One draft per repository of a session: a new one cancels the old. Error `SESSION_NOT_FOUND`.
   */
  start(sessionId: string, projectId: string): string {
    const row = this.findRow(sessionId, projectId)
    const key = `${sessionId}:${projectId}`
    const previous = this.byKey.get(key)
    if (previous !== undefined) this.cancel(previous)
    const draft: ActiveDraft = {
      id: randomUUID(),
      key,
      sessionId,
      projectId,
      cancelled: false,
      proc: undefined
    }
    this.active.set(draft.id, draft)
    this.byKey.set(key, draft.id)
    setTimeout(() => void this.run(draft, row), 0)
    return draft.id
  }

  /** `forge:draft-cancel`: the dialog closed. Kills the process; no event follows. */
  cancel(draftId: string): void {
    const draft = this.active.get(draftId)
    if (draft === undefined) return
    draft.cancelled = true
    this.release(draft)
    const proc = draft.proc
    if (proc !== undefined && !proc.hasExited()) {
      proc.expectExit()
      proc.endStdin()
      void proc.killLadder([
        { signal: 'SIGTERM', waitMs: KILL_STEP_MS },
        { signal: 'SIGKILL', waitMs: KILL_STEP_MS }
      ])
    }
  }

  /** Stops every draft (the app is quitting). */
  dispose(): void {
    for (const id of [...this.active.keys()]) this.cancel(id)
  }

  private release(draft: ActiveDraft): void {
    this.active.delete(draft.id)
    if (this.byKey.get(draft.key) === draft.id) this.byKey.delete(draft.key)
  }

  private isActive(draft: ActiveDraft): boolean {
    return !draft.cancelled && this.active.get(draft.id) === draft
  }

  private findRow(
    sessionId: string,
    projectId: string
  ): SessionProjectRow & { branchName: string } {
    const row = this.deps.sessionProjectsRepo
      .listBySession(sessionId)
      .find((r) => r.projectId === projectId && !r.readOnly && r.branchName !== null)
    if (!row || row.branchName === null) throw new AppErrorException('SESSION_NOT_FOUND')
    return { ...row, branchName: row.branchName }
  }

  private relatedRefs(sessionId: string, row: SessionProjectRow): RelatedRef[] {
    return this.deps.pullRequestsRepo
      .listForSession(sessionId)
      .filter((r) => r.sessionProjectId !== row.id && (r.state === 'open' || r.state === 'draft'))
      .map((r): RelatedRef => ({ host: r.host, repoRef: r.repoRef, number: r.number }))
  }

  private async run(
    draft: ActiveDraft,
    row: SessionProjectRow & { branchName: string }
  ): Promise<void> {
    let attempt: Attempt
    const parser = new DraftTextParser()
    try {
      attempt = await this.attempt(draft, row, parser)
    } catch (error: unknown) {
      this.deps.log.warn(
        `forge: drafting failed (${error instanceof Error ? error.name : 'unknown'})`
      )
      attempt = { ok: false, kind: 'error' }
    }
    if (!this.isActive(draft)) return
    if (attempt.ok) {
      const related = relatedLine(this.relatedRefs(draft.sessionId, row))
      if (related !== null) {
        this.emitChunk(draft, 'body', parser.hasBody ? `\n\n${related}` : related)
      }
      this.finish(draft, { draftId: draft.id, fallback: false })
      return
    }
    let text: ForgeDraftText = { title: '', body: '' }
    try {
      text = await this.template(draft.sessionId, draft.projectId)
    } catch {
      // The row is gone: the dialog keeps what it has.
    }
    if (!this.isActive(draft)) return
    this.finish(draft, { draftId: draft.id, fallback: true, title: text.title, body: text.body })
  }

  private finish(draft: ActiveDraft, event: ForgeDraftDone): void {
    this.release(draft)
    this.deps.emit.done(event)
  }

  private emitChunk(draft: ActiveDraft, field: 'title' | 'body', text: string): void {
    if (this.isActive(draft)) this.deps.emit.chunk({ draftId: draft.id, field, text })
  }

  private async attempt(
    draft: ActiveDraft,
    row: SessionProjectRow & { branchName: string },
    parser: DraftTextParser
  ): Promise<Attempt> {
    const { deps } = this
    const env = deps.env ?? process.env
    const provider = deps.sessionsRepo.getById(draft.sessionId)?.brainProvider
    if (provider === undefined) return { ok: false, kind: 'no-session' }
    // Tests never start a real CLI: only a fake that is named runs (as the plan check does).
    if (!draftMayRun(provider, env)) return { ok: false, kind: 'not-allowed' }
    if (!deps.isProviderReady(provider)) return { ok: false, kind: 'not-ready' }
    const model = provider === 'cursor' ? 'auto' : deps.models.cheapestFor(provider)?.model
    if (model === undefined) return { ok: false, kind: 'no-model' }
    const binary = await deps.binaryFor(provider)
    if (binary === undefined) return { ok: false, kind: 'missing-cli' }
    if (draft.cancelled) return { ok: false, kind: 'cancelled' }

    const notes = (await this.notes(draft.sessionId, row)).text
    const path = await deps.resolvePath()
    await mkdir(deps.folder, { recursive: true })
    let args: string[]
    let stdin: string | undefined
    let extraEnv: Record<string, string> = {}
    if (provider === 'claude') {
      await writeFile(deps.settingsPath, JSON.stringify({ disableAllHooks: true }), 'utf8')
      args = claudeDraftArgs(model, deps.settingsPath)
      stdin = notes
    } else if (provider === 'codex') {
      args = codexDraftArgs(model)
      stdin = combinedDraftPrompt(notes)
      // The login is read from the user's Codex home; nothing else of theirs is loaded.
      const home = env['CODEX_HOME']
      if (home) extraEnv = { CODEX_HOME: home }
    } else {
      args = cursorDraftArgs(deps.folder, combinedDraftPrompt(notes))
    }
    if (draft.cancelled) return { ok: false, kind: 'cancelled' }

    const proc = deps.supervisor.spawn({
      command: binary,
      args,
      cwd: deps.folder,
      env: buildAgentEnv(env, path, extraEnv),
      agentId: 'pr-draft'
    })
    draft.proc = proc
    if (stdin !== undefined) proc.writeLine(stdin)
    proc.endStdin()

    const parse = createDraftLineParser(provider)
    let reportedModel = model
    let usage: DraftTokens | undefined
    let ended: { ok: boolean; text?: string } | undefined
    let fed = false
    let spawnFailed = false
    const feed = (text: string): void => {
      fed = true
      for (const chunk of parser.feed(text)) this.emitChunk(draft, chunk.field, chunk.text)
    }
    const finished = new Promise<void>((resolve) => {
      proc.onLine((line) => {
        if (ended !== undefined) return
        const event = parse(line)
        if (event.model !== undefined) reportedModel = event.model
        if (event.delta !== undefined) feed(event.delta)
        if (event.whole !== undefined) feed(event.whole)
        if (event.usage !== undefined) usage = event.usage
        if (event.end !== undefined) {
          ended = event.end
          resolve()
        }
      })
      void proc.exited.then((info) => {
        if (info.spawnError) spawnFailed = true
        resolve()
      })
    })
    let timer: NodeJS.Timeout | undefined
    let timedOut = false
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        resolve()
      }, deps.timeoutMs ?? DRAFT_TIMEOUT_MS)
    })
    try {
      await Promise.race([finished, timeout])
    } finally {
      clearTimeout(timer)
      await this.stop(proc)
    }

    if (usage !== undefined) {
      deps.usage.recordDraft({
        sessionId: draft.sessionId,
        draftId: draft.id,
        provider,
        model: provider === 'cursor' ? 'auto' : reportedModel,
        ...usage
      })
    }
    if (draft.cancelled) return { ok: false, kind: 'cancelled' }
    if (timedOut) return { ok: false, kind: 'timeout' }
    if (spawnFailed) return { ok: false, kind: 'spawn' }
    const end: { ok: boolean; text?: string } | undefined = ended
    if (end === undefined) return { ok: false, kind: 'no-result' }
    if (!end.ok) return { ok: false, kind: 'error-result' }
    // A provider that streamed nothing still reports the whole text in its final line.
    if (!fed && end.text !== undefined) feed(end.text)
    if (parser.title === '') return { ok: false, kind: 'empty-title' }
    return { ok: true }
  }

  /** The notes the model reads, capped; see `draft-input.ts`. */
  private async notes(
    sessionId: string,
    row: SessionProjectRow & { branchName: string }
  ): Promise<{ text: string }> {
    const { messagesRepo, workersRepo, mergeGit } = this.deps
    const base = baseOf(row)
    const subjects = await this.subjects(row.projectPath, row.branchName, base)
    let stat = ''
    if (base !== null) {
      try {
        const { branchTip } = await mergeGit.sessionTip(row.projectPath, row.branchName)
        stat = await mergeGit.diffStat(row.projectPath, base, branchTip)
      } catch {
        stat = ''
      }
    }
    const reports = workersRepo
      .listBySession(sessionId)
      .filter(
        (w) =>
          w.summary !== null && w.summary.trim() !== '' && touches(w.projectIdsJson, row.projectId)
      )
      .map((w) => ({ worker: w.slug, text: w.summary ?? '' }))
    return buildDraftNotes({
      repoName: row.projectName,
      baseBranch: row.baseBranch ?? '',
      headBranch: row.branchName,
      requests: messagesRepo.listUser(sessionId).map((m) => m.content),
      reports,
      subjects,
      stat
    })
  }

  /** The subjects of the commits the session added, oldest first. */
  private async subjects(repo: string, branch: string, base: string | null): Promise<string[]> {
    // Without a base, a log would list the repository's whole history.
    if (base === null) return []
    try {
      const { branchTip } = await this.deps.mergeGit.sessionTip(repo, branch)
      const commits = await this.deps.mergeGit.commitsOnBranch(repo, base, branchTip)
      return commits.map((c) => c.subject).reverse()
    } catch (error: unknown) {
      this.deps.log.warn(
        `forge: could not read the commits of a session branch (${error instanceof Error ? error.name : 'unknown'})`
      )
      return []
    }
  }

  /** Closes stdin, then signals the process group if the CLI is still there (as the plan check does). */
  private async stop(proc: NonNullable<ActiveDraft['proc']>): Promise<void> {
    proc.expectExit()
    proc.endStdin()
    if (proc.hasExited()) return
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      proc.exited,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.deps.stopGraceMs ?? STOP_GRACE_MS)
      })
    ])
    clearTimeout(timer)
    if (proc.hasExited()) return
    await proc.killLadder([
      { signal: 'SIGTERM', waitMs: KILL_STEP_MS },
      { signal: 'SIGKILL', waitMs: KILL_STEP_MS }
    ])
  }
}

/** The commit the session started from, else the branch it was created from. */
function baseOf(row: SessionProjectRow): string | null {
  return row.baseSha ?? row.baseBranch
}

function touches(projectIdsJson: string, projectId: string | null): boolean {
  if (projectId === null) return false
  try {
    const ids: unknown = JSON.parse(projectIdsJson)
    return Array.isArray(ids) && ids.includes(projectId)
  } catch {
    return false
  }
}
