import { join } from 'node:path'
import { afterEach, beforeEach } from 'vitest'
import { openDatabase } from '../../../src/main/db/client'
import type { OpenedDatabase } from '../../../src/main/db/client'
import { GroupsRepo } from '../../../src/main/db/repositories/groups-repo'
import { PrChecksRepo } from '../../../src/main/db/repositories/pr-checks-repo'
import type { PrCheckInput } from '../../../src/main/db/repositories/pr-checks-repo'
import { PrCommentsRepo } from '../../../src/main/db/repositories/pr-comments-repo'
import { PullRequestsRepo } from '../../../src/main/db/repositories/pull-requests-repo'
import type {
  SessionPullRequestRow,
  UpsertPullRequest
} from '../../../src/main/db/repositories/pull-requests-repo'
import { SessionProjectsRepo } from '../../../src/main/db/repositories/session-projects-repo'
import { SessionsRepo } from '../../../src/main/db/repositories/sessions-repo'
import { projects } from '../../../src/main/db/schema'
import { useTempDir } from '../helpers/temp-dir'
import { realMigrations } from '../db/helpers'

export interface RequestDb {
  prs: PullRequestsRepo
  checks: PrChecksRepo
  comments: PrCommentsRepo
  sessionProjects: SessionProjectsRepo
  /** The session project of each session, `s1` and `s2`. */
  sp: Record<string, number>
  /** Adds an open request; `repoRef` defaults to `o/api`. */
  addRequest(
    sessionId: string,
    number: number,
    over?: Partial<UpsertPullRequest>
  ): SessionPullRequestRow
  db: () => OpenedDatabase
}

export const check = (name: string, over: Partial<PrCheckInput> = {}): PrCheckInput => ({
  name,
  externalId: null,
  state: 'passed',
  startedAt: null,
  completedAt: null,
  hasLog: false,
  logRef: null,
  rerunRef: null,
  detailsUrl: null,
  ...over
})

/** A real database with the migrations and two sessions, `s1` and `s2`, of project `api`; closed after each test. */
export function useRequestDb(): () => RequestDb {
  const dir = useTempDir()
  let current: RequestDb | undefined
  let opened: OpenedDatabase | undefined
  beforeEach(() => {
    opened = openDatabase({ dbPath: join(dir(), 'arc.db'), migrationsFolder: realMigrations })
    new GroupsRepo(opened.db).insert({
      id: 'g1',
      name: 'g',
      nameKey: 'g',
      createdAt: 1,
      updatedAt: 1
    })
    const sessions = new SessionsRepo(opened.db)
    for (const id of ['s1', 's2']) {
      sessions.create({
        id,
        groupId: 'g1',
        name: id,
        mode: 'plan_first',
        workerLimit: 3,
        status: 'active',
        createdAt: 1,
        lastActiveAt: 1
      })
    }
    opened.db
      .insert(projects)
      .values({ id: 'p1', path: '/repo/api', displayName: 'api', createdAt: 1 })
      .run()
    const sessionProjects = new SessionProjectsRepo(opened.db)
    const snap = (sessionId: string) => ({
      sessionId,
      projectId: 'p1',
      readOnly: false,
      projectPath: '/repo/api',
      projectName: 'api'
    })
    const sp = {
      s1: sessionProjects.insertMany([snap('s1')])[0]!.id,
      s2: sessionProjects.insertMany([snap('s2')])[0]!.id
    }
    const prs = new PullRequestsRepo(opened.db)
    current = {
      prs,
      checks: new PrChecksRepo(opened.db),
      comments: new PrCommentsRepo(opened.db),
      sessionProjects,
      sp,
      addRequest: (sessionId, number, over = {}) =>
        prs.upsert({
          sessionProjectId: sp[sessionId as 's1' | 's2'],
          host: 'github',
          repoRef: 'o/api',
          number,
          url: `https://github.com/o/api/pull/${number}`,
          title: `Request ${number}`,
          state: 'open',
          targetBranch: 'main',
          headSha: 'sha1',
          openedBy: 'arc',
          ...over
        }),
      db: () => opened!
    }
  })
  afterEach(() => opened?.sqlite.close())
  return () => current!
}
