import type { CheckState, RequestView, RequestCheckView } from '@shared/types/forge'
import type { SessionPrs } from '@shared/types/session'
import type { IconName } from '../ui/icons'

/** How the chip says the combined state of a session's checks: a dot colour plus a shape and a word. */
export const CHIP_STATE: Record<
  SessionPrs['state'],
  { word: string; icon: IconName; text: string; dot: string }
> = {
  passed: { word: 'checks passed', icon: 'check', text: 'text-success', dot: 'bg-success' },
  running: { word: 'checks running', icon: 'more', text: 'text-attention', dot: 'bg-attention' },
  failed: { word: 'checks failed', icon: 'error', text: 'text-danger', dot: 'bg-danger' },
  none: { word: 'no checks', icon: 'minus', text: 'text-text-muted', dot: 'bg-text-muted' }
}

export const CHECK_STATE: Record<CheckState, { word: string; icon: IconName; text: string }> = {
  waiting: { word: 'Waiting', icon: 'minus', text: 'text-text-muted' },
  running: { word: 'Running', icon: 'more', text: 'text-attention' },
  passed: { word: 'Passed', icon: 'check', text: 'text-success' },
  failed: { word: 'Failed', icon: 'error', text: 'text-danger' },
  cancelled: { word: 'Cancelled', icon: 'close', text: 'text-text-muted' },
  skipped: { word: 'Skipped', icon: 'chevron', text: 'text-text-muted' }
}

export const REQUEST_STATE: Record<RequestView['state'], { word: string; tone: string }> = {
  open: { word: 'Open', tone: 'border-success/45 text-success' },
  draft: { word: 'Draft', tone: 'border-border-strong text-text-muted' },
  merged: { word: 'Merged', tone: 'border-accent/45 text-accent' },
  closed: { word: 'Closed', tone: 'border-danger/55 text-danger' }
}

/** "PR #412" on GitHub, "MR !412" on GitLab. */
export function requestTag(request: Pick<RequestView, 'host' | 'number'>): string {
  return request.host === 'gitlab' ? `MR !${request.number}` : `PR #${request.number}`
}

export function hostName(host: RequestView['host']): string {
  return host === 'gitlab' ? 'GitLab' : 'GitHub'
}

/** "1m 05s", "42s", "1h 02m"; an em dash while the start or the end is unknown. */
export function checkDuration(check: Pick<RequestCheckView, 'startedAt' | 'completedAt'>): string {
  if (check.startedAt === null || check.completedAt === null) return '—'
  const total = Math.max(0, Math.round((check.completedAt - check.startedAt) / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const pad = (n: number): string => String(n).padStart(2, '0')
  if (hours > 0) return `${hours}h ${pad(minutes)}m`
  if (minutes > 0) return `${minutes}m ${pad(seconds)}s`
  return `${seconds}s`
}
