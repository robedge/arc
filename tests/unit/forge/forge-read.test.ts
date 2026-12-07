// @spec: 017-pull-requests-and-ci
import { describe, expect, it } from 'vitest'
import {
  fetchLog,
  findRequest,
  listChecks,
  parseConcatenatedArrays,
  pickRequest,
  readRequest
} from '../../../src/main/forge/forge-read'
import type { ForgeRequest, RepoRef, RequestRead } from '../../../src/main/forge/forge-types'
import { fixture, scriptedExec, testCli } from './forge-rig'

const gh: RepoRef = { host: 'github', slug: 'cli/cli' }
const gl: RepoRef = { host: 'gitlab', slug: 'gitlab-org/cli' }

interface GhItem {
  number: number
  title: string
  state: string
  isDraft: boolean
  [key: string]: unknown
}
const ghList = (): GhItem[] => JSON.parse(fixture('gh', 'pr-list.json')) as GhItem[]
interface GlItem {
  iid: number
  state: string
  draft: boolean
  [key: string]: unknown
}
const glList = (): GlItem[] => JSON.parse(fixture('glab', 'mr-list.json')) as GlItem[]

function runWith(stdout: string, ref: RepoRef, branch = 'arc/fix-sync') {
  const { exec, calls } = scriptedExec(() => ({ stdout }))
  return findRequest(testCli(exec).cli, ref, branch).then((result) => ({ result, calls }))
}

describe('findRequest on GitHub', () => {
  it('lists the branch in every state with the fields it needs, never pr view', async () => {
    const { result, calls } = await runWith('[]', gh)
    expect(result).toEqual({ ok: true, value: null })
    expect(calls[0]!.args).toEqual([
      'pr',
      'list',
      '--repo',
      'cli/cli',
      '--head',
      'arc/fix-sync',
      '--state',
      'all',
      '--json',
      'number,title,url,state,isDraft,baseRefName,headRefOid'
    ])
  })

  it('reads the recorded list: the newest of the open requests, a draft as draft', async () => {
    const { result } = await runWith(fixture('gh', 'pr-list.json'), gh)
    expect(result).toEqual({
      ok: true,
      value: {
        number: 15270,
        title: 'fix(skills): fail update when repository resolution fails',
        url: 'https://github.com/cli/cli/pull/15270',
        state: 'draft',
        targetBranch: 'trunk',
        headSha: '9282fb6060aed5bc4820e8f7eb3f4a1cbd9e9fa7'
      }
    })
  })

  it('prefers an open or draft request over a newer closed or merged one', async () => {
    const list = ghList()
    list[0] = { ...list[0]!, number: 15300, state: 'CLOSED', isDraft: false }
    list[1] = { ...list[1]!, number: 15290, state: 'MERGED', isDraft: false }
    const { result } = await runWith(JSON.stringify(list), gh)
    expect(result).toMatchObject({ ok: true, value: { number: 15267, state: 'open' } })
  })

  it('falls back to the newest request when none is open', async () => {
    const list = ghList().map((item, i) => ({
      ...item,
      state: i % 2 === 0 ? 'CLOSED' : 'MERGED',
      isDraft: false
    }))
    const { result } = await runWith(JSON.stringify(list), gh)
    expect(result).toMatchObject({ ok: true, value: { number: 15270, state: 'closed' } })
  })

  it('is null when the branch has no request (the recorded empty list)', async () => {
    const { result } = await runWith(fixture('gh', 'pr-list-no-match.json'), gh)
    expect(result).toEqual({ ok: true, value: null })
  })

  it('drops an item that is not a request and refuses an address that is not on the host', async () => {
    const list = ghList()
    list[0] = { ...list[0]!, url: 'https://evil.example/cli/cli/pull/1' }
    list[1] = { ...list[1]!, url: 'javascript:alert(1)' }
    const rest = JSON.stringify([...list.slice(0, 2), { nothing: true }, ...list.slice(2)])
    const { result } = await runWith(rest, gh)
    expect(result).toMatchObject({ ok: true, value: { number: 15267 } })
  })

  it('is an unusable answer when nothing in the list fits, or it is not a list', async () => {
    for (const text of ['{"number":1}', 'not json', '[{"number":"x"}]']) {
      const { result } = await runWith(text, gh)
      expect(result).toMatchObject({ ok: false, error: { kind: 'rejected' } })
    }
  })

  it('passes the host failure on', async () => {
    const { exec } = scriptedExec(() => ({
      exitCode: 4,
      stderr: fixture('gh', 'pr-list-signed-out.stderr.txt')
    }))
    expect(await findRequest(testCli(exec).cli, gh, 'arc/x')).toMatchObject({
      ok: false,
      error: { kind: 'not-signed-in', exitCode: 4 }
    })
  })
})

