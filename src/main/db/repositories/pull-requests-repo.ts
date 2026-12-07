import { and, asc, desc, eq, inArray } from 'drizzle-orm'
import type { DbHandle } from '../client'
import { ulid } from '../ids'
import { sessionProjects, sessionPullRequests, sessions } from '../schema'
import type { NewSessionPullRequestRow, SessionPullRequestRow } from '../schema'

export type { SessionPullRequestRow }

/** Everything a host read gives; `id` and `createdAt` are filled in on the first insert. */
export type UpsertPullRequest = Omit<NewSessionPullRequestRow, 'id' | 'createdAt'> & {
  id?: string
  createdAt?: number
}

const live = inArray(sessionPullRequests.state, ['open', 'draft'])

/** Pull and merge requests of a session's repositories. Cascades with the session project. */
export class PullRequestsRepo {
  constructor(private readonly db: DbHandle) {}

  /**
   * Insert, or update the row with the same (session project, number). `id`, `createdAt`,
   * `openedBy` and `finishedNotifiedSha` keep their stored values on update.
   */
  upsert(row: UpsertPullRequest, now: number = Date.now()): SessionPullRequestRow {
    return this.db
      .insert(sessionPullRequests)
      .values({ ...row, id: row.id ?? ulid(now), createdAt: row.createdAt ?? now })
      .onConflictDoUpdate({
        target: [sessionPullRequests.sessionProjectId, sessionPullRequests.number],
        set: {
          host: row.host,
          repoRef: row.repoRef,
          url: row.url,
          title: row.title,
          state: row.state,
          targetBranch: row.targetBranch,
          headSha: row.headSha ?? null,
          refreshedAt: row.refreshedAt ?? null
        }
      })
      .returning()
      .get()
  }

  get(id: string): SessionPullRequestRow | undefined {
    return this.db.select().from(sessionPullRequests).where(eq(sessionPullRequests.id, id)).get()
  }

  listForSession(sessionId: string): SessionPullRequestRow[] {
    return this.db
      .select(columns())
      .from(sessionPullRequests)
      .innerJoin(sessionProjects, eq(sessionProjects.id, sessionPullRequests.sessionProjectId))
      .where(eq(sessionProjects.sessionId, sessionId))
      .orderBy(asc(sessionPullRequests.createdAt), asc(sessionPullRequests.id))
      .all()
  }

  /** Open and draft requests of every session. */
  listOpen(): SessionPullRequestRow[] {
    return this.db
      .select()
      .from(sessionPullRequests)
      .where(live)
      .orderBy(asc(sessionPullRequests.createdAt), asc(sessionPullRequests.id))
      .all()
  }

  /** Open and draft requests of every session with the group each belongs to. */
  listOpenWithGroup(): { id: string; groupId: string }[] {
    return this.db
      .select({ id: sessionPullRequests.id, groupId: sessions.groupId })
      .from(sessionPullRequests)
      .innerJoin(sessionProjects, eq(sessionProjects.id, sessionPullRequests.sessionProjectId))
      .innerJoin(sessions, eq(sessions.id, sessionProjects.sessionId))
      .where(live)
      .all()
  }

  /** The sessions that have an open or draft request, in a stable order. */
  listOpenSessionIds(): string[] {
    return this.db
      .selectDistinct({ sessionId: sessionProjects.sessionId })
      .from(sessionPullRequests)
      .innerJoin(sessionProjects, eq(sessionProjects.id, sessionPullRequests.sessionProjectId))
      .where(live)
      .orderBy(asc(sessionProjects.sessionId))
      .all()
      .map((r) => r.sessionId)
  }

  /** The newest open or draft request of a session project, else the newest request of any state. */
  currentForProject(sessionProjectId: number): SessionPullRequestRow | undefined {
    const forProject = eq(sessionPullRequests.sessionProjectId, sessionProjectId)
    const newest = [desc(sessionPullRequests.createdAt), desc(sessionPullRequests.number)] as const
    return (
      this.db
        .select()
        .from(sessionPullRequests)
        .where(and(forProject, live))
        .orderBy(...newest)
        .get() ??
      this.db
        .select()
        .from(sessionPullRequests)
        .where(forProject)
        .orderBy(...newest)
        .get()
    )
  }

  setState(id: string, state: SessionPullRequestRow['state'], at: number = Date.now()): boolean {
    return (
      this.db
        .update(sessionPullRequests)
        .set({ state, refreshedAt: at })
        .where(eq(sessionPullRequests.id, id))
        .run().changes === 1
    )
  }

  setHeadSha(id: string, headSha: string): boolean {
    return (
      this.db
        .update(sessionPullRequests)
        .set({ headSha })
        .where(eq(sessionPullRequests.id, id))
        .run().changes === 1
    )
  }

  /** Records that the "all checks finished" notice went out for this head commit. */
  markFinishedNotified(id: string, sha: string): boolean {
    return (
      this.db
        .update(sessionPullRequests)
        .set({ finishedNotifiedSha: sha })
        .where(eq(sessionPullRequests.id, id))
        .run().changes === 1
    )
  }
}

function columns() {
  return {
    id: sessionPullRequests.id,
    sessionProjectId: sessionPullRequests.sessionProjectId,
    host: sessionPullRequests.host,
    repoRef: sessionPullRequests.repoRef,
    number: sessionPullRequests.number,
    url: sessionPullRequests.url,
    title: sessionPullRequests.title,
    state: sessionPullRequests.state,
    targetBranch: sessionPullRequests.targetBranch,
    headSha: sessionPullRequests.headSha,
    openedBy: sessionPullRequests.openedBy,
    refreshedAt: sessionPullRequests.refreshedAt,
    finishedNotifiedSha: sessionPullRequests.finishedNotifiedSha,
    createdAt: sessionPullRequests.createdAt
  }
}
