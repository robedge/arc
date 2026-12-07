import { AppErrorException } from '../../../shared/errors'
import type { AppServices } from '../../app/app-services'
import { createRequest, previewCreateCommand, rerunChecks } from '../../forge/forge-publish'
import { handle } from '../register'

/**
 * Pull and merge request channels (spec 017). The one module that may import `forge-publish`: a request is
 * opened only by `forge:create`, whose schema demands `confirm: true`, which only the dialog's Open button sends.
 * The brain, the workers and Skip all approvals have no way here.
 */
export function registerForgeHandlers(
  services: Pick<
    AppServices,
    | 'forge'
    | 'forgeChecks'
    | 'forgeDrafts'
    | 'forgeRuntime'
    | 'requestWatcher'
    | 'sessions'
    | 'shellService'
  >
): void {
  const { forge, forgeChecks, forgeDrafts, forgeRuntime, requestWatcher, sessions, shellService } =
    services
  handle('forge:status', ({ sessionId }) => forge.status(sessionId))
  handle('forge:recheck-auth', ({ host }) => forge.recheckAuth(host))
  handle('forge:open-external', async ({ requestId }) => {
    const url = forge.requestUrl(requestId)
    if (url === undefined) throw new AppErrorException('VALIDATION_FAILED')
    // The shell service accepts only http and https, and records the call instead of opening it under HARNESS_E2E.
    await shellService.openUrl(url)
  })
  // What Arc stored, with no host call; the watcher keeps it current.
  handle('forge:list', ({ sessionId }) => requestWatcher.list(sessionId))
  handle('forge:refresh', ({ sessionId }) => requestWatcher.refresh(sessionId))
  handle('forge:watch', ({ sessionId }) => requestWatcher.watch(sessionId))
  // A check's log is read when it is opened and never stored.
  handle('forge:log', ({ checkId, full }) => forgeChecks.log(checkId, full))
  // Starts checks again on the user's click: no confirmation, nothing new is published (spec 017, 2.5).
  handle('forge:rerun', async ({ checkId, requestId }) => {
    const plan = forgeChecks.planRerun(requestId, checkId)
    const rerun = await refusedAsInvalid(() => rerunChecks(forgeRuntime, plan.input, plan.cwd))
    if (!rerun.ok) {
      throw new AppErrorException('FORGE_REJECTED', { reason: rerun.error.message })
    }
    forgeChecks.reran(plan)
  })
  // One ordinary message to the brain; the renderer names ids only and the log is read here, never sent up.
  handle('forge:send-check', ({ sessionId, requestId, checkId }) =>
    sessions.sendFailedCheck(sessionId, requestId, checkId)
  )
  // Reviewers' comments as one message; the renderer names ids only, the text comes from the stored comments.
  handle('forge:send-comments', ({ sessionId, requestId, commentIds }) =>
    sessions.sendRequestComments(sessionId, requestId, commentIds)
  )
  handle('forge:branches', ({ sessionId, projectId }) => forge.branches(sessionId, projectId))
  handle('forge:draft-template', ({ sessionId, projectId }) =>
    forgeDrafts.template(sessionId, projectId)
  )
  // Returns the id at once; the draft arrives as `forge:draft-chunk` events and ends with `forge:draft-done`.
  handle('forge:draft-start', ({ sessionId, projectId }) => ({
    draftId: forgeDrafts.start(sessionId, projectId)
  }))
  handle('forge:draft-cancel', ({ draftId }) => forgeDrafts.cancel(draftId))
  handle('forge:create-preview', async ({ sessionId, projectId, base, title, draft }) => {
    const { row, ref } = await forge.publishTarget(sessionId, projectId)
    const command = await refusedAsInvalid(() =>
      previewCreateCommand({
        host: ref.host,
        slug: ref.slug,
        base,
        head: row.branchName,
        title,
        draft
      })
    )
    return { command }
  })
  handle('forge:create', async ({ sessionId, projectId, base, title, body, draft }) => {
    const target = await forge.publishTarget(sessionId, projectId)
    const { row, ref } = target
    const input = { host: ref.host, slug: ref.slug, base, head: row.branchName, title, body, draft }
    // The command the dialog showed is built by the same function from the same values.
    const created = await refusedAsInvalid(() =>
      createRequest(forgeRuntime, input, row.projectPath)
    )
    if (!created.ok) {
      throw new AppErrorException('FORGE_REJECTED', { reason: created.error.message })
    }
    return forge.recordCreated(target, created.value, { title, draft, base })
  })
}

/** The command builder refuses values that are not shaped as the hosts take them. */
async function refusedAsInvalid<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error: unknown) {
    throw new AppErrorException('VALIDATION_FAILED', {
      reason: error instanceof Error ? error.message : 'The request is not valid.'
    })
  }
}
