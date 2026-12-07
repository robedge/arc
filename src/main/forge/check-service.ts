import { rerunRequestText } from '../../shared/forge'
import { AppErrorException } from '../../shared/errors'
import type { CheckLog, SessionRequests } from '../../shared/types/forge'
import type { PrChecksRepo, PrCheckRow } from '../db/repositories/pr-checks-repo'
import type { PullRequestsRepo } from '../db/repositories/pull-requests-repo'
import type { SessionProjectsRepo } from '../db/repositories/session-projects-repo'
import type { ForgeCli } from './forge-cli'
import type { FailedCheckInput } from './brain-messages'
import { fetchLog } from './forge-read'
import type { ForgeHost, RerunInput } from './forge-types'
import type { RequestWatcher } from './request-watcher'

/**
 * What a check's log and a rerun need from the stored requests (spec 017, tech spec 2.1 and 2.4). Reading a log
 * runs a read-only command and is done here; the rerun command itself is built and run only by
 * `forge-publish.ts`, which only the IPC handler imports, so this module hands the handler a plan and takes the
 * result back (`reran`).
 */

export interface CheckServiceDeps {
  cli: ForgeCli
  pullRequestsRepo: Pick<PullRequestsRepo, 'get'>
  checksRepo: Pick<PrChecksRepo, 'get' | 'listForPr' | 'upsertMany'>
  sessionProjectsRepo: Pick<SessionProjectsRepo, 'get'>
  watcher: Pick<RequestWatcher, 'noteRerun' | 'refreshNow' | 'list'>
  /** Pushes `session:requests`. */
  emitRequests: (event: SessionRequests) => void
  /** The header chip and the session list read the stored requests: push them again. */
  onChanged: (sessionId: string) => void
  logEvent: (sessionId: string, kind: string, text: string, data?: unknown) => void
  log: {
    debug: (message: string, ...rest: unknown[]) => void
    warn: (message: string, ...rest: unknown[]) => void
  }
}

/** What the handler runs for a rerun: the input of `rerunChecks`, the folder, and what `reran` needs. */
export interface RerunPlan {
  input: RerunInput
  cwd: string
  requestId: string
  sessionId: string
  repoName: string
  host: ForgeHost
  number: number
  /** The checks that start again. */
  names: string[]
}

export class CheckService {
  constructor(private readonly deps: CheckServiceDeps) {}

  /** The check's log. Errors `VALIDATION_FAILED` for an unknown check, `LOG_UNAVAILABLE` when the host gives no log. */
  async log(checkId: string, full: boolean): Promise<CheckLog> {
    const check = this.deps.checksRepo.get(checkId)
    const pr = check && this.deps.pullRequestsRepo.get(check.pullRequestId)
    if (!check || !pr) throw new AppErrorException('VALIDATION_FAILED')
    if (!check.hasLog || check.logRef === null) throw new AppErrorException('LOG_UNAVAILABLE')
    const read = await fetchLog(
      this.deps.cli,
      { host: pr.host, slug: pr.repoRef },
      check.logRef,
      full
    )
    if (!read.ok) {
      this.deps.log.debug(`forge: a ${pr.host} log is not available (${read.error.kind})`)
      throw new AppErrorException('LOG_UNAVAILABLE')
    }
    return read.value
  }

  /**
   * What Send to brain puts in a message: the request, the failed check and its whole log (the message cuts the
   * window around the error). Errors `VALIDATION_FAILED` for a request or check that is unknown, belongs to
   * another session, or has not failed; `LOG_UNAVAILABLE` when the host gives no log.
   */
  async failedCheck(
    sessionId: string,
    requestId: string,
    checkId: string
  ): Promise<FailedCheckInput> {
    const { pullRequestsRepo, checksRepo, sessionProjectsRepo } = this.deps
    const pr = pullRequestsRepo.get(requestId)
    const project = pr && sessionProjectsRepo.get(pr.sessionProjectId)
    const check = checksRepo.get(checkId)
    if (!pr || !project || project.sessionId !== sessionId) {
      throw new AppErrorException('VALIDATION_FAILED')
    }
    if (!check || check.pullRequestId !== pr.id || check.state !== 'failed') {
      throw new AppErrorException('VALIDATION_FAILED')
    }
    // `log` reads the whole log with `full`, and answers LOG_UNAVAILABLE when it cannot.
    const log = await this.log(check.id, true)
    return {
      repoName: project.projectName,
      host: pr.host,
      number: pr.number,
      title: pr.title,
      checkName: check.name,
      lines: log.lines
    }
  }

