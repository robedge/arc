// @spec: 017-pull-requests-and-ci
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDatabase } from '../../../src/main/db/client'
import type { OpenedDatabase } from '../../../src/main/db/client'
import { GroupsRepo } from '../../../src/main/db/repositories/groups-repo'
import { MessagesRepo } from '../../../src/main/db/repositories/messages-repo'
import { PullRequestsRepo } from '../../../src/main/db/repositories/pull-requests-repo'
import { SessionProjectsRepo } from '../../../src/main/db/repositories/session-projects-repo'
import { SessionsRepo } from '../../../src/main/db/repositories/sessions-repo'
import { projects } from '../../../src/main/db/schema'
import {
  DraftService,
  TITLE_MAX,
  relatedLine,
  templateDraft,
  templateTitle
} from '../../../src/main/forge/draft-service'
import type { MergeGit } from '../../../src/main/git/merge'
import { useTempDir } from '../helpers/temp-dir'
import { realMigrations } from '../db/helpers'

describe('templateTitle', () => {
  it('is the first request, on one line', () => {
    expect(templateTitle('  Fix order sync retries  ', 'arc/x')).toBe('Fix order sync retries')
    expect(templateTitle('\n\nFix the   retries\nThen add tests', 'arc/x')).toBe('Fix the retries')
  })

  it('is trimmed to 72 characters', () => {
    const long = `${'word '.repeat(30)}end`
    const title = templateTitle(long, 'arc/x')
    expect(TITLE_MAX).toBe(72)
    expect(title.length).toBeLessThanOrEqual(72)
    expect(title.length).toBeGreaterThan(60)
    expect(title).toBe(long.slice(0, 72).trimEnd())
    expect(templateTitle('x'.repeat(200), 'arc/x')).toHaveLength(72)
  })

  it('falls back to the branch name when the first message has no text', () => {
    expect(templateTitle('', 'arc/fix-order-sync')).toBe('fix order sync')
    expect(templateTitle(undefined, 'arc/fix-order-sync')).toBe('fix order sync')
    expect(templateTitle('  \n ', 'arc/fix-order-sync')).toBe('fix order sync')
  })
})

describe('relatedLine', () => {
  it('names each request with its repository, # on GitHub and ! on GitLab', () => {
    expect(
      relatedLine([
        { host: 'github', repoRef: 'arc-test/web', number: 418 },
        { host: 'gitlab', repoRef: 'group/sub/project', number: 7 }
      ])
    ).toBe('Related: arc-test/web#418, group/sub/project!7')
  })

  it('is absent without other requests', () => {
    expect(relatedLine([])).toBeNull()
  })
})

describe('templateDraft', () => {
  const base = { firstRequest: 'Fix order sync retries', branch: 'arc/fix-sync' }

  it('lists the commit subjects as bullets', () => {
    expect(
      templateDraft({ ...base, subjects: ['Add backoff', 'Test retries'], related: [] })
    ).toEqual({
      title: 'Fix order sync retries',
      body: '- Add backoff\n- Test retries'
    })
  })

  it('ends with the Related line, after a blank line', () => {
    const draft = templateDraft({
      ...base,
      subjects: ['Add backoff'],
      related: [{ host: 'github', repoRef: 'arc-test/web', number: 418 }]
    })
    expect(draft.body).toBe('- Add backoff\n\nRelated: arc-test/web#418')
  })

  it('has only the Related line when there are no commits, and an empty body with neither', () => {
    const related = [{ host: 'gitlab' as const, repoRef: 'g/p', number: 3 }]
    expect(templateDraft({ ...base, subjects: [], related }).body).toBe('Related: g/p!3')
    expect(templateDraft({ ...base, subjects: [], related: [] }).body).toBe('')
    expect(templateDraft({ ...base, subjects: ['  ', ''], related: [] }).body).toBe('')
  })
})

const drafting = {
  sessionsRepo: { getById: vi.fn() },
  workersRepo: { listBySession: vi.fn(() => []) },
  supervisor: { spawn: vi.fn() },
  models: { cheapestFor: vi.fn() },
  binaryFor: vi.fn(),
  isProviderReady: vi.fn(() => false),
  resolvePath: vi.fn(),
  usage: { recordDraft: vi.fn() },
  emit: { chunk: vi.fn(), done: vi.fn() },
  folder: '/unused',
  settingsPath: '/unused.json'
}

