// @spec: 017-pull-requests-and-ci
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { channelNames, channelSchemas, eventNames } from '../../../../src/shared/ipc/contract'
import { call, type Captured } from './capture'
import type { AppServices } from '../../../../src/main/app/app-services'
import { buildCreateCommand } from '../../../../src/main/forge/forge-publish'
import { scriptedExec } from '../../forge/forge-rig'
import type { Answer } from '../../forge/forge-rig'

const captured = vi.hoisted<Captured>(() => new Map())
vi.mock('../../../../src/main/ipc/register', async () => {
  const { registerMock } = await import('./capture')
  return registerMock(captured)
})

const forge = {
  status: vi.fn(async () => [{ projectId: 'p1' }]),
  recheckAuth: vi.fn(async (host: string) => ({
    host,
    auth: 'ok',
    signInCommand: 'gh auth login'
  })),
  requestUrl: vi.fn((id: string) => (id === 'r1' ? 'https://github.com/o/r/pull/1' : undefined)),
  branches: vi.fn(async () => ['dev', 'main']),
  publishTarget: vi.fn(async () => ({
    row: { branchName: 'arc/fix-sync', projectPath: '/repo/api', projectName: 'api' },
    baseBranch: 'dev',
    ref: { host: 'github', slug: 'arc-test/api' }
  })),
  recordCreated: vi.fn(() => ({
    id: 'r9',
    number: 412,
    title: 'Fix it',
    url: 'https://github.com/arc-test/api/pull/412',
    state: 'open'
  }))
}
const forgeDrafts = {
  template: vi.fn(async () => ({ title: 'T', body: 'B' })),
  start: vi.fn(() => 'd1'),
  cancel: vi.fn()
}
const rerunPlan = {
  input: {
    host: 'github',
    slug: 'arc-test/api',
    scope: 'failed',
    refs: ['run:1001/job:2001', 'run:1001/job:2003']
  },
  cwd: '/repo/api',
  requestId: 'r1',
  sessionId: 's1'
}
const forgeChecks = {
  log: vi.fn<(checkId: string, full: boolean) => Promise<unknown>>().mockResolvedValue({
    lines: ['a', 'ERROR: x'],
    firstErrorIndex: 1,
    truncated: false,
    totalLines: 2
  }),
  planRerun: vi.fn<(requestId: string, checkId: string) => unknown>().mockReturnValue(rerunPlan),
  reran: vi.fn()
}
const sessions = {
  sendFailedCheck: vi
    .fn<(sessionId: string, requestId: string, checkId: string) => Promise<{ messageId: number }>>()
    .mockResolvedValue({ messageId: 42 }),
  sendRequestComments: vi
    .fn<
      (
        sessionId: string,
        requestId: string,
        commentIds?: readonly string[]
      ) => Promise<{ messageId: number }>
    >()
    .mockResolvedValue({ messageId: 43 })
}
const shellService = { openUrl: vi.fn(async () => undefined) }
const requestWatcher = {
  list: vi.fn((sessionId: string) => [{ id: 'r1', sessionId }]),
  refresh: vi.fn(async () => undefined),
  watch: vi.fn()
}

let answer: (args: string[]) => Answer
let execCalls: ReturnType<typeof scriptedExec>['calls']

beforeEach(async () => {
  captured.clear()
  vi.clearAllMocks()
  answer = () => ({ stdout: 'https://github.com/arc-test/api/pull/412\n' })
  const scripted = scriptedExec((args) => answer(args))
  execCalls = scripted.calls
  const forgeRuntime = {
    exec: scripted.exec,
    env: { HARNESS_GH_BIN: '/fake/gh', HARNESS_GLAB_BIN: '/fake/glab' },
    isPackaged: false,
    resolvePath: () => Promise.resolve('/usr/bin'),
    log: { debug: vi.fn(), warn: vi.fn() }
  }
  const { registerForgeHandlers } = await import('../../../../src/main/ipc/handlers/forge')
  registerForgeHandlers({
    forge,
    forgeChecks,
    forgeDrafts,
    forgeRuntime,
    requestWatcher,
    sessions,
    shellService
  } as unknown as AppServices)
})