describe('findRequest on GitLab', () => {
  it('reads the project merge request list by source branch, with the project path and branch encoded', async () => {
    const { calls } = await runWith('[]', { host: 'gitlab', slug: 'group/sub/project' }, 'arc/fix')
    expect(calls[0]!.args).toEqual([
      'api',
      'projects/group%2Fsub%2Fproject/merge_requests?source_branch=arc%2Ffix&state=all'
    ])
  })

  it('reads the recorded list: the newest live merge request, a draft as draft', async () => {
    const { result } = await runWith(fixture('glab', 'mr-list.json'), gl)
    expect(result).toMatchObject({
      ok: true,
      value: {
        number: 4382,
        state: 'draft',
        url: 'https://gitlab.com/gitlab-org/cli/-/merge_requests/4382',
        targetBranch: '634674-poc-tool-call-policy',
        headSha: '1eac2c895b60aa4c6e499827cddf430c48d02efa'
      }
    })
  })

  it('prefers an opened merge request over a newer merged or closed one, and maps locked to closed', async () => {
    const list = glList()
    list[0] = { ...list[0]!, iid: 5000, state: 'merged' }
    list[1] = { ...list[1]!, iid: 4990, state: 'locked' }
    list[2] = { ...list[2]!, iid: 4180, state: 'opened', draft: false }
    const { result } = await runWith(JSON.stringify(list), gl)
    expect(result).toMatchObject({ ok: true, value: { number: 4180, state: 'open' } })
    const none = glList().map((m, i) => ({ ...m, state: i === 0 ? 'merged' : 'locked' }))
    expect(await runWith(JSON.stringify(none), gl).then((r) => r.result)).toMatchObject({
      ok: true,
      value: { number: 4382, state: 'closed' }
    })
  })

  it('is null for the recorded empty list, and an unusable answer for a bad one', async () => {
    expect((await runWith(fixture('glab', 'mr-list-no-match.json'), gl)).result).toEqual({
      ok: true,
      value: null
    })
    expect((await runWith('{"message":"401"}', gl)).result).toMatchObject({
      ok: false,
      error: { kind: 'rejected' }
    })
  })

  it('passes a signed-out failure on', async () => {
    const { exec } = scriptedExec(() => ({
      exitCode: 1,
      stderr: fixture('glab', 'api-signed-out.stderr.txt')
    }))
    expect(await findRequest(testCli(exec).cli, gl, 'arc/x')).toMatchObject({
      ok: false,
      error: { kind: 'not-signed-in' }
    })
  })
})

describe('pickRequest', () => {
  const r = (number: number, state: ForgeRequest['state']): ForgeRequest => ({
    number,
    title: `t${number}`,
    url: `https://github.com/o/r/pull/${number}`,
    state,
    targetBranch: 'main',
    headSha: null
  })

  it('open or draft first, the highest number among them; else the highest number; else nothing', () => {
    expect(pickRequest([r(9, 'closed'), r(3, 'open'), r(5, 'draft')])?.number).toBe(5)
    expect(pickRequest([r(2, 'merged'), r(7, 'closed'), r(4, 'merged')])?.number).toBe(7)
    expect(pickRequest([])).toBeNull()
  })
})

// ---- one request, by number ----