describe('DraftService.template', () => {
  const dir = useTempDir()
  let opened: OpenedDatabase
  let messages: MessagesRepo
  let prs: PullRequestsRepo
  let spRepo: SessionProjectsRepo
  const mergeGit = {
    sessionTip: vi.fn(),
    commitsOnBranch: vi.fn()
  }
  const warn = vi.fn()

  function service(): DraftService {
    return new DraftService({
      sessionProjectsRepo: spRepo,
      messagesRepo: messages,
      mergeGit: mergeGit as unknown as Pick<
        MergeGit,
        'sessionTip' | 'commitsOnBranch' | 'diffStat'
      >,
      pullRequestsRepo: prs,
      // Only `template` runs here; the drafting call has its own tests (draft-service.test.ts).
      ...drafting,
      log: { warn }
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    opened = openDatabase({ dbPath: join(dir(), 'arc.db'), migrationsFolder: realMigrations })
    new GroupsRepo(opened.db).insert({
      id: 'g1',
      name: 'g',
      nameKey: 'g',
      createdAt: 1,
      updatedAt: 1
    })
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
    spRepo.setBranch('s1', 'p1', 'arc/fix-sync', 'dev', null)
    spRepo.setBranch('s1', 'p2', 'arc/fix-sync', 'main', null)
    messages = new MessagesRepo(opened.db)
    prs = new PullRequestsRepo(opened.db)
    mergeGit.sessionTip.mockResolvedValue({ branchTip: 'tip1' })
    mergeGit.commitsOnBranch.mockResolvedValue([
      { sha: 'c2', subject: 'Test retries' },
      { sha: 'c1', subject: 'Add backoff' }
    ])
    const add = (role: 'user' | 'brain', content: string, at: number): void => {
      messages.append({
        sessionId: 's1',
        role,
        content,
        state: 'complete',
        createdAt: at,
        updatedAt: at
      })
    }
    add('brain', 'Hello', 1)
    add('user', 'Fix order sync retries', 2)
    add('user', 'Also add tests', 3)
  })
  afterEach(() => opened.sqlite.close())

  it('uses the first user message, and the commit subjects oldest first from base_sha to the tip', async () => {
    spRepo.setBaseSha(spRepo.listBySession('s1')[0]!.id, 'base1')
    expect(await service().template('s1', 'p1')).toEqual({
      title: 'Fix order sync retries',
      body: '- Add backoff\n- Test retries'
    })
    expect(mergeGit.commitsOnBranch).toHaveBeenCalledWith('/repo/api', 'base1', 'tip1')
    expect(mergeGit.sessionTip).toHaveBeenCalledWith('/repo/api', 'arc/fix-sync')
  })

  it('reads the range from the base branch when no base commit is stored yet', async () => {
    await service().template('s1', 'p1')
    expect(mergeGit.commitsOnBranch).toHaveBeenCalledWith('/repo/api', 'dev', 'tip1')
  })

  it('adds the Related line for the session open requests in other repositories only', async () => {
    const web = spRepo.listBySession('s1')[1]!
    const api = spRepo.listBySession('s1')[0]!
    const make = (sessionProjectId: number, number: number, state: 'open' | 'draft' | 'merged') =>
      prs.upsert({
        sessionProjectId,
        host: 'github',
        repoRef: sessionProjectId === web.id ? 'arc-test/web' : 'arc-test/api',
        number,
        url: `https://github.com/arc-test/x/pull/${number}`,
        title: 't',
        state,
        targetBranch: 'main',
        openedBy: 'arc'
      })
    make(web.id, 418, 'open')
    make(web.id, 400, 'merged')
    make(api.id, 99, 'open')
    expect((await service().template('s1', 'p1')).body).toBe(
      '- Add backoff\n- Test retries\n\nRelated: arc-test/web#418'
    )
  })

  it('still answers when git cannot be read, with no bullets', async () => {
    mergeGit.sessionTip.mockRejectedValue(new Error('no such branch'))
    expect(await service().template('s1', 'p1')).toEqual({
      title: 'Fix order sync retries',
      body: ''
    })
    expect(warn).toHaveBeenCalledWith(
      'forge: could not read the commits of a session branch (Error)'
    )
  })

  it('refuses an unknown repository of the session', async () => {
    await expect(service().template('s1', 'nope')).rejects.toMatchObject({
      code: 'SESSION_NOT_FOUND'
    })
  })
})
