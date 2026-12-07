// @spec: 017-pull-requests-and-ci
import { describe, expect, it, vi } from 'vitest'
import { CheckService } from '../../../src/main/forge/check-service'
import type { RequestWatcher } from '../../../src/main/forge/request-watcher'
import { fixture, scriptedExec, testCli } from './forge-rig'
import { check, useRequestDb } from './request-rig'

const db = useRequestDb()

function setup(answer: (args: string[]) => { stdout?: string; exitCode?: number } = () => ({})) {
  const { exec, calls } = scriptedExec((args) => answer(args))
  const { cli } = testCli(exec)
  const watcher = {
    noteRerun: vi.fn(),
    refreshNow: vi.fn(),
    list: vi.fn((sessionId: string) => [{ id: 'view', sessionId }])
  } as unknown as Pick<RequestWatcher, 'noteRerun' | 'refreshNow' | 'list'>
  const emitRequests = vi.fn()
  const onChanged = vi.fn()
  const logEvent = vi.fn()
  const { prs, checks, sessionProjects } = db()
  const service = new CheckService({
    cli,
    pullRequestsRepo: prs,
    checksRepo: checks,
    sessionProjectsRepo: sessionProjects,
    watcher,
    emitRequests,
    onChanged,
    logEvent,
    log: { debug: vi.fn(), warn: vi.fn() }
  })
  return { service, calls, watcher, emitRequests, onChanged, logEvent }
}

/** A request with two failed checks (build, test), a passed one (lint) and a passed outside one (preview). */
function seed() {
  const pr = db().addRequest('s1', 412)
  db().checks.upsertMany(pr.id, [
    check('build', {
      state: 'failed',
      externalId: '2001',
      hasLog: true,
      logRef: 'run:1001/job:2001',
      rerunRef: 'run:1001/job:2001',
      startedAt: 10,
      completedAt: 20
    }),
    check('test', {
      state: 'failed',
      externalId: '2003',
      hasLog: true,
      logRef: 'run:1001/job:2003',
      rerunRef: 'run:1001/job:2003'
    }),
    check('lint', {
      state: 'passed',
      hasLog: true,
      logRef: 'run:1001/job:2002',
      rerunRef: 'run:1001/job:2002'
    }),
    check('preview', { state: 'passed' })
  ])
  const byName = (name: string) =>
    db()
      .checks.listForPr(pr.id)
      .find((c) => c.name === name)!
  return { pr, byName }
}

describe('CheckService.log', () => {
  it('reads the log of a check through the read-only runner and cleans it', async () => {
    const { byName } = seed()
    const { service, calls } = setup(() => ({ stdout: fixture('gh', 'f3-failed-job-log.txt') }))
    const log = await service.log(byName('build').id, false)
    expect(calls[0]!.args).toEqual(['api', 'repos/o/api/actions/jobs/2001/logs'])
    expect(log.lines[log.firstErrorIndex as number]).toBe('ERROR: something')
  })

  it('an outside check has no log: LOG_UNAVAILABLE, and no process runs', async () => {
    const { byName } = seed()
    const { service, calls } = setup()
    await expect(service.log(byName('preview').id, false)).rejects.toMatchObject({
      code: 'LOG_UNAVAILABLE'
    })
    expect(calls).toHaveLength(0)
  })

  it('a host that will not give the log is LOG_UNAVAILABLE too', async () => {
    const { byName } = seed()
    const { service } = setup(() => ({ exitCode: 1 }))
    await expect(service.log(byName('build').id, true)).rejects.toMatchObject({
      code: 'LOG_UNAVAILABLE'
    })
  })

  it('an unknown check is refused', async () => {
    seed()
    await expect(setup().service.log('nope', false)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED'
    })
  })
})

describe('CheckService.failedCheck', () => {
  it('gives the request, the check and the whole cleaned log', async () => {
    const { pr, byName } = seed()
    const { service } = setup(() => ({ stdout: fixture('gh', 'f3-failed-job-log.txt') }))
    const input = await service.failedCheck('s1', pr.id, byName('build').id)
    expect(input).toMatchObject({
      repoName: 'api',
      host: 'github',
      number: 412,
      title: 'Request 412',
      checkName: 'build'
    })
    expect(input.lines).toContain('ERROR: something')
  })

  it('refuses a passed check, another request, another session and an unknown id, running nothing', async () => {
    const { pr, byName } = seed()
    const other = db().addRequest('s2', 9)
    const { service, calls } = setup()
    const cases: [string, string, string][] = [
      ['s1', pr.id, byName('lint').id],
      ['s1', other.id, byName('build').id],
      ['s2', pr.id, byName('build').id],
      ['s1', pr.id, 'nope'],
      ['s1', 'nope', byName('build').id]
    ]
    for (const [sessionId, requestId, checkId] of cases) {
      await expect(service.failedCheck(sessionId, requestId, checkId)).rejects.toMatchObject({
        code: 'VALIDATION_FAILED'
      })
    }
    expect(calls).toHaveLength(0)
  })

  it('is LOG_UNAVAILABLE when the host gives no log', async () => {
    const { pr, byName } = seed()
    const { service } = setup(() => ({ exitCode: 1 }))
    await expect(service.failedCheck('s1', pr.id, byName('build').id)).rejects.toMatchObject({
      code: 'LOG_UNAVAILABLE'
    })
  })
})

