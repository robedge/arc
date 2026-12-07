import type { ForgeHostId } from '../../shared/forge'
import type { CheckState } from '../../shared/types/forge'

export type { CheckState, ForgeHostId }
/** The host Arc talks to; the same ids as the CLIs' hosts, never a URL. */
export type ForgeHost = ForgeHostId

/** A repository on a host: `owner/name` on GitHub, the project path (groups included) on GitLab. */
export interface RepoRef {
  host: ForgeHost
  slug: string
}

export type RequestState = 'open' | 'draft' | 'merged' | 'closed'

/** A pull or merge request as the host reports it. */
export interface ForgeRequest {
  number: number
  title: string
  url: string
  state: RequestState
  targetBranch: string
  headSha: string | null
}

export type ForgeErrorKind =
  'not-installed' | 'not-signed-in' | 'network' | 'rejected' | 'rate-limited' | 'timeout'

/**
 * A failed host call. `message` is a short sentence for the user (it may carry the host's own words, so it is
 * never logged); `exitCode` is the CLI's; `detail` is its output, kept only so the auth check can read it.
 */
export interface ForgeError {
  kind: ForgeErrorKind
  message: string
  exitCode?: number
  detail?: string
}

/** Functions of this module return a Result instead of throwing. */
export type ForgeResult<T> = { ok: true; value: T } | { ok: false; error: ForgeError }

export const forgeOk = <T>(value: T): ForgeResult<T> => ({ ok: true, value })
export const forgeErr = (error: ForgeError): ForgeResult<never> => ({ ok: false, error })

/** What the sign-in check found. `network` means it could not tell (offline). */
export type AuthStatus = 'ok' | 'signed-out' | 'missing-cli' | 'network'

/** A request that was just opened: the number and address the CLI printed. */
export interface CreatedRequest {
  number: number
  url: string
}

/** One check as the host reports it for a request's latest head commit. */
export interface ForgeCheck {
  /** The name Arc keys the check on (unique within a request). */
  name: string
  state: CheckState
  /** The host's id of the job (changes on a rerun); null for an outside status. */
  externalId: string | null
  startedAt: number | null
  completedAt: number | null
  /** False when the host gives Arc no log (an outside service, a job that has not run). */
  hasLog: boolean
  /** `run:<run>/job:<job>` (GitHub) or `project:<id>/job:<id>` (GitLab); null without a log. */
  logRef: string | null
  rerunRef: string | null
  detailsUrl: string | null
}

/** A request read by number, with what its checks are read from. */
export interface RequestRead extends ForgeRequest {
  /** GitLab: the head pipeline, in the project that owns it (a fork's, for a merge request from a fork). */
  pipeline: { id: number; projectId: number; status: string } | null
}

/** What `listChecks` found: the checks, and whether a failed GitLab pipeline had no job at all. */
export interface ChecksRead {
  checks: ForgeCheck[]
  noJobs: boolean
}

/** What a rerun starts again: one check, or every failed check of a request. */
export type RerunScope = 'check' | 'failed'

export interface RerunInput {
  host: ForgeHost
  slug: string
  scope: RerunScope
  /** The `rerunRef` of each check to start again (`run:<run>/job:<job>` on GitHub, `project:<id>/job:<id>` on GitLab). */
  refs: readonly string[]
}

/** One reviewer comment as the host reports it, host-neutral. Ids are unique within a request. */
export interface ForgeComment {
  /** `line:<id>`, `issue:<id>` and `review:<id>` on GitHub (three lists with their own id spaces), `note:<id>` on GitLab. */
  externalId: string
  author: string
  /** Written by the signed-in user. */
  isOwn: boolean
  body: string
  path: string | null
  line: number | null
  side: 'old' | 'new' | null
  /** The commented line's text when the comment was made, when the host says. */
  lineText: string | null
  createdAt: number
  updatedAt: number
}
