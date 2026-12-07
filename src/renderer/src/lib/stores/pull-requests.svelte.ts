import type { AppError } from '@shared/errors'
import type { CheckLog, RequestView, SessionRequests } from '@shared/types/forge'
import { activeSession } from './active-session.svelte'

/** Merged and closed requests stay in the panel but no longer count. */
const isLiveRequest = (request: RequestView): boolean =>
  request.state === 'open' || request.state === 'draft'

/** The session's pull and merge requests with their checks. The main process is the source of truth. */
class PullRequestsStore {
  /** Each session's requests, oldest first as the main process sends them. */
  bySession = $state.raw<Record<string, RequestView[]>>({})

  /** The session whose panel is open; null when it is closed. */
  panelSessionId = $state<string | null>(null)

  /** The session last named to `forge:watch`; null when none is on screen. */
  private watching: string | null = null

  /** Newest first, the order the panel lists them in. */
  forSession(sessionId: string | null): RequestView[] {
    if (sessionId === null) return []
    return [...(this.bySession[sessionId] ?? [])].reverse()
  }

  /** Open and draft requests of the session. */
  chipCount(sessionId: string | null): number {
    return this.forSession(sessionId).filter(isLiveRequest).length
  }

  /** A session is on screen: read what is stored and tell the main process to keep it current. */
  async show(sessionId: string): Promise<void> {
    if (this.watching !== sessionId) {
      this.watching = sessionId
      void window.arc.invoke('forge:watch', { sessionId })
    }
    const before = this.bySession[sessionId]
    const res = await window.arc.invoke('forge:list', { sessionId })
    // A push that arrived while the list was loading is newer than this answer.
    if (res.ok && this.bySession[sessionId] === before) this.set(sessionId, res.data)
  }

  /** No session is on screen. */
  hide(): void {
    this.panelSessionId = null
    if (this.watching === null) return
    this.watching = null
    void window.arc.invoke('forge:watch', { sessionId: null })
  }

  /** `session:requests`: replaces the session's list. */
  apply(event: SessionRequests): void {
    this.set(event.sessionId, event.requests)
  }

  openPanel(sessionId: string): void {
    this.panelSessionId = sessionId
  }

  closePanel(): void {
    this.panelSessionId = null
  }

  /** Opens a check's page on the host in the browser. */
  async openUrl(url: string): Promise<void> {
    await window.arc.invoke('shell:open-url', { url })
  }

  /** A check's log: the last 500 lines, or all of them with `full`. */
  async fetchLog(checkId: string, full: boolean): Promise<CheckLog | AppError> {
    const res = await window.arc.invoke('forge:log', { checkId, full })
    return res.ok ? res.data : res.error
  }

  /** Starts a check, or every failed check of the request (`'failed'`), again; null on success. */
  async rerun(requestId: string, checkId: string): Promise<AppError | null> {
    const res = await window.arc.invoke('forge:rerun', { requestId, checkId })
    return res.ok ? null : res.error
  }

  /**
   * Sends a failed check to the brain as one message from the open panel's session. On success the panel
   * closes and the conversation is asked to scroll to the sent message; null on success.
   */
  async sendCheck(requestId: string, checkId: string): Promise<AppError | null> {
    const sessionId = this.panelSessionId
    if (sessionId === null) return null
    const res = await window.arc.invoke('forge:send-check', { sessionId, requestId, checkId })
    if (!res.ok) return res.error
    await this.showSentMessage(sessionId, res.data.messageId)
    this.revealMessageId = res.data.messageId
    this.closePanel()
    return null
  }

  /**
   * Sends comments of a request to the brain as one message from the open panel's session: the named ones, or
   * every comment not sent yet and not the user's own. On success the panel closes and the conversation is
   * asked to scroll to the sent message; null on success.
   */
  async sendComments(requestId: string, commentIds?: string[]): Promise<AppError | null> {
    const sessionId = this.panelSessionId
    if (sessionId === null) return null
    const res = await window.arc.invoke('forge:send-comments', {
      sessionId,
      requestId,
      ...(commentIds ? { commentIds } : {})
    })
    if (!res.ok) return res.error
    await this.showSentMessage(sessionId, res.data.messageId)
    this.revealMessageId = res.data.messageId
    this.closePanel()
    return null
  }

  /** User messages are not pushed: the message that was just stored goes into the open conversation. */
  private async showSentMessage(sessionId: string, messageId: number): Promise<void> {
    const res = await window.arc.invoke('sessions:page-messages', {
      sessionId,
      beforeId: messageId + 1,
      limit: 1
    })
    if (!res.ok || !Array.isArray(res.data)) return
    const message = res.data.find((m) => m.id === messageId)
    if (message) activeSession.addUserMessage(message)
  }

  /** A message the conversation should scroll to once it is listed; cleared by the conversation. */
  revealMessageId = $state<number | null>(null)

  /** Test seam: forgets everything without calling the main process. */
  reset(): void {
    this.bySession = {}
    this.panelSessionId = null
    this.watching = null
    this.revealMessageId = null
  }

  private set(sessionId: string, requests: RequestView[]): void {
    this.bySession = { ...this.bySession, [sessionId]: requests }
  }
}

export const pullRequests = new PullRequestsStore()
