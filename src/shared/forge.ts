/**
 * The two hosts Arc can open pull and merge requests on (spec 017), and every piece of text that names them,
 * kept in one place so the main process and the renderer say the same thing.
 */
export const FORGE_HOSTS = ['github', 'gitlab'] as const
export type ForgeHostId = (typeof FORGE_HOSTS)[number]

export interface ForgeLabels {
  /** "GitHub" */
  name: string
  /** The CLI Arc drives. */
  cli: string
  /** "pull request" / "merge request" */
  request: string
  /** The prefix of a request number: "PR #412" / "MR !412". */
  tag: string
  signInCommand: string
  installCommand: string
}

export const FORGE_LABELS: Readonly<Record<ForgeHostId, ForgeLabels>> = {
  github: {
    name: 'GitHub',
    cli: 'gh',
    request: 'pull request',
    tag: 'PR #',
    signInCommand: 'gh auth login',
    installCommand: 'brew install gh'
  },
  gitlab: {
    name: 'GitLab',
    cli: 'glab',
    request: 'merge request',
    tag: 'MR !',
    signInCommand: 'glab auth login',
    installCommand: 'brew install glab'
  }
}

/** "Sign in to GitHub to open pull requests". */
export function signedOutMessage(host: ForgeHostId): string {
  const labels = FORGE_LABELS[host]
  return `Sign in to ${labels.name} to open ${labels.request}s`
}

/** "Install the GitHub CLI (gh) to open pull requests". */
export function missingCliMessage(host: ForgeHostId): string {
  const labels = FORGE_LABELS[host]
  return `Install the ${labels.name} CLI (${labels.cli}) to open ${labels.request}s`
}

/** "Found PR #412 in api" / "Found MR !412 in api". */
export function foundRequestText(host: ForgeHostId, number: number, repoName: string): string {
  return `Found ${FORGE_LABELS[host].tag}${number} in ${repoName}`
}

/** "You opened PR #412 in api" / "You opened MR !412 in api". */
export function openedRequestText(host: ForgeHostId, number: number, repoName: string): string {
  return `You opened ${FORGE_LABELS[host].tag}${number} in ${repoName}`
}

/** "PR #412 in api was merged" / "MR !412 in api was merged". */
export function mergedRequestText(host: ForgeHostId, number: number, repoName: string): string {
  return `${FORGE_LABELS[host].tag}${number} in ${repoName} was merged`
}

/** "PR #412 in api was closed" / "MR !412 in api was closed". */
export function closedRequestText(host: ForgeHostId, number: number, repoName: string): string {
  return `${FORGE_LABELS[host].tag}${number} in ${repoName} was closed`
}

/**
 * "You reran build in api PR #412" / "You reran 2 failed checks in api PR #412": the event log line of a rerun.
 * `names` are the checks that were started again.
 */
export function rerunRequestText(
  host: ForgeHostId,
  number: number,
  repoName: string,
  names: readonly string[]
): string {
  const what = names.length === 1 ? (names[0] as string) : `${names.length} failed checks`
  return `You reran ${what} in ${repoName} ${FORGE_LABELS[host].tag}${number}`
}

/** The last part of a repository path: `api` for `arc-test/api`, the project for a GitLab group path. */
export function repoShortName(slug: string): string {
  const parts = slug.split('/')
  return parts[parts.length - 1] ?? slug
}

/** "api PR #412": the title of a request notification. */
export function requestTag(host: ForgeHostId, slug: string, number: number): string {
  return `${repoShortName(slug)} ${FORGE_LABELS[host].tag}${number}`
}

/** "2 checks failed", "1 check failed", "all checks passed": what a finished request says. */
export function checksFinishedText(failed: number): string {
  if (failed === 0) return 'all checks passed'
  return failed === 1 ? '1 check failed' : `${failed} checks failed`
}

/** "You sent build in api PR #412 to the brain". */
export function sentCheckText(
  host: ForgeHostId,
  number: number,
  repoName: string,
  checkName: string
): string {
  return `You sent ${checkName} in ${repoName} ${FORGE_LABELS[host].tag}${number} to the brain`
}

/** "new comment from Sam": what a request notification says about one comment. */
export function newCommentText(author: string): string {
  return `new comment from ${author}`
}

/** "5 new comments": what a request notification says when several arrived in one read. */
export function newCommentsText(count: number): string {
  return `${count} new comments`
}

/** "3 comments · 2 new", "1 comment", "no comments": the request's line in the PRs panel. */
export function commentCountText(total: number, fresh: number): string {
  if (total === 0) return 'no comments'
  const noun = total === 1 ? 'comment' : 'comments'
  return fresh > 0 ? `${total} ${noun} · ${fresh} new` : `${total} ${noun}`
}

/** "You sent 3 comments on api PR #412 to the brain". */
export function sentCommentsText(
  host: ForgeHostId,
  number: number,
  repoName: string,
  count: number
): string {
  const noun = count === 1 ? 'comment' : 'comments'
  return `You sent ${count} ${noun} on ${repoName} ${FORGE_LABELS[host].tag}${number} to the brain`
}
