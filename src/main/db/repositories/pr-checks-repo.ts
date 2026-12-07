import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import type { DbHandle } from '../client'
import { ulid } from '../ids'
import { prChecks, sessionPullRequests } from '../schema'
import type { PrCheckRow } from '../schema'

export type { PrCheckRow }

/** A check as read from the host; the id is assigned here. */
export type PrCheckInput = Omit<PrCheckRow, 'id' | 'pullRequestId'>

/** Checks of a request's latest head commit. Cascades with the request. */
export class PrChecksRepo {
  constructor(private readonly db: DbHandle) {}

  /** One transaction: sets the head commit and replaces every check of the request. */
  replaceForHead(pullRequestId: string, headSha: string, checks: readonly PrCheckInput[]): void {
    this.db.transaction((tx) => {
      tx.update(sessionPullRequests)
        .set({ headSha })
        .where(eq(sessionPullRequests.id, pullRequestId))
        .run()
      tx.delete(prChecks).where(eq(prChecks.pullRequestId, pullRequestId)).run()
      for (const c of checks) {
        tx.insert(prChecks)
          .values({ ...c, id: ulid(), pullRequestId })
          .run()
      }
    })
  }

  /** Insert, or overwrite the check with the same name (a rerun gives a new `externalId`). */
  upsertMany(pullRequestId: string, checks: readonly PrCheckInput[]): void {
    this.db.transaction((tx) => {
      for (const c of checks) {
        tx.insert(prChecks)
          .values({ ...c, id: ulid(), pullRequestId })
          .onConflictDoUpdate({
            target: [prChecks.pullRequestId, prChecks.name],
            set: {
              externalId: c.externalId,
              state: c.state,
              startedAt: c.startedAt,
              completedAt: c.completedAt,
              hasLog: c.hasLog,
              logRef: c.logRef,
              rerunRef: c.rerunRef,
              detailsUrl: c.detailsUrl
            }
          })
          .run()
      }
    })
  }

  /** Removes the checks with these names (a check the host no longer lists). */
  deleteByNames(pullRequestId: string, names: readonly string[]): void {
    if (names.length === 0) return
    this.db
      .delete(prChecks)
      .where(and(eq(prChecks.pullRequestId, pullRequestId), inArray(prChecks.name, [...names])))
      .run()
  }

  get(id: string): PrCheckRow | undefined {
    return this.db.select().from(prChecks).where(eq(prChecks.id, id)).get()
  }

  listForPr(pullRequestId: string): PrCheckRow[] {
    return this.db
      .select()
      .from(prChecks)
      .where(eq(prChecks.pullRequestId, pullRequestId))
      .orderBy(asc(sql`lower(${prChecks.name})`), asc(prChecks.id))
      .all()
  }

  failedForPr(pullRequestId: string): PrCheckRow[] {
    return this.db
      .select()
      .from(prChecks)
      .where(and(eq(prChecks.pullRequestId, pullRequestId), eq(prChecks.state, 'failed')))
      .orderBy(asc(sql`lower(${prChecks.name})`), asc(prChecks.id))
      .all()
  }
}