describe('the request list channels', () => {
  it('are in the contract with strict payloads', () => {
    expect(channelNames).toEqual(
      expect.arrayContaining(['forge:list', 'forge:refresh', 'forge:watch'])
    )
    expect(eventNames).toEqual(expect.arrayContaining(['session:requests', 'session:open-prs']))
    expect(channelSchemas['forge:list'].safeParse({ sessionId: 's' }).success).toBe(true)
    expect(channelSchemas['forge:list'].safeParse({}).success).toBe(false)
    expect(channelSchemas['forge:refresh'].safeParse({ sessionId: 's', extra: 1 }).success).toBe(
      false
    )
    expect(channelSchemas['forge:watch'].safeParse({ sessionId: 's' }).success).toBe(true)
    expect(channelSchemas['forge:watch'].safeParse({ sessionId: null }).success).toBe(true)
    expect(channelSchemas['forge:watch'].safeParse({}).success).toBe(false)
  })

  it('forge:list answers from the watcher without reading the host', async () => {
    expect(await call(captured, 'forge:list', { sessionId: 's1' })).toEqual([
      { id: 'r1', sessionId: 's1' }
    ])
    expect(requestWatcher.list).toHaveBeenCalledWith('s1')
    expect(requestWatcher.refresh).not.toHaveBeenCalled()
  })

  it('forge:refresh reads the session now and returns when the read ended', async () => {
    await call(captured, 'forge:refresh', { sessionId: 's1' })
    expect(requestWatcher.refresh).toHaveBeenCalledWith('s1')
  })

  it('forge:watch names the session on screen, or none', async () => {
    await call(captured, 'forge:watch', { sessionId: 's1' })
    await call(captured, 'forge:watch', { sessionId: null })
    expect(requestWatcher.watch.mock.calls).toEqual([['s1'], [null]])
  })
})