describe('readRequest', () => {
  it('GitHub: pr view by number with the fields it needs, mapped like the list', async () => {
    const item = ghList()[0]!
    const { exec, calls } = scriptedExec(() => ({ stdout: JSON.stringify(item) }))
    const result = await readRequest(testCli(exec).cli, gh, item.number)
    expect(calls[0]!.args).toEqual([
      'pr',
      'view',
      String(item.number),
      '--repo',
      'cli/cli',
      '--json',
      'number,title,url,state,isDraft,baseRefName,headRefOid'
    ])
    expect(result).toMatchObject({
      ok: true,
      value: { number: item.number, state: 'draft', pipeline: null }
    })
  })

  it('refuses an answer for another number', async () => {
    const { exec } = scriptedExec(() => ({ stdout: JSON.stringify(ghList()[0]) }))
    expect(await readRequest(testCli(exec).cli, gh, 1)).toMatchObject({
      ok: false,
      error: { kind: 'rejected' }
    })
  })

  it('GitLab: the single merge request, with its head pipeline and the pipeline owner project', async () => {
    const { exec, calls } = scriptedExec(() => ({ stdout: fixture('glab', 'mr-view.json') }))
    const result = await readRequest(testCli(exec).cli, gl, 4654)
    expect(calls[0]!.args).toEqual(['api', 'projects/gitlab-org%2Fcli/merge_requests/4654'])
    expect(result).toMatchObject({
      ok: true,
      value: {
        number: 4654,
        state: 'open',
        targetBranch: 'main',
        pipeline: { id: 3158024070, projectId: 89737520, status: 'success' }
      }
    })
  })

  it('GitLab: a merge request without a head pipeline has none', async () => {
    const mr = JSON.parse(fixture('glab', 'mr-view.json')) as Record<string, unknown>
    delete mr['head_pipeline']
    const { exec } = scriptedExec(() => ({ stdout: JSON.stringify(mr) }))
    expect(await readRequest(testCli(exec).cli, gl, 4654)).toMatchObject({
      ok: true,
      value: { pipeline: null }
    })
  })
})

// ---- checks ----

const ghRead = (number = 1): RequestRead => ({
  number,
  title: 't',
  url: 'https://github.com/cli/cli/pull/1',
  state: 'open',
  targetBranch: 'trunk',
  headSha: 'abc',
  pipeline: null
})
const glRead = (pipeline: RequestRead['pipeline']): RequestRead => ({
  ...ghRead(4654),
  url: 'https://gitlab.com/gitlab-org/cli/-/merge_requests/4654',
  pipeline
})

function checksOf(stdout: string, ref: RepoRef, request: RequestRead) {
  const { exec, calls } = scriptedExec(() => ({ stdout }))
  return listChecks(testCli(exec).cli, ref, request).then((result) => ({ result, calls }))
}