  /**
   * What `forge:rerun` runs: one check, or `'failed'` for every failed check of the request. Errors
   * `VALIDATION_FAILED` for an unknown request or check, `FORGE_REJECTED` when there is nothing Arc can start again.
   */
  planRerun(requestId: string, checkId: string): RerunPlan {
    const { pullRequestsRepo, checksRepo, sessionProjectsRepo } = this.deps
    const pr = pullRequestsRepo.get(requestId)
    const project = pr && sessionProjectsRepo.get(pr.sessionProjectId)
    if (!pr || !project) throw new AppErrorException('VALIDATION_FAILED')
    const all = checksRepo.listForPr(pr.id)
    let chosen: PrCheckRow[]
    if (checkId === 'failed') {
      chosen = all.filter((c) => c.state === 'failed')
      if (chosen.length === 0) {
        throw new AppErrorException('FORGE_REJECTED', { reason: 'No failed checks to rerun.' })
      }
    } else {
      const one = all.find((c) => c.id === checkId)
      if (!one) throw new AppErrorException('VALIDATION_FAILED')
      chosen = [one]
    }
    const refs = chosen.map((c) => c.rerunRef)
    if (refs.some((r) => r === null)) {
      throw new AppErrorException('FORGE_REJECTED', {
        reason: 'This check is not one Arc can run again.'
      })
    }
    return {
      input: {
        host: pr.host,
        slug: pr.repoRef,
        scope: checkId === 'failed' ? 'failed' : 'check',
        refs: refs as string[]
      },
      cwd: project.projectPath,
      requestId: pr.id,
      sessionId: project.sessionId,
      repoName: project.projectName,
      host: pr.host,
      number: pr.number,
      names: chosen.map((c) => c.name)
    }
  }

  /**
   * The host started the checks again: they show Running at once, the session's event log says so, and the
   * watcher reads the request now (a check the host has not listed yet counts as running, spike F3).
   */
  reran(plan: RerunPlan): void {
    const { checksRepo, watcher } = this.deps
    const rows = checksRepo.listForPr(plan.requestId).filter((c) => plan.names.includes(c.name))
    checksRepo.upsertMany(
      plan.requestId,
      rows.map((row) => ({
        name: row.name,
        externalId: row.externalId,
        state: 'running' as const,
        startedAt: row.startedAt,
        completedAt: null,
        hasLog: row.hasLog,
        logRef: row.logRef,
        rerunRef: row.rerunRef,
        detailsUrl: row.detailsUrl
      }))
    )
    watcher.noteRerun(plan.requestId)
    this.deps.log.debug(`forge: reran ${plan.names.length} ${plan.host} check(s) (#${plan.number})`)
    try {
      this.deps.logEvent(
        plan.sessionId,
        'check-rerun',
        rerunRequestText(plan.host, plan.number, plan.repoName, plan.names),
        { repo: plan.repoName, host: plan.host, number: plan.number, checks: plan.names }
      )
    } catch (error: unknown) {
      this.deps.log.warn(
        `forge: could not log a rerun (${error instanceof Error ? error.name : 'unknown'})`
      )
    }
    this.deps.emitRequests({ sessionId: plan.sessionId, requests: watcher.list(plan.sessionId) })
    this.deps.onChanged(plan.sessionId)
    watcher.refreshNow(plan.sessionId)
  }
}