describe('forge channels', () => {
  it('are in the contract with strict payloads', () => {
    expect(channelNames).toEqual(
      expect.arrayContaining(['forge:status', 'forge:recheck-auth', 'forge:open-external'])
    )
    expect(channelSchemas['forge:status'].safeParse({ sessionId: 's' }).success).toBe(true)
    expect(channelSchemas['forge:recheck-auth'].safeParse({ host: 'github' }).success).toBe(true)
    expect(channelSchemas['forge:recheck-auth'].safeParse({ host: 'ghe.corp.com' }).success).toBe(
      false
    )
    expect(channelSchemas['forge:open-external'].safeParse({ requestId: 'r1' }).success).toBe(true)
    // The renderer can never hand over an address.
    expect(
      channelSchemas['forge:open-external'].safeParse({ requestId: 'r1', url: 'https://x.test' })
        .success
    ).toBe(false)
    expect(channelSchemas['forge:open-external'].safeParse({ url: 'https://x.test' }).success).toBe(
      false
    )
  })

  it('forge:status and forge:recheck-auth answer from the service', async () => {
    expect(await call(captured, 'forge:status', { sessionId: 's1' })).toEqual([{ projectId: 'p1' }])
    expect(forge.status).toHaveBeenCalledWith('s1')
    expect(await call(captured, 'forge:recheck-auth', { host: 'gitlab' })).toMatchObject({
      host: 'gitlab'
    })
  })

  it('forge:open-external opens the stored address of the request, nothing else', async () => {
    await call(captured, 'forge:open-external', { requestId: 'r1' })
    expect(shellService.openUrl).toHaveBeenCalledWith('https://github.com/o/r/pull/1')
  })

  it('forge:open-external refuses an unknown request and opens nothing', async () => {
    await expect(
      call(captured, 'forge:open-external', { requestId: 'nope' })
    ).rejects.toMatchObject({
      code: 'VALIDATION_FAILED'
    })
    expect(shellService.openUrl).not.toHaveBeenCalled()
  })

  it('the create channels are in the contract with strict payloads', () => {
    expect(channelNames).toEqual(
      expect.arrayContaining([
        'forge:branches',
        'forge:draft-template',
        'forge:create-preview',
        'forge:create'
      ])
    )
    const preview = { sessionId: 's', projectId: 'p', base: 'dev', title: 'T', draft: false }
    expect(channelSchemas['forge:create-preview'].safeParse(preview).success).toBe(true)
    expect(
      channelSchemas['forge:create-preview'].safeParse({ ...preview, body: 'x' }).success
    ).toBe(false)
    expect(
      channelSchemas['forge:branches'].safeParse({ sessionId: 's', projectId: 'p' }).success
    ).toBe(true)
  })

  it('forge:create refuses without confirm: true, and nothing else stands in for it', () => {
    const create = {
      sessionId: 's',
      projectId: 'p',
      base: 'dev',
      title: 'T',
      body: 'B',
      draft: false
    }
    const schema = channelSchemas['forge:create']
    expect(schema.safeParse({ ...create, confirm: true }).success).toBe(true)
    expect(schema.safeParse(create).success).toBe(false)
    expect(schema.safeParse({ ...create, confirm: false }).success).toBe(false)
    expect(schema.safeParse({ ...create, confirm: 'true' }).success).toBe(false)
    expect(schema.safeParse({ ...create, confirm: 1 }).success).toBe(false)
    expect(schema.safeParse({ ...create, confirm: true, head: 'arc/other' }).success).toBe(false)
    expect(schema.safeParse({ ...create, confirm: true, title: '   ' }).success).toBe(false)
  })

  it('forge:branches and forge:draft-template answer from the services', async () => {
    expect(await call(captured, 'forge:branches', { sessionId: 's1', projectId: 'p1' })).toEqual([
      'dev',
      'main'
    ])
    expect(forge.branches).toHaveBeenCalledWith('s1', 'p1')
    expect(
      await call(captured, 'forge:draft-template', { sessionId: 's1', projectId: 'p1' })
    ).toEqual({ title: 'T', body: 'B' })
    expect(forgeDrafts.template).toHaveBeenCalledWith('s1', 'p1')
  })

  it('forge:draft-start answers with the draft id and forge:draft-cancel stops it', async () => {
    expect(await call(captured, 'forge:draft-start', { sessionId: 's1', projectId: 'p1' })).toEqual(
      { draftId: 'd1' }
    )
    expect(forgeDrafts.start).toHaveBeenCalledWith('s1', 'p1')
    await call(captured, 'forge:draft-cancel', { draftId: 'd1' })
    expect(forgeDrafts.cancel).toHaveBeenCalledWith('d1')
    expect(
      channelSchemas['forge:draft-start'].safeParse({ sessionId: 's', projectId: 'p', base: 'x' })
        .success
    ).toBe(false)
    expect(channelSchemas['forge:draft-cancel'].safeParse({ draftId: '' }).success).toBe(false)
    expect(eventNames).toEqual(expect.arrayContaining(['forge:draft-chunk', 'forge:draft-done']))
  })

  it('forge:create-preview shows the command the run would use and runs nothing', async () => {
    const out = await call(captured, 'forge:create-preview', {
      sessionId: 's1',
      projectId: 'p1',
      base: 'dev',
      title: 'Fix it',
      draft: true
    })
    expect(out).toEqual({
      command: buildCreateCommand({
        host: 'github',
        slug: 'arc-test/api',
        base: 'dev',
        head: 'arc/fix-sync',
        title: 'Fix it',
        body: 'whatever the dialog holds',
        draft: true
      }).display
    })
    expect(execCalls).toHaveLength(0)
  })

  it('forge:create runs the previewed command in the project folder and stores the request', async () => {
    const payload = {
      sessionId: 's1',
      projectId: 'p1',
      base: 'dev',
      title: 'Fix it',
      body: 'The body',
      draft: false,
      confirm: true
    }
    const out = await call(captured, 'forge:create', payload)
    expect(out).toMatchObject({ id: 'r9', number: 412 })
    expect(execCalls).toHaveLength(1)
    expect(execCalls[0]?.args.join(' ')).toContain(
      'pr create --repo arc-test/api --base dev --head arc/fix-sync'
    )
    expect(execCalls[0]?.options).toMatchObject({ cwd: '/repo/api', input: 'The body' })
    expect(forge.recordCreated).toHaveBeenCalledWith(
      expect.objectContaining({ baseBranch: 'dev' }),
      { number: 412, url: 'https://github.com/arc-test/api/pull/412' },
      { title: 'Fix it', draft: false, base: 'dev' }
    )
  })

  it("forge:create maps the host's refusal to FORGE_REJECTED and stores nothing", async () => {
    answer = () => ({
      exitCode: 1,
      stderr:
        'a pull request for branch "arc/fix-sync" into branch "dev" already exists:\nhttps://github.com/arc-test/api/pull/7'
    })
    await expect(
      call(captured, 'forge:create', {
        sessionId: 's1',
        projectId: 'p1',
        base: 'dev',
        title: 'Fix it',
        body: 'B',
        draft: false,
        confirm: true
      })
    ).rejects.toMatchObject({
      code: 'FORGE_REJECTED',
      details: { reason: expect.stringContaining('already exists') }
    })
    expect(forge.recordCreated).not.toHaveBeenCalled()
  })

  it('forge:create refuses a branch that could be taken for a flag, before anything runs', async () => {
    await expect(
      call(captured, 'forge:create', {
        sessionId: 's1',
        projectId: 'p1',
        base: '--web',
        title: 'Fix it',
        body: 'B',
        draft: false,
        confirm: true
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    expect(execCalls).toHaveLength(0)
  })
})

describe('forge:log and forge:rerun', () => {
  it('are in the contract with strict payloads', () => {
    expect(channelNames).toEqual(expect.arrayContaining(['forge:log', 'forge:rerun']))
    expect(channelSchemas['forge:log'].safeParse({ checkId: 'c1', full: false }).success).toBe(true)
    expect(channelSchemas['forge:log'].safeParse({ checkId: 'c1' }).success).toBe(false)
    expect(
      channelSchemas['forge:log'].safeParse({ checkId: 'c1', full: true, url: 'x' }).success
    ).toBe(false)
    const rerun = { requestId: 'r1', checkId: 'failed' }
    expect(channelSchemas['forge:rerun'].safeParse(rerun).success).toBe(true)
    expect(channelSchemas['forge:rerun'].safeParse({ ...rerun, checkId: 'c1' }).success).toBe(true)
    expect(channelSchemas['forge:rerun'].safeParse({ ...rerun, checkId: '' }).success).toBe(false)
    expect(channelSchemas['forge:rerun'].safeParse({ ...rerun, argv: ['-X'] }).success).toBe(false)
    expect(channelSchemas['forge:rerun'].safeParse({ requestId: 'r1' }).success).toBe(false)
  })

  it('forge:log answers from the check service', async () => {
    expect(await call(captured, 'forge:log', { checkId: 'c1', full: true })).toMatchObject({
      firstErrorIndex: 1
    })
    expect(forgeChecks.log).toHaveBeenCalledWith('c1', true)
  })

  it('forge:log passes LOG_UNAVAILABLE on', async () => {
    const { AppErrorException } = await import('../../../../src/shared/errors')
    forgeChecks.log.mockRejectedValueOnce(new AppErrorException('LOG_UNAVAILABLE'))
    await expect(call(captured, 'forge:log', { checkId: 'c1', full: false })).rejects.toMatchObject(
      { code: 'LOG_UNAVAILABLE' }
    )
  })

  it('forge:rerun runs the planned command in the project folder, then marks the checks running', async () => {
    answer = () => ({})
    await call(captured, 'forge:rerun', { requestId: 'r1', checkId: 'failed' })
    expect(forgeChecks.planRerun).toHaveBeenCalledWith('r1', 'failed')
    expect(execCalls.map((c) => c.args)).toEqual([
      ['run', 'rerun', '1001', '--repo', 'arc-test/api', '--failed']
    ])
    expect(execCalls[0]?.options.cwd).toBe('/repo/api')
    expect(forgeChecks.reran).toHaveBeenCalledWith(rerunPlan)
  })

  it("forge:rerun maps the host's refusal to FORGE_REJECTED and marks nothing", async () => {
    answer = () => ({
      exitCode: 1,
      stderr: 'run 1001 cannot be rerun; This workflow is already running\n'
    })
    await expect(
      call(captured, 'forge:rerun', { requestId: 'r1', checkId: 'failed' })
    ).rejects.toMatchObject({
      code: 'FORGE_REJECTED',
      details: { reason: 'run 1001 cannot be rerun; This workflow is already running' }
    })
    expect(forgeChecks.reran).not.toHaveBeenCalled()
  })

  it('forge:rerun does not run anything for a request or check the service refuses', async () => {
    const { AppErrorException } = await import('../../../../src/shared/errors')
    forgeChecks.planRerun.mockImplementationOnce(() => {
      throw new AppErrorException('VALIDATION_FAILED')
    })
    await expect(
      call(captured, 'forge:rerun', { requestId: 'nope', checkId: 'failed' })
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    expect(execCalls).toHaveLength(0)
    expect(forgeChecks.reran).not.toHaveBeenCalled()
  })
})

describe('forge:send-check', () => {
  it('takes ids only, strictly', () => {
    const schema = channelSchemas['forge:send-check']
    const ok = { sessionId: 's1', requestId: 'r1', checkId: 'c1' }
    expect(schema.safeParse(ok).success).toBe(true)
    expect(schema.safeParse({ ...ok, checkId: '' }).success).toBe(false)
    expect(schema.safeParse({ sessionId: 's1', requestId: 'r1' }).success).toBe(false)
    expect(schema.safeParse({ ...ok, log: 'text' }).success).toBe(false)
  })

  it('sends through the session service and returns the message id', async () => {
    expect(
      await call(captured, 'forge:send-check', { sessionId: 's1', requestId: 'r1', checkId: 'c1' })
    ).toEqual({ messageId: 42 })
    expect(sessions.sendFailedCheck).toHaveBeenCalledWith('s1', 'r1', 'c1')
  })

  it('passes LOG_UNAVAILABLE on', async () => {
    const { AppErrorException } = await import('../../../../src/shared/errors')
    sessions.sendFailedCheck.mockRejectedValueOnce(new AppErrorException('LOG_UNAVAILABLE'))
    await expect(
      call(captured, 'forge:send-check', { sessionId: 's1', requestId: 'r1', checkId: 'c1' })
    ).rejects.toMatchObject({ code: 'LOG_UNAVAILABLE' })
  })
})

describe('forge:send-comments', () => {
  it('takes ids only, strictly, and none means every new comment', () => {
    const schema = channelSchemas['forge:send-comments']
    const ok = { sessionId: 's1', requestId: 'r1' }
    expect(schema.safeParse(ok).success).toBe(true)
    expect(schema.safeParse({ ...ok, commentIds: ['c1', 'c2'] }).success).toBe(true)
    expect(schema.safeParse({ ...ok, commentIds: [] }).success).toBe(false)
    expect(schema.safeParse({ ...ok, commentIds: [''] }).success).toBe(false)
    expect(schema.safeParse({ ...ok, commentIds: 'new' }).success).toBe(false)
    expect(schema.safeParse({ sessionId: 's1' }).success).toBe(false)
    // The text of a comment is never accepted from the renderer.
    expect(schema.safeParse({ ...ok, body: 'text' }).success).toBe(false)
    expect(schema.safeParse({ ...ok, comments: [{ body: 'x' }] }).success).toBe(false)
  })

  it('sends through the session service and returns the message id', async () => {
    expect(
      await call(captured, 'forge:send-comments', { sessionId: 's1', requestId: 'r1' })
    ).toEqual({ messageId: 43 })
    expect(sessions.sendRequestComments).toHaveBeenLastCalledWith('s1', 'r1', undefined)
    await call(captured, 'forge:send-comments', {
      sessionId: 's1',
      requestId: 'r1',
      commentIds: ['c1']
    })
    expect(sessions.sendRequestComments).toHaveBeenLastCalledWith('s1', 'r1', ['c1'])
  })

  it('passes VALIDATION_FAILED on', async () => {
    const { AppErrorException } = await import('../../../../src/shared/errors')
    sessions.sendRequestComments.mockRejectedValueOnce(new AppErrorException('VALIDATION_FAILED'))
    await expect(
      call(captured, 'forge:send-comments', { sessionId: 's1', requestId: 'r1' })
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
  })
})