describe('listChecks on GitHub', () => {
  it('asks pr checks for json and counts exit code 8 as an answer', async () => {
    const { exec, calls } = scriptedExec(() => ({ stdout: '[]', exitCode: 8 }))
    const result = await listChecks(testCli(exec).cli, gh, ghRead(15270))
    expect(calls[0]!.args).toEqual([
      'pr',
      'checks',
      '15270',
      '--repo',
      'cli/cli',
      '--json',
      'bucket,name,state,link,startedAt,completedAt,workflow'
    ])
    expect(result).toEqual({ ok: true, value: { checks: [], noJobs: false } })
  })

  it('reads an Actions job: run and job ids from the link, a log and a rerun reference', async () => {
    const { result } = await checksOf(fixture('gh', 'pr-checks.json'), gh, ghRead())
    expect(result.ok && result.value.checks).toContainEqual({
      name: 'build (macos-latest)',
      state: 'passed',
      externalId: '145313665280',
      startedAt: Date.parse('2026-12-04T19:41:14Z'),
      completedAt: Date.parse('2026-12-04T19:47:39Z'),
      hasLog: true,
      logRef: 'run:44657416158/job:145313665280',
      rerunRef: 'run:44657416158/job:145313665280',
      detailsUrl: 'https://github.com/cli/cli/actions/runs/44657416158/job/145313665280'
    })
  })

  it('a check run that is not an Actions job has no log, but keeps its link', async () => {
    const { result } = await checksOf(fixture('gh', 'pr-checks.json'), gh, ghRead())
    expect(result.ok && result.value.checks.find((c) => c.name === 'CodeQL')).toMatchObject({
      state: 'passed',
      externalId: null,
      hasLog: false,
      logRef: null,
      rerunRef: null,
      detailsUrl: 'https://github.com/cli/cli/runs/145313985379'
    })
  })

  it('an outside status has no log; pending is waiting when queued and unstarted dates are null', async () => {
    const { result } = await checksOf(
      fixture('gh', 'pr-checks-failed-and-pending.json'),
      { host: 'github', slug: 'vercel/next.js' },
      ghRead()
    )
    const byName = (name: string) => result.ok && result.value.checks.find((c) => c.name === name)
    expect(byName('Vercel Security Review')).toMatchObject({
      state: 'failed',
      hasLog: false,
      detailsUrl: expect.stringContaining('https://vercel.com/') as unknown
    })
    expect(byName('Vercel – Code Owners')).toMatchObject({ state: 'waiting', completedAt: null })
    expect(byName('Vercel CI')).toMatchObject({
      state: 'failed',
      startedAt: null,
      completedAt: null
    })
    expect(byName('label')).toMatchObject({
      state: 'passed',
      hasLog: true,
      externalId: '145704810737'
    })
  })

  it('a running job is running, its zero completion date is no time', async () => {
    const { result } = await checksOf(
      fixture('gh', 'f3-pr-checks-during-rerun.json'),
      { host: 'github', slug: 'scratch-owner/arc-forge-scratch' },
      ghRead()
    )
    expect(result.ok && result.value.checks.find((c) => c.name === 'slow')).toMatchObject({
      state: 'running',
      startedAt: Date.parse('2026-12-06T04:19:23Z'),
      completedAt: null
    })
  })

  it('maps every bucket: pass, fail, pending, skipping, cancel', async () => {
    const item = (bucket: string, name: string, state = 'X') => ({
      bucket,
      name,
      state,
      link: 'https://example.com/x',
      startedAt: '0001-01-01T00:00:00Z',
      completedAt: '0001-01-01T00:00:00Z',
      workflow: ''
    })
    const { result } = await checksOf(
      JSON.stringify([
        item('pass', 'a'),
        item('fail', 'b'),
        item('pending', 'c', 'IN_PROGRESS'),
        item('pending', 'd', 'QUEUED'),
        item('skipping', 'e'),
        item('cancel', 'f'),
        item('mystery', 'g')
      ]),
      gh,
      ghRead()
    )
    expect(result.ok && result.value.checks.map((c) => [c.name, c.state])).toEqual([
      ['a', 'passed'],
      ['b', 'failed'],
      ['c', 'running'],
      ['d', 'waiting'],
      ['e', 'skipped'],
      ['f', 'cancelled']
    ])
  })

  it('tells two jobs of the same name apart by their workflow', async () => {
    const job = (workflow: string, id: number) => ({
      bucket: 'pass',
      name: 'build',
      state: 'SUCCESS',
      link: `https://github.com/cli/cli/actions/runs/1/job/${id}`,
      startedAt: '2026-12-04T19:41:14Z',
      completedAt: '2026-12-04T19:41:15Z',
      workflow
    })
    const { result } = await checksOf(
      JSON.stringify([job('ci', 1), job('release', 2)]),
      gh,
      ghRead()
    )
    expect(result.ok && result.value.checks.map((c) => c.name)).toEqual([
      'ci / build',
      'release / build'
    ])
  })

  it('a request whose checks do not exist yet has none', async () => {
    const { exec } = scriptedExec(() => ({
      exitCode: 1,
      stderr: "no checks reported on the 'arc/fix' branch\n"
    }))
    expect(await listChecks(testCli(exec).cli, gh, ghRead())).toEqual({
      ok: true,
      value: { checks: [], noJobs: false }
    })
  })

  it('an answer that is not a list is refused', async () => {
    const { result } = await checksOf('{"nope":1}', gh, ghRead())
    expect(result).toMatchObject({ ok: false, error: { kind: 'rejected' } })
  })
})

