import type { ForgeHostId } from '../forge'

export type { ForgeHostId }

/** Whether a host can be used: signed in, not signed in, no CLI on the PATH, or not a supported host at all. */
export type ForgeAuth = 'ok' | 'signed-out' | 'missing-cli' | 'unsupported'

/** One repository of a session (`forge:status`). `host` and `slug` are null when its remote is not on a supported host. */
export interface ForgeProjectStatus {
  projectId: string
  host: ForgeHostId | null
  /** `owner/name` on GitHub, the project path on GitLab. */
  slug: string | null
  auth: ForgeAuth
  /** What the user runs in Terminal, such as `gh auth login`; null when `host` is null. */
  signInCommand: string | null
}

/** The answer of `forge:recheck-auth`: a host, not a repository. */
export interface ForgeHostStatus {
  host: ForgeHostId
  auth: Exclude<ForgeAuth, 'unsupported'>
  signInCommand: string
}

/** `forge:create-preview`: the exact command the Open button will run (the description of a GitLab request is shown apart). */
export interface ForgeCreatePreview {
  command: string
}

/** `forge:draft-template`: the title and description the dialog starts with. */
export interface ForgeDraftText {
  title: string
  body: string
}

/** `forge:draft-chunk`: text the brain wrote for one field of the Open dialog; append it to what the field holds. */
export interface ForgeDraftChunk {
  draftId: string
  field: 'title' | 'body'
  text: string
}

/**
 * `forge:draft-done`: the draft ended. When `fallback` is true the brain's draft was not used (it failed, timed
 * out, or its CLI is unavailable) and `title` and `body` hold the template, so the dialog fills the fields the
 * user has not typed in. After a draft that worked they are absent: every chunk has been delivered.
 */
export interface ForgeDraftDone {
  draftId: string
  fallback: boolean
  title?: string
  body?: string
}

/** The state of one check of a request, from either host. */
export type CheckState = 'waiting' | 'running' | 'passed' | 'failed' | 'cancelled' | 'skipped'

/** One check of a request's latest head commit. Logs are never part of it. */
export interface RequestCheckView {
  id: string
  name: string
  state: CheckState
  /** Milliseconds since the epoch; null when the check has not started (or not finished). */
  startedAt: number | null
  completedAt: number | null
  /** False for a check from an outside service: the panel says "Log not available in Arc". */
  hasLog: boolean
  /** The check's page on the host, for "Open on GitHub". */
  detailsUrl: string | null
}

/** A reviewer's comment on a request, as the panel lists it. Host text: show it as plain text. */
export interface RequestCommentView {
  id: string
  author: string
  /** Written by the signed-in user on the host: listed, never new, never notified. */
  isOwn: boolean
  body: string
  /** The file of a comment on a line (or on a file); null for a comment on the request itself. */
  path: string | null
  /** The line of a comment on a line; null for the others. */
  line: number | null
  side: 'old' | 'new' | null
  /** Milliseconds since the epoch, as the host dates it. */
  createdAt: number
  updatedAt: number
  /** `new` until it is sent to the brain; own comments start as `seen`. */
  status: 'new' | 'seen' | 'sent'
  /** Sent, and the reviewer changed the text on the host afterwards. */
  editedSinceSent: boolean
}

/** A pull or merge request of a session with its checks (`forge:list`, push `session:requests`). */
export interface RequestView {
  id: string
  host: ForgeHostId
  /** `owner/name` on GitHub, the project path on GitLab. */
  repo: string
  number: number
  title: string
  url: string
  state: 'open' | 'draft' | 'merged' | 'closed'
  targetBranch: string
  checks: RequestCheckView[]
  /** GitLab: the pipeline failed without any job (a CI configuration error), so there are no checks to show. */
  noJobs: boolean
  /** The request's comments, oldest first (own comments included). Absent only in fixtures; the main process always sets it. */
  comments?: RequestCommentView[]
  /** Comments with status `new` (never an own comment). Absent only in fixtures. */
  newComments?: number
  /** When Arc last read the request from the host. */
  refreshedAt: number | null
}

/** `session:requests`: a session's requests changed; the full list, oldest first. */
export interface SessionRequests {
  sessionId: string
  requests: RequestView[]
}

/** `forge:log`: a check's log, cleaned of runner prefixes and colours. */
export interface CheckLog {
  lines: string[]
  /** Index into `lines` of the first line that reads as an error; null when none does. */
  firstErrorIndex: number | null
  /** True when only the last 500 lines of a longer log are in `lines`. */
  truncated: boolean
  /** The length of the whole log. */
  totalLines: number
}
