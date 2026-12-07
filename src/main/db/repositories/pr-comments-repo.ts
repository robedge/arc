import { createHash } from 'node:crypto'
import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import type { DbHandle } from '../client'
import { ulid } from '../ids'
import { prComments } from '../schema'
import type { PrCommentRow } from '../schema'

export type { PrCommentRow }

/** A comment as read from the host. */
export interface HostComment {
  externalId: string
  author: string
  /** Written by the signed-in user: stored as already seen. */
  isOwn: boolean
  body: string
  path?: string | null
  line?: number | null
  side?: 'old' | 'new' | null
  /** The text of the commented line when the comment was made, when the host says (GitHub's diff hunk does). */
  lineText?: string | null
  createdAt: number
  updatedAt: number
}

export interface PrCommentWithEdit extends PrCommentRow {
  /** Sent, and the body on the host has changed since. */
  editedSinceSent: boolean
}

export interface SyncResult {
  inserted: number
  updated: number
  removed: number
  /** The rows this sync inserted for other people's comments: the comments that are new to Arc (the notices). */
  newForeign: PrCommentRow[]
}

export function hashBody(body: string): string {
  return createHash('sha256').update(body).digest('hex')
}

function withEdit(row: PrCommentRow): PrCommentWithEdit {
  return {
    ...row,
    editedSinceSent: row.status === 'sent' && row.bodyHash !== row.sentBodyHash
  }
}

const order = [asc(prComments.createdAt), asc(prComments.id)] as const

/** Reviewer comments of a request, synced by host id. Cascades with the request. */
export class PrCommentsRepo {
  constructor(private readonly db: DbHandle) {}

  /**
   * One transaction: new host ids are inserted (own comments as `seen`, others as `new`), known
   * ids are updated in place (status, message and sent hash are kept), ids the host no longer
   * lists are deleted.
   */
  syncForPr(pullRequestId: string, hostComments: readonly HostComment[]): SyncResult {
    return this.db.transaction((tx) => {
      const existing = new Map(
        tx
          .select()
          .from(prComments)
          .where(eq(prComments.pullRequestId, pullRequestId))
          .all()
          .map((r) => [r.externalId, r])
      )
      const result: SyncResult = { inserted: 0, updated: 0, removed: 0, newForeign: [] }
      const seenIds = new Set<string>()
      for (const h of hostComments) {
        if (seenIds.has(h.externalId)) continue
        seenIds.add(h.externalId)
        const fields = {
          author: h.author,
          isOwn: h.isOwn,
          body: h.body,
          bodyHash: hashBody(h.body),
          path: h.path ?? null,
          line: h.line ?? null,
          side: h.side ?? null,
          createdAt: h.createdAt,
          updatedAt: h.updatedAt
        }
        const row = existing.get(h.externalId)
        if (row === undefined) {
          const inserted = tx
            .insert(prComments)
            .values({
              ...fields,
              lineText: h.lineText ?? null,
              id: ulid(),
              pullRequestId,
              externalId: h.externalId,
              status: h.isOwn ? 'seen' : 'new'
            })
            .returning()
            .get()
          result.inserted++
          if (!h.isOwn) result.newForeign.push(inserted)
        } else {
          // The line's text is a fact of the moment of the comment: kept once known, filled in when it was not.
          const lineText = row.lineText ?? h.lineText ?? null
          const changed =
            lineText !== row.lineText ||
            (Object.keys(fields) as (keyof typeof fields)[]).some((k) => row[k] !== fields[k])
          if (changed) {
            tx.update(prComments)
              .set({ ...fields, lineText })
              .where(eq(prComments.id, row.id))
              .run()
            result.updated++
          }
        }
      }
      for (const [externalId, row] of existing) {
        if (seenIds.has(externalId)) continue
        tx.delete(prComments).where(eq(prComments.id, row.id)).run()
        result.removed++
      }
      return result
    })
  }

  get(id: string): PrCommentWithEdit | undefined {
    const row = this.db.select().from(prComments).where(eq(prComments.id, id)).get()
    return row === undefined ? undefined : withEdit(row)
  }

  listForPr(pullRequestId: string): PrCommentWithEdit[] {
    return this.db
      .select()
      .from(prComments)
      .where(eq(prComments.pullRequestId, pullRequestId))
      .orderBy(...order)
      .all()
      .map(withEdit)
  }

  /** Line comments on one file. */
  listForPath(pullRequestId: string, path: string): PrCommentWithEdit[] {
    return this.db
      .select()
      .from(prComments)
      .where(and(eq(prComments.pullRequestId, pullRequestId), eq(prComments.path, path)))
      .orderBy(...order)
      .all()
      .map(withEdit)
  }

  /** Records the text of the commented line, once, for a comment the host gave no text for. */
  setLineText(id: string, lineText: string): void {
    this.db
      .update(prComments)
      .set({ lineText })
      .where(and(eq(prComments.id, id), isNull(prComments.lineText)))
      .run()
  }

  /** Marks comments sent with the message that carried them, remembering the body as sent. */
  markSent(ids: readonly string[], messageId: number): number {
    if (ids.length === 0) return 0
    return this.db
      .update(prComments)
      .set({ status: 'sent', messageId, sentBodyHash: sql`${prComments.bodyHash}` })
      .where(inArray(prComments.id, [...new Set(ids)]))
      .run().changes
  }

  /** `new` to `seen`; sent comments stay sent. */
  markSeen(ids: readonly string[]): number {
    if (ids.length === 0) return 0
    return this.db
      .update(prComments)
      .set({ status: 'seen' })
      .where(and(inArray(prComments.id, [...new Set(ids)]), eq(prComments.status, 'new')))
      .run().changes
  }

  /** Other people's comments not yet sent to the brain. */
  unsentForPr(pullRequestId: string): PrCommentWithEdit[] {
    return this.db
      .select()
      .from(prComments)
      .where(
        and(
          eq(prComments.pullRequestId, pullRequestId),
          ne(prComments.status, 'sent'),
          eq(prComments.isOwn, false)
        )
      )
      .orderBy(...order)
      .all()
      .map(withEdit)
  }

  countNew(pullRequestId: string): number {
    const row = this.db
      .select({ n: sql<number>`count(*)` })
      .from(prComments)
      .where(and(eq(prComments.pullRequestId, pullRequestId), eq(prComments.status, 'new')))
      .get()
    return row?.n ?? 0
  }
}
