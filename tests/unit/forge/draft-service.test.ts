// @spec: 017-pull-requests-and-ci
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SpawnRequest, SupervisedProcess } from '../../../src/main/agents/process-supervisor'
import { openDatabase } from '../../../src/main/db/client'
import type { OpenedDatabase } from '../../../src/main/db/client'
import { AgentSetupRepo } from '../../../src/main/db/repositories/agent-setup-repo'
import { GroupsRepo } from '../../../src/main/db/repositories/groups-repo'
import { MessagesRepo } from '../../../src/main/db/repositories/messages-repo'
import { PullRequestsRepo } from '../../../src/main/db/repositories/pull-requests-repo'
import { SessionProjectsRepo } from '../../../src/main/db/repositories/session-projects-repo'
import { SessionsRepo } from '../../../src/main/db/repositories/sessions-repo'
import { UsageRepo } from '../../../src/main/db/repositories/usage-repo'
import { WorkersRepo } from '../../../src/main/db/repositories/workers-repo'
import { projects, sessions, usageTurns } from '../../../src/main/db/schema'
import { DraftService, type DraftServiceDeps } from '../../../src/main/forge/draft-service'
import {
  claudeDraftArgs,
  codexDraftArgs,
  combinedDraftPrompt,
  cursorDraftArgs
} from '../../../src/main/forge/draft-stream'
import { UsageRecorder } from '../../../src/main/usage/usage-recorder'
import type { ForgeDraftChunk, ForgeDraftDone } from '../../../src/shared/types/forge'
import type { ProviderId } from '../../../src/shared/types/provider'
import { realMigrations } from '../db/helpers'
import { useTempDir } from '../helpers/temp-dir'

const FIXTURES = {
  claude: 'tests/fixtures/claude/2.1.334/pr-draft',
  codex: 'tests/fixtures/codex/0.163.0/pr-draft',
  cursor: 'tests/fixtures/cursor/2026.11.13-eacade1/pr-draft'
} as const