describe('listChecks on GitLab', () => {
  const pipeline = { id: 3158024070, projectId: 89737520, status: 'failed' }

  it('reads the jobs in the pipeline owner project, all pages', async () => {
    const { result, calls } = await checksOf(
      fixture('glab', 'pipeline-jobs.json'),
      gl,
      glRead(pipeline)
    )
    expect(calls[0]!.args).toEqual([
      'api',
      'projects/89737520/pipelines/3158024070/jobs?per_page=100',
      '--paginate'
    ])
    expect(result.ok && result.value.noJobs).toBe(false)
    const checks = result.ok ? result.value.checks : []
    expect(checks).toHaveLength(13)
    expect(checks.find((c) => c.name === 'tests:unit')).toMatchObject({
      state: 'failed',
      externalId: '18670508415',
      hasLog: true,
      logRef: 'project:89737520/job:18670508415',
      rerunRef: 'project:89737520/job:18670508415',
      detailsUrl: 'https://gitlab.com/person-4/cli/-/jobs/18670508415'
    })
    expect(checks.find((c) => c.name === 'tests:coverage')).toMatchObject({
      state: 'skipped',
      hasLog: false,
      logRef: null,
      startedAt: null
    })
    expect(checks.filter((c) => c.state === 'waiting')).toHaveLength(1)
  })

  it('reads pages printed back to back', async () => {
    const jobs = JSON.parse(fixture('glab', 'pipeline-jobs.json')) as unknown[]
    const pages = `${JSON.stringify(jobs.slice(0, 5))}\n${JSON.stringify(jobs.slice(5))}\n`
    const { result } = await checksOf(pages, gl, glRead(pipeline))
    expect(result.ok && result.value.checks).toHaveLength(13)
  })

  it('a running job runs, a retried job counts once with its newest id', async () => {
    const { result } = await checksOf(
      fixture('glab', 'f3-pipeline-jobs-during-retry.json'),
      gl,
      glRead(pipeline)
    )
    const checks = result.ok ? result.value.checks : []
    const names = checks.map((c) => c.name)
    expect(new Set(names).size).toBe(names.length)
    expect(checks.some((c) => c.state === 'running' || c.state === 'waiting')).toBe(true)
  })

  it('maps every status, and a job that has not run has no log', async () => {
    const job = (id: number, status: string) => ({ id, name: `j${id}`, status, web_url: null })
    const statuses = [
      'created',
      'pending',
      'waiting_for_resource',
      'scheduled',
      'manual',
      'running',
      'success',
      'failed',
      'canceled',
      'skipped'
    ]
    const { result } = await checksOf(
      JSON.stringify(statuses.map((s, i) => job(i + 1, s))),
      gl,
      glRead(pipeline)
    )
    expect(result.ok && result.value.checks.map((c) => [c.state, c.hasLog])).toEqual([
      ['waiting', false],
      ['waiting', false],
      ['waiting', false],
      ['waiting', false],
      ['waiting', false],
      ['running', true],
      ['passed', true],
      ['failed', true],
      ['cancelled', true],
      ['skipped', false]
    ])
  })

  it('a failed pipeline without a job is "no jobs", not a failed check', async () => {
    const { result } = await checksOf('[]', gl, glRead(pipeline))
    expect(result).toEqual({ ok: true, value: { checks: [], noJobs: true } })
  })

  it('a pipeline that is running without a job yet is not "no jobs"', async () => {
    const { result } = await checksOf('[]', gl, glRead({ ...pipeline, status: 'running' }))
    expect(result).toEqual({ ok: true, value: { checks: [], noJobs: false } })
  })

  it('no head pipeline: no checks and no call', async () => {
    const { result, calls } = await checksOf('[]', gl, glRead(null))
    expect(result).toEqual({ ok: true, value: { checks: [], noJobs: false } })
    expect(calls).toHaveLength(0)
  })
})

