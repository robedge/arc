/**
 * The notes the brain's drafting call reads (spec 017, tech spec 2.1): what the user asked for, what the workers
 * that touched this repository reported, and the commits with their `--stat`. Capped at about 12,000 characters so
 * a long session costs a fixed, small amount. The commits and the stat are what the pull request is, so they are
 * kept (in a bounded form) and the conversation is what gets trimmed: the oldest requests first, then the oldest
 * worker reports.
 */

export const DRAFT_INPUT_MAX = 12_000
const REQUEST_MAX = 3000
const REPORT_MAX = 2000
const SUBJECTS_MAX = 30
const SUBJECT_LINE_MAX = 150
const STAT_LINES_MAX = 30
const STAT_LINE_MAX = 120
const NAME_MAX = 200

export interface DraftNotesInput {
  repoName: string
  baseBranch: string
  headBranch: string
  /** The user's messages, oldest first. */
  requests: readonly string[]
  /** The reports of workers that touched this repository, oldest first. */
  reports: readonly { worker: string; text: string }[]
  /** Commit subjects, oldest first. */
  subjects: readonly string[]
  /** `git diff --stat` output. */
  stat: string
}

export interface DraftNotes {
  text: string
  /** True when older requests or reports were left out to fit. */
  truncated: boolean
}

/** One line of git's stat keeps its leading space (it aligns the names). */
function clipLine(text: string, max: number): string {
  const t = text.trimEnd()
  return t.length <= max ? t : `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

function clip(text: string, max: number): string {
  const t = text.trim()
  return t.length <= max ? t : `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

/** The stat without more than `STAT_LINES_MAX` lines, keeping git's closing summary line. */
function boundedStat(stat: string): string {
  const lines = stat.split('\n').filter((l) => l.trim() !== '')
  if (lines.length <= STAT_LINES_MAX) return lines.map((l) => clipLine(l, STAT_LINE_MAX)).join('\n')
  const kept = lines.slice(0, STAT_LINES_MAX - 2)
  const summary = lines[lines.length - 1] as string
  const left = lines.length - kept.length - 1
  return [...kept, `... ${left} more files`, summary]
    .map((l) => clipLine(l, STAT_LINE_MAX))
    .join('\n')
}

export function buildDraftNotes(input: DraftNotesInput): DraftNotes {
  const header = `Repository: ${clip(input.repoName, NAME_MAX)} (base branch: ${clip(input.baseBranch, NAME_MAX)}, head branch: ${clip(input.headBranch, NAME_MAX)})`
  const subjects = input.subjects
    .map((s) => s.trim())
    .filter((s) => s !== '')
    .slice(-SUBJECTS_MAX)
  const commits =
    subjects.length === 0
      ? ''
      : `Commits (base..tip):\n${subjects.map((s) => `- ${clip(s, SUBJECT_LINE_MAX)}`).join('\n')}`
  const stat = input.stat.trim() === '' ? '' : `Diff stat:\n${boundedStat(input.stat)}`
  const tail = [commits, stat].filter((p) => p !== '')

  let requests = input.requests.map((r) => clip(r, REQUEST_MAX)).filter((r) => r !== '')
  let reports = input.reports
    .map((r) => ({ worker: clip(r.worker, 60), text: clip(r.text, REPORT_MAX) }))
    .filter((r) => r.text !== '')
  let truncated = false

  const render = (): string => {
    const parts = [header]
    if (truncated)
      parts.push('(Older notes were left out to fit; what follows is the most recent part.)')
    if (requests.length > 0) {
      parts.push(
        `User requests in this session:\n${requests.map((r, i) => `${i + 1}. ${r}`).join('\n')}`
      )
    }
    for (const r of reports) {
      parts.push(
        `Worker report (worker "${r.worker}", touched ${clip(input.repoName, NAME_MAX)}):\n${r.text}`
      )
    }
    parts.push(...tail)
    return parts.join('\n\n')
  }

  let text = render()
  while (text.length > DRAFT_INPUT_MAX) {
    truncated = true
    if (requests.length > 1) requests = requests.slice(1)
    else if (reports.length > 0) reports = reports.slice(1)
    else if (requests.length === 1) {
      // One request left and still too long: cut it to what fits, the commits are never touched.
      const only = requests[0] as string
      const excess = render().length - DRAFT_INPUT_MAX
      requests = [clip(only, Math.max(1, only.length - excess))]
      text = render()
      break
    } else break
    text = render()
  }
  return { text, truncated }
}
