import type { CheckLog } from '../../shared/types/forge'

/**
 * Pure helpers for a check's log (spec 017, tech spec 2.1). A log comes from the host as the runner wrote it:
 * GitHub's starts with a byte order mark and puts an ISO timestamp in front of every line, GitLab's adds a
 * stream marker (`00O`, `01E`, a `+` when the line continues) and `section_start:` / `section_end:` lines, and
 * both carry colour codes and, on GitLab, carriage returns from progress bars (spike F1 and F3). This strips
 * all of that, finds the first error line, and cuts the log for the view or for the brain.
 */

/** The view shows this many lines until the user asks for the full log. */
export const TAIL_LINES = 500
/** The part of a log sent to the brain: about this many lines around the first error. */
export const WINDOW_LINES = 60

const TIMESTAMP = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z`
/** GitLab: timestamp, stream marker (`00O`, `01E`), then a space or `+` (a continued line) or the end. */
const GITLAB_PREFIX = new RegExp(String.raw`^${TIMESTAMP} \d{2}[OE](?:\+| |$)`)
const GITHUB_PREFIX = new RegExp(String.raw`^${TIMESTAMP}(?: |$)`)
/* eslint-disable no-control-regex */
const ANSI =
  /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g
const CONTROL = /\u001b|\r/
/* eslint-enable no-control-regex */
const SECTION = /^section_(?:start|end):\d+:/

/** What a line looks like after the runner's own prefix, the colours and the carriage returns are gone; null drops it. */
function cleanLine(raw: string): string | null {
  let line = raw
  // A line can carry a second prefix (GitLab joins output of two streams); the content's own timestamps stay.
  let stripped = false
  while (GITLAB_PREFIX.test(line)) {
    line = line.replace(GITLAB_PREFIX, '')
    stripped = true
  }
  if (!stripped) line = line.replace(GITHUB_PREFIX, '')
  // A progress bar overwrites its line with `\r`: only the last thing written stays.
  const segments = line.split('\r').map((s) => s.replace(ANSI, ''))
  const text = [...segments].reverse().find((s) => s !== '') ?? ''
  if (SECTION.test(text)) return null
  // A line that held only colour codes or a carriage return is not a blank line of the job's output.
  if (text === '' && CONTROL.test(line)) return null
  return text.replace(/\s+$/, '')
}

/** The lines of a raw log as a person would read them. */
export function cleanLog(raw: string): string[] {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  const lines: string[] = []
  for (const physical of text.split('\n')) {
    const line = cleanLine(physical)
    if (line !== null) lines.push(line)
  }
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** GitLab's closing line, the last resort when nothing earlier says what went wrong. */
const JOB_FAILED = /^ERROR: Job failed\b/
const ERROR_LINE: readonly RegExp[] = [
  /##\[error\]/,
  /^ERROR:/,
  /\berror:/,
  /\bFAILED\b/,
  /✗/,
  /\bError:/
]

/** The index of the first line that reads as an error, or null. */
export function findFirstError(lines: readonly string[]): number | null {
  let fallback: number | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string
    if (!ERROR_LINE.some((pattern) => pattern.test(line))) continue
    if (JOB_FAILED.test(line)) {
      fallback ??= i
      continue
    }
    return i
  }
  return fallback
}

/**
 * The log for the view: the last 500 lines, or all of them with `full`. `firstErrorIndex` points into the
 * returned lines (null when none of them reads as an error); `totalLines` counts the whole log.
 */
export function prepareLog(raw: string, full: boolean): CheckLog {
  const all = cleanLog(raw)
  const truncated = !full && all.length > TAIL_LINES
  const lines = truncated ? all.slice(all.length - TAIL_LINES) : all
  return { lines, firstErrorIndex: findFirstError(lines), truncated, totalLines: all.length }
}

/**
 * About `size` lines around the first error, half before and half after it, for Send to brain; the last
 * `size` lines when nothing reads as an error. Shorter only when the log is.
 */
export function errorWindow(lines: readonly string[], size: number = WINDOW_LINES): string[] {
  if (lines.length <= size) return [...lines]
  const at = findFirstError(lines)
  if (at === null) return lines.slice(lines.length - size)
  const start = Math.min(Math.max(0, at - Math.floor(size / 2)), lines.length - size)
  return lines.slice(start, start + size)
}