describe('parseConcatenatedArrays', () => {
  it('joins pages, one array each', () => {
    expect(parseConcatenatedArrays('[1,2][3]\n[4]')).toEqual([1, 2, 3, 4])
  })

  it('is not fooled by brackets inside strings', () => {
    expect(parseConcatenatedArrays('[{"a":"]["}][{"b":"\\"]"}]')).toEqual([
      { a: '][' },
      { b: '"]' }
    ])
  })

  it('refuses text that is not arrays', () => {
    expect(parseConcatenatedArrays('{"message":"404"}')).toBeUndefined()
    expect(parseConcatenatedArrays('[1,2')).toBeUndefined()
    expect(parseConcatenatedArrays('')).toEqual([])
  })
})

describe('fetchLog', () => {
  it('GitHub: reads the job log of the check run and cleans it (spike F1)', async () => {
    const { exec, calls } = scriptedExec(() => ({ stdout: fixture('gh', 'api-job-logs.txt') }))
    const out = await fetchLog(testCli(exec).cli, gh, 'run:1001/job:2001', true)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.args).toEqual(['api', 'repos/cli/cli/actions/jobs/2001/logs'])
    expect(calls[0]!.options.timeout).toBe(60_000)
    if (!out.ok) throw new Error('unreachable')
    expect(out.value.totalLines).toBe(273)
    expect(out.value.firstErrorIndex).toBe(221)
    expect(out.value.truncated).toBe(false)
  })

  it('GitHub: a short view shows the last 500 lines only when the log is longer', async () => {
    const long = Array.from({ length: 700 }, (_, i) => `2026-12-05T10:00:00Z line ${i}`).join('\n')
    const { exec } = scriptedExec(() => ({ stdout: long }))
    const { cli } = testCli(exec)
    const tail = await fetchLog(cli, gh, 'run:1/job:2', false)
    if (!tail.ok) throw new Error('unreachable')
    expect(tail.value).toMatchObject({ truncated: true, totalLines: 700 })
    expect(tail.value.lines).toHaveLength(500)
    const full = await fetchLog(cli, gh, 'run:1/job:2', true)
    if (!full.ok) throw new Error('unreachable')
    expect(full.value.lines).toHaveLength(700)
  })

  it('GitLab: reads the trace in the project the pipeline lives in (a fork), not the request project', async () => {
    const { exec, calls } = scriptedExec(() => ({ stdout: fixture('glab', 'job-trace.txt') }))
    const out = await fetchLog(testCli(exec).cli, gl, 'project:89737520/job:18670508415', false)
    expect(calls[0]!.args).toEqual(['api', 'projects/89737520/jobs/18670508415/trace'])
    if (!out.ok) throw new Error('unreachable')
    expect(out.value.lines.at(-1)).toBe('ERROR: Job failed: exit code 2')
    expect(out.value.lines[out.value.firstErrorIndex as number]).toContain('Error:')
  })

  it('a check without a log reference, or one not shaped as forge-read writes it, runs nothing', async () => {
    const { exec, calls } = scriptedExec(() => ({}))
    const { cli } = testCli(exec)
    for (const ref of [null, '', 'run:1', 'run:1/job:2/../x', 'project:1/job:2', '1/job:2']) {
      expect(await fetchLog(cli, gh, ref, false)).toMatchObject({ ok: false })
    }
    expect(await fetchLog(cli, gl, 'run:1/job:2', false)).toMatchObject({ ok: false })
    expect(calls).toHaveLength(0)
  })

  it('a host failure comes back as an error, not a throw', async () => {
    const { exec } = scriptedExec(() => ({
      exitCode: 1,
      stderr: fixture('glab', 'api-404.stderr.txt')
    }))
    expect(await fetchLog(testCli(exec).cli, gl, 'project:1/job:2', false)).toMatchObject({
      ok: false,
      error: { kind: 'rejected' }
    })
  })
})