describe('CheckService.planRerun', () => {
  it('one check: its own ref, the project folder, the session', () => {
    const { pr, byName } = seed()
    const plan = setup().service.planRerun(pr.id, byName('build').id)
    expect(plan).toMatchObject({
      input: { host: 'github', slug: 'o/api', scope: 'check', refs: ['run:1001/job:2001'] },
      cwd: '/repo/api',
      requestId: pr.id,
      sessionId: 's1',
      repoName: 'api',
      number: 412,
      names: ['build']
    })
  })

  it("'failed': every failed check, with the ref of each", () => {
    const pr = db().addRequest('s1', 5)
    db().checks.upsertMany(pr.id, [
      check('build', { state: 'failed', rerunRef: 'run:1/job:2' }),
      check('test', { state: 'failed', rerunRef: 'run:1/job:3' }),
      check('lint')
    ])
    const plan = setup().service.planRerun(pr.id, 'failed')
    expect(plan.input).toMatchObject({ scope: 'failed', refs: ['run:1/job:2', 'run:1/job:3'] })
    expect(plan.names).toEqual(['build', 'test'])
  })

  it("'failed' with a failed check from an outside service refuses instead of skipping it quietly", () => {
    const { pr } = seed()
    db().checks.upsertMany(pr.id, [check('preview', { state: 'failed' })])
    expect(() => setup().service.planRerun(pr.id, 'failed')).toThrowError(
      expect.objectContaining({ code: 'FORGE_REJECTED' })
    )
  })

  it("'failed' with none failed is refused with a message, not a command", () => {
    const pr = db().addRequest('s1', 7)
    db().checks.upsertMany(pr.id, [check('lint')])
    expect(() => setup().service.planRerun(pr.id, 'failed')).toThrowError(
      expect.objectContaining({
        code: 'FORGE_REJECTED',
        details: { reason: 'No failed checks to rerun.' }
      })
    )
  })

  it('an unknown request or check is refused', () => {
    const { pr } = seed()
    expect(() => setup().service.planRerun('nope', 'failed')).toThrowError(
      expect.objectContaining({ code: 'VALIDATION_FAILED' })
    )
    expect(() => setup().service.planRerun(pr.id, 'nope')).toThrowError(
      expect.objectContaining({ code: 'VALIDATION_FAILED' })
    )
  })
})

describe('CheckService.reran', () => {
  it('marks the checks running at once, logs the event, tells the watcher and reads now', () => {
    const { pr, byName } = seed()
    const s = setup()
    const plan = s.service.planRerun(pr.id, 'failed')
    s.service.reran(plan)
    expect(byName('build')).toMatchObject({ state: 'running', completedAt: null, startedAt: 10 })
    expect(byName('test').state).toBe('running')
    // Only what was rerun changes.
    expect(byName('lint').state).toBe('passed')
    expect(byName('preview').state).toBe('passed')
    expect(s.watcher.noteRerun).toHaveBeenCalledWith(pr.id)
    expect(s.watcher.refreshNow).toHaveBeenCalledWith('s1')
    expect(s.emitRequests).toHaveBeenCalledWith({
      sessionId: 's1',
      requests: [{ id: 'view', sessionId: 's1' }]
    })
    expect(s.onChanged).toHaveBeenCalledWith('s1')
    expect(s.logEvent).toHaveBeenCalledWith(
      's1',
      'check-rerun',
      'You reran 2 failed checks in api PR #412',
      { repo: 'api', host: 'github', number: 412, checks: ['build', 'test'] }
    )
  })

  it('one check reads "You reran build in api PR #412"', () => {
    const { pr, byName } = seed()
    const s = setup()
    s.service.reran(s.service.planRerun(pr.id, byName('build').id))
    expect(s.logEvent.mock.calls[0]?.[2]).toBe('You reran build in api PR #412')
    expect(byName('test').state).toBe('failed')
  })

  it('a GitLab request says MR !', () => {
    const pr = db().addRequest('s1', 9, { host: 'gitlab', repoRef: 'g/api' })
    db().checks.upsertMany(pr.id, [
      check('build', {
        state: 'failed',
        hasLog: true,
        logRef: 'project:5/job:1',
        rerunRef: 'project:5/job:1'
      })
    ])
    const s = setup()
    s.service.reran(s.service.planRerun(pr.id, 'failed'))
    expect(s.logEvent.mock.calls[0]?.[2]).toBe('You reran build in api MR !9')
  })
})
