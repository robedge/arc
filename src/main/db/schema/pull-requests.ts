import { sql } from 'drizzle-orm'
import { check, index, integer, sqliteTable, text, unique } from 'drizzle-orm/sqlite-core'
import { messages, sessionProjects } from './sessions'

/** One pull or merge request per row; a closed request and a new one on the same branch are two rows. */
export const sessionPullRequests = sqliteTable(
  'session_pull_requests',
  {
    id: text('id').primaryKey(),
    sessionProjectId: integer('session_project_id')
      .notNull()
      .references(() => sessionProjects.id, { onDelete: 'cascade' }),
    host: text('host', { enum: ['github', 'gitlab'] }).notNull(),
    /** `owner/name` on GitHub, the project path on GitLab. */
    repoRef: text('repo_ref').notNull(),
    number: integer('number').notNull(),
    url: text('url').notNull(),
    title: text('title').notNull(),
    state: text('state', { enum: ['open', 'draft', 'merged', 'closed'] }).notNull(),
    targetBranch: text('target_branch').notNull(),
    headSha: text('head_sha'),
    openedBy: text('opened_by', { enum: ['arc', 'found'] }).notNull(),
    refreshedAt: integer('refreshed_at'),
    /** The head commit whose "all checks finished" notice was already sent. */
    finishedNotifiedSha: text('finished_notified_sha'),
    createdAt: integer('created_at').notNull()
  },
  (table) => [
    unique('session_pull_requests_project_number_unq').on(table.sessionProjectId, table.number),
    index('session_pull_requests_live_idx')
      .on(table.sessionProjectId)
      .where(sql`${table.state} IN ('open','draft')`),
    check('session_pull_requests_host_check', sql`${table.host} IN ('github','gitlab')`),
    check(
      'session_pull_requests_state_check',
      sql`${table.state} IN ('open','draft','merged','closed')`
    ),
    check('session_pull_requests_opened_by_check', sql`${table.openedBy} IN ('arc','found')`)
  ]
)

export type SessionPullRequestRow = typeof sessionPullRequests.$inferSelect
export type NewSessionPullRequestRow = typeof sessionPullRequests.$inferInsert

/** Checks for the request's latest head commit only; logs are never stored. */
export const prChecks = sqliteTable(
  'pr_checks',
  {
    id: text('id').primaryKey(),
    pullRequestId: text('pull_request_id')
      .notNull()
      .references(() => sessionPullRequests.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    externalId: text('external_id'),
    state: text('state', {
      enum: ['waiting', 'running', 'passed', 'failed', 'cancelled', 'skipped']
    }).notNull(),
    startedAt: integer('started_at'),
    completedAt: integer('completed_at'),
    hasLog: integer('has_log', { mode: 'boolean' }).notNull().default(false),
    logRef: text('log_ref'),
    rerunRef: text('rerun_ref'),
    detailsUrl: text('details_url')
  },
  (table) => [
    unique('pr_checks_pr_name_unq').on(table.pullRequestId, table.name),
    index('pr_checks_pr_state_idx').on(table.pullRequestId, table.state),
    check(
      'pr_checks_state_check',
      sql`${table.state} IN ('waiting','running','passed','failed','cancelled','skipped')`
    )
  ]
)

export type PrCheckRow = typeof prChecks.$inferSelect
export type NewPrCheckRow = typeof prChecks.$inferInsert

/** Reviewer comments synced from the host by `external_id`. */
export const prComments = sqliteTable(
  'pr_comments',
  {
    id: text('id').primaryKey(),
    pullRequestId: text('pull_request_id')
      .notNull()
      .references(() => sessionPullRequests.id, { onDelete: 'cascade' }),
    externalId: text('external_id').notNull(),
    author: text('author').notNull(),
    isOwn: integer('is_own', { mode: 'boolean' }).notNull().default(false),
    body: text('body').notNull(),
    bodyHash: text('body_hash').notNull(),
    /** Null for a comment that is not on a line. */
    path: text('path'),
    line: integer('line'),
    side: text('side', { enum: ['old', 'new'] }),
    /** The text of the commented line when the comment was made (at most 500 characters); null when the host does not say. */
    lineText: text('line_text'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    status: text('status', { enum: ['new', 'seen', 'sent'] })
      .notNull()
      .default('new'),
    messageId: integer('message_id').references(() => messages.id, { onDelete: 'set null' }),
    /** The body hash at the moment the comment was sent; a later difference means "edited since sent". */
    sentBodyHash: text('sent_body_hash')
  },
  (table) => [
    unique('pr_comments_pr_external_unq').on(table.pullRequestId, table.externalId),
    index('pr_comments_line_idx')
      .on(table.pullRequestId, table.path)
      .where(sql`${table.path} IS NOT NULL`),
    index('pr_comments_new_idx')
      .on(table.pullRequestId)
      .where(sql`${table.status} = 'new'`),
    check('pr_comments_side_check', sql`${table.side} IS NULL OR ${table.side} IN ('old','new')`),
    check('pr_comments_status_check', sql`${table.status} IN ('new','seen','sent')`)
  ]
)

export type PrCommentRow = typeof prComments.$inferSelect
export type NewPrCommentRow = typeof prComments.$inferInsert