function recorded(provider: ProviderId): string[] {
  return readFileSync(resolve(FIXTURES[provider], 'draft-stream.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
}

interface FakeProc extends SupervisedProcess {
  written: string[]
  stdinEnded: boolean
  signals: NodeJS.Signals[]
}

interface Script {
  lines?: string[]
  /** Never exits on its own, never prints. */
  hang?: boolean
  code?: number
  spawnError?: boolean
}

/** A CLI process that plays `lines` and exits, or hangs until it is signalled. It never starts anything real. */
function fakeProcess(script: Script): FakeProc {
  let exited = false
  let resolveExit: (info: unknown) => void = () => undefined
  const exitedPromise = new Promise<unknown>((r) => {
    resolveExit = r
  })
  const finish = (): void => {
    if (exited) return
    exited = true
    resolveExit({
      code: script.code ?? 0,
      signal: null,
      expected: true,
      stderrTail: '',
      ...(script.spawnError ? { spawnError: new Error('ENOENT') } : {})
    })
  }
  const proc = {
    written: [] as string[],
    stdinEnded: false,
    signals: [] as NodeJS.Signals[],
    pid: 1,
    exited: exitedPromise,
    onLine(listener: (line: string) => void) {
      setTimeout(() => {
        for (const line of script.lines ?? []) listener(line)
        if (!script.hang) finish()
      }, 0)
    },
    onOverflow: () => undefined,
    onStderr: () => undefined,
    writeLine(line: string) {
      proc.written.push(line)
      return true
    },
    endStdin() {
      proc.stdinEnded = true
    },
    kill(signal: NodeJS.Signals) {
      proc.signals.push(signal)
      finish()
      return true
    },
    expectExit: () => undefined,
    killLadder(steps: readonly { signal: NodeJS.Signals }[]) {
      const first = steps[0]
      if (first) proc.kill(first.signal)
      return exitedPromise
    },
    stderrTail: () => '',
    hasExited: () => exited
  }
  return proc as unknown as FakeProc
}

describe('DraftService.start', () => {
  const dir = useTempDir('arc-draft-')
  let opened: OpenedDatabase
  let spRepo: SessionProjectsRepo
  let prs: PullRequestsRepo
  let usageRepo: UsageRepo
  let recorder: UsageRecorder
  let spawns: SpawnRequest[]
  let procs: FakeProc[]
  let chunks: ForgeDraftChunk[]
  let dones: ForgeDraftDone[]
  let script: Script
  const warns: string[] = []
  const mergeGit = {
    sessionTip: vi.fn(),
    commitsOnBranch: vi.fn(),
    diffStat: vi.fn()
  }

  function service(over: Partial<DraftServiceDeps> = {}): DraftService {
    return new DraftService({
      sessionProjectsRepo: spRepo,
      messagesRepo: new MessagesRepo(opened.db),
      mergeGit,
      pullRequestsRepo: prs,
      sessionsRepo: new SessionsRepo(opened.db),
      workersRepo: new WorkersRepo(opened.db),
      supervisor: {
        spawn: (request) => {
          spawns.push(request)
          const proc = fakeProcess(script)
          procs.push(proc)
          return proc
        }
      },
      models: {
        cheapestFor: (provider) => ({
          provider,
          model: provider === 'claude' ? 'haiku' : 'gpt-6-luna'
        })
      },
      binaryFor: () => Promise.resolve('/fake/cli'),
      isProviderReady: () => true,
      resolvePath: () => Promise.resolve('/usr/bin'),
      usage: recorder,
      emit: {
        chunk: (e) => chunks.push(e),
        done: (e) => dones.push(e)
      },
      folder: join(dir(), 'pr-draft'),
      settingsPath: join(dir(), 'pr-draft-settings.json'),
      // The fakes are named, as under e2e, so the real-CLI guard lets them run.
      env: {
        HARNESS_E2E: '1',
        HARNESS_CLAUDE_BIN: '/fake/claude',
        HARNESS_CODEX_BIN: '/fake/codex',
        HARNESS_CURSOR_BIN: '/fake/agent'
      },
      timeoutMs: 5000,
      stopGraceMs: 10,
      log: { warn: (m) => warns.push(m) },
      ...over
    })
  }

  async function waitDone(count = 1): Promise<void> {
    const deadline = Date.now() + 4000
    while (dones.length < count && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5))
    }
    expect(dones.length).toBeGreaterThanOrEqual(count)
  }

  const field = (name: 'title' | 'body'): string =>
    chunks
      .filter((c) => c.field === name)
      .map((c) => c.text)
      .join('')

  function setProvider(provider: ProviderId): void {
    opened.db.update(sessions).set({ brainProvider: provider }).where(eq(sessions.id, 's1')).run()
  }

  beforeEach(() => {
    vi.clearAllMocks()
    warns.length = 0
    spawns = []
    procs = []
    chunks = []
    dones = []
    script = { lines: recorded('claude') }
    opened = openDatabase({ dbPath: join(dir(), 'arc.db'), migrationsFolder: realMigrations })
    const groups = new GroupsRepo(opened.db)
    groups.insert({ id: 'g1', name: 'g', nameKey: 'g', createdAt: 1, updatedAt: 1 })
    new SessionsRepo(opened.db).create({
      id: 's1',
      groupId: 'g1',
      name: 's1',
      mode: 'plan_first',
      workerLimit: 3,
      status: 'active',
      createdAt: 1,
      lastActiveAt: 1
    })
    for (const [id, name] of [
      ['p1', 'api'],
      ['p2', 'web']
    ] as const) {
      opened.db
        .insert(projects)
        .values({ id, path: `/repo/${name}`, displayName: name, createdAt: 1 })
        .run()
    }
    spRepo = new SessionProjectsRepo(opened.db)
    spRepo.insertMany([
      {
        sessionId: 's1',
        projectId: 'p1',
        readOnly: false,
        projectPath: '/repo/api',
        projectName: 'api'
      },
      {
        sessionId: 's1',
        projectId: 'p2',
        readOnly: false,
        projectPath: '/repo/web',
        projectName: 'web'
      }
    ])
    spRepo.setBranch('s1', 'p1', 'arc/rate-limit-login', 'dev', null)
    spRepo.setBranch('s1', 'p2', 'arc/rate-limit-login', 'main', null)
    spRepo.setBaseSha(spRepo.listBySession('s1')[0]!.id, 'base1')
    prs = new PullRequestsRepo(opened.db)
    const messages = new MessagesRepo(opened.db)
    for (const [role, content, at] of [
      ['user', 'Add rate limiting to the login endpoint', 2],
      ['brain', 'On it', 3],
      ['user', 'Also return a 429 with Retry-After', 4]
    ] as const) {
      messages.append({
        sessionId: 's1',
        role,
        content,
        state: 'complete',
        createdAt: at,
        updatedAt: at
      })
    }
    const workersRepo = new WorkersRepo(opened.db)
    for (const [n, slug, ids, summary] of [
      [1, 'limiter', ['p1'], 'Added the limiter in api.'],
      [2, 'web-ui', ['p2'], 'Changed a web page.'],
      [3, 'silent', ['p1'], null]
    ] as const) {
      workersRepo.insert({
        id: `w${n}`,
        sessionId: 's1',
        number: n,
        slug,
        task: 't',
        projectIdsJson: JSON.stringify(ids),
        model: 'sonnet',
        status: 'done',
        summary,
        createdAt: n,
        updatedAt: n
      })
    }
    mergeGit.sessionTip.mockResolvedValue({ branchTip: 'tip1' })
    mergeGit.commitsOnBranch.mockResolvedValue([
      { sha: 'c2', subject: 'Test the 429' },
      { sha: 'c1', subject: 'Add the limiter' }
    ])
    mergeGit.diffStat.mockResolvedValue(
      ' src/a.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)'
    )
    usageRepo = new UsageRepo(opened.db)
    recorder = new UsageRecorder({
      repo: usageRepo,
      setupRepo: new AgentSetupRepo(opened.db),
      sessionsRepo: new SessionsRepo(opened.db),
      groupsRepo: groups,
      workersRepo,
      emit: () => undefined,
      now: () => 1_000
    })
  })
  afterEach(() => {
    recorder.dispose()
    opened.sqlite.close()
  })

  it('returns the id before any event, then streams the recorded Claude draft', async () => {
    const svc = service()
    const id = svc.start('s1', 'p1')
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(chunks).toEqual([])
    expect(dones).toEqual([])
    await waitDone()
    expect(dones).toEqual([{ draftId: id, fallback: false }])
    expect(chunks.every((c) => c.draftId === id)).toBe(true)
    const run = JSON.parse(readFileSync(resolve(FIXTURES.claude, 'run.json'), 'utf8')) as {
      title: string
    }
    expect(field('title')).toBe(run.title)
    expect(field('body')).toContain('## Changes')
    // More than one body chunk: the text streamed instead of arriving at the end.
    expect(chunks.filter((c) => c.field === 'body').length).toBeGreaterThan(3)
  })

  it('runs Claude on the lightest model with the recorded flags, in the fixed folder, notes on stdin', async () => {
    const svc = service()
    svc.start('s1', 'p1')
    await waitDone()
    const [spawn] = spawns
    expect(spawn?.command).toBe('/fake/cli')
    expect(spawn?.args).toEqual(claudeDraftArgs('haiku', join(dir(), 'pr-draft-settings.json')))
    expect(spawn?.cwd).toBe(join(dir(), 'pr-draft'))
    expect(JSON.parse(readFileSync(join(dir(), 'pr-draft-settings.json'), 'utf8'))).toEqual({
      disableAllHooks: true
    })
    const proc = procs[0]!
    expect(proc.stdinEnded).toBe(true)
    const notes = proc.written.join('\n')
    expect(notes).toContain('Repository: api (base branch: dev, head branch: arc/rate-limit-login)')
    expect(notes).toContain(
      '1. Add rate limiting to the login endpoint\n2. Also return a 429 with Retry-After'
    )
    // Only the workers that touched this repository, and only when they reported.
    expect(notes).toContain(
      'Worker report (worker "limiter", touched api):\nAdded the limiter in api.'
    )
    expect(notes).not.toContain('web-ui')
    expect(notes).not.toContain('silent')
    expect(notes).toContain('Commits (base..tip):\n- Add the limiter\n- Test the 429')
    expect(notes).toContain('Diff stat:\n src/a.ts | 2 +-')
    expect(mergeGit.diffStat).toHaveBeenCalledWith('/repo/api', 'base1', 'tip1')
    expect(notes.length).toBeLessThanOrEqual(12_000)
  })

  it('adds the Related line in code, as a last body chunk after a blank line', async () => {
    const web = spRepo.listBySession('s1')[1]!
    prs.upsert({
      sessionProjectId: web.id,
      host: 'github',
      repoRef: 'arc-test/web',
      number: 418,
      url: 'https://github.com/arc-test/web/pull/418',
      title: 't',
      state: 'open',
      targetBranch: 'main',
      openedBy: 'arc'
    })
    service().start('s1', 'p1')
    await waitDone()
    expect(chunks.at(-1)).toMatchObject({ field: 'body', text: '\n\nRelated: arc-test/web#418' })
    expect(field('body').endsWith('new 429 integration test.\n\nRelated: arc-test/web#418')).toBe(
      true
    )
    expect(JSON.stringify(spawns)).not.toContain('Related')
  })

  it('records the call as one helper row of the brain with the recorded numbers', async () => {
    service().start('s1', 'p1')
    await waitDone()
    const rows = opened.db.select().from(usageTurns).all()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      sessionId: 's1',
      agentKey: 'brain',
      agentRole: 'brain',
      provider: 'claude',
      model: 'claude-haiku-5-5',
      inputTokens: 2,
      cacheWriteTokens: 1512,
      cacheReadTokens: 0,
      outputTokens: 800,
      source: 'helper',
      callCount: 0,
      maxCallInput: 0,
      sessionName: 's1',
      groupName: 'g'
    })
    expect(rows[0]?.turnKey).toMatch(/^pr-draft:/)
  })

  it('Codex: one chunk per field from the whole answer, with the counters mapped', async () => {
    setProvider('codex')
    script = { lines: recorded('codex') }
    service().start('s1', 'p1')
    await waitDone()
    expect(dones[0]?.fallback).toBe(false)
    expect(chunks.filter((c) => c.field === 'title')).toHaveLength(1)
    expect(chunks.filter((c) => c.field === 'body')).toHaveLength(1)
    expect(field('title')).toBe('Add rate limiting to the login endpoint')
    const notes = procs[0]!.written.join('\n')
    expect(spawns[0]?.args).toEqual(codexDraftArgs('gpt-6-luna'))
    expect(procs[0]!.written).toEqual([
      combinedDraftPrompt(notes.slice(notes.indexOf('--- session notes ---\n') + 22))
    ])
    const row = opened.db.select().from(usageTurns).get()
    expect(row).toMatchObject({
      provider: 'codex',
      model: 'gpt-6-luna',
      inputTokens: 5395,
      cacheReadTokens: 11392,
      outputTokens: 91
    })
  })

  it('Cursor: the prompt as an argument, the fixed folder as workspace and cwd, the repeated line skipped', async () => {
    setProvider('cursor')
    script = { lines: recorded('cursor') }
    service().start('s1', 'p1')
    await waitDone()
    expect(dones[0]?.fallback).toBe(false)
    const folder = join(dir(), 'pr-draft')
    expect(spawns[0]?.cwd).toBe(folder)
    const args = spawns[0]!.args
    expect(args.slice(0, -1)).toEqual(cursorDraftArgs(folder, '').slice(0, -1))
    expect(args.at(-1)).toContain('Repository: api (base branch: dev')
    expect(procs[0]!.written).toEqual([])
    expect(procs[0]!.stdinEnded).toBe(true)
    expect(field('title')).toBe('Add rate limiting to login endpoint')
    expect(field('body').match(/## Changes/g)).toHaveLength(1)
    expect(opened.db.select().from(usageTurns).get()).toMatchObject({
      provider: 'cursor',
      model: 'auto',
      inputTokens: 13758,
      cacheReadTokens: 4224,
      outputTokens: 240
    })
  })

  it('falls back to the template, with the full text, when the call exceeds its time', async () => {
    script = { hang: true }
    const svc = service({ timeoutMs: 60 })
    const id = svc.start('s1', 'p1')
    await waitDone()
    expect(dones).toEqual([
      {
        draftId: id,
        fallback: true,
        title: 'Add rate limiting to the login endpoint',
        body: '- Add the limiter\n- Test the 429'
      }
    ])
    // The process was signalled, not left running.
    expect(procs[0]!.signals).toContain('SIGTERM')
    expect(procs[0]!.hasExited()).toBe(true)
  })

  it('falls back at once, without starting anything, when the CLI is not installed', async () => {
    service({ binaryFor: () => Promise.resolve(undefined) }).start('s1', 'p1')
    await waitDone()
    expect(spawns).toEqual([])
    expect(dones[0]).toMatchObject({
      fallback: true,
      title: 'Add rate limiting to the login endpoint'
    })
  })

  it('falls back when the provider is not ready or lists no lightest model', async () => {
    service({ isProviderReady: () => false }).start('s1', 'p1')
    await waitDone()
    service({ models: { cheapestFor: () => undefined } }).start('s1', 'p1')
    await waitDone(2)
    expect(spawns).toEqual([])
    expect(dones.map((d) => d.fallback)).toEqual([true, true])
  })

  it('never starts a real CLI under Vitest or e2e unless a fake is named', async () => {
    service({ env: { VITEST: 'true' } }).start('s1', 'p1')
    await waitDone()
    service({ env: { HARNESS_E2E: '1', HARNESS_CODEX_BIN: '/fake/codex' } }).start('s1', 'p1')
    await waitDone(2)
    expect(spawns).toEqual([])
    expect(dones.map((d) => d.fallback)).toEqual([true, true])
  })

  it.each([
    ['a non-zero exit with no result', { lines: [], code: 1 }],
    ['a process that cannot start', { lines: [], code: 1, spawnError: true }],
    [
      'an error result',
      { lines: recorded('claude').map((l) => l.replace('"is_error":false', '"is_error":true')) }
    ],
    [
      'an answer with no title',
      {
        lines: [
          JSON.stringify({
            type: 'stream_event',
            event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } }
          }),
          JSON.stringify({
            type: 'stream_event',
            event: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: '   \n' }
            }
          }),
          JSON.stringify({
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: '',
            usage: {}
          })
        ]
      }
    ]
  ] as Array<[string, Script]>)('falls back on %s', async (_name, failing) => {
    script = failing
    service().start('s1', 'p1')
    await waitDone()
    expect(dones[0]).toMatchObject({
      fallback: true,
      title: 'Add rate limiting to the login endpoint',
      body: '- Add the limiter\n- Test the 429'
    })
  })

  it('still records the tokens of a call whose draft was not used', async () => {
    script = {
      lines: [
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: '',
          usage: { input_tokens: 3, output_tokens: 4 }
        })
      ]
    }
    service().start('s1', 'p1')
    await waitDone()
    expect(dones[0]?.fallback).toBe(true)
    expect(opened.db.select().from(usageTurns).get()).toMatchObject({
      inputTokens: 3,
      outputTokens: 4
    })
  })

  it('cancel kills the process and sends nothing further', async () => {
    script = { hang: true }
    const svc = service()
    const id = svc.start('s1', 'p1')
    const deadline = Date.now() + 2000
    while (procs.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5))
    expect(procs).toHaveLength(1)
    svc.cancel(id)
    expect(procs[0]!.signals).toEqual(['SIGTERM'])
    await new Promise((r) => setTimeout(r, 100))
    expect(procs[0]!.hasExited()).toBe(true)
    expect(dones).toEqual([])
    expect(chunks).toEqual([])
    // A second cancel, or a cancel of an unknown draft, does nothing.
    svc.cancel(id)
    svc.cancel('nope')
    expect(dones).toEqual([])
  })

  it('cancel before the process starts means it never starts', async () => {
    const svc = service()
    const id = svc.start('s1', 'p1')
    svc.cancel(id)
    await new Promise((r) => setTimeout(r, 100))
    expect(spawns).toEqual([])
    expect(dones).toEqual([])
  })

  it('a new draft for the same repository cancels the old one', async () => {
    script = { hang: true }
    const svc = service()
    const first = svc.start('s1', 'p1')
    const deadline = Date.now() + 2000
    while (procs.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5))
    script = { lines: recorded('claude') }
    const second = svc.start('s1', 'p1')
    await waitDone()
    expect(procs[0]!.signals).toContain('SIGTERM')
    expect(dones.map((d) => d.draftId)).toEqual([second])
    expect(chunks.every((c) => c.draftId === second)).toBe(true)
    expect(first).not.toBe(second)
  })

  it('refuses a repository that is not in the session', () => {
    expect(() => service().start('s1', 'nope')).toThrowError(
      expect.objectContaining({ code: 'SESSION_NOT_FOUND' })
    )
  })

  it('logs only the kind of a failure, never what was said', async () => {
    script = { lines: [], code: 1 }
    service().start('s1', 'p1')
    await waitDone()
    expect(warns.join('\n')).not.toContain('Rate limit')
    expect(warns.join('\n')).not.toContain('Repository')
  })
})
