import type { ProviderId } from '../../shared/types/provider'
import { cursorUsageBuckets } from '../agents/cursor/cursor-parser'

/**
 * What the drafting call (spec 017, spike F4) says to a provider and how its answer is read: the instruction, the
 * argument list on each provider, the line parsers for the three stream shapes, and the incremental parser that
 * turns `Title: ...`, a blank line and a markdown body into chunks for the Open dialog.
 */

export const DRAFT_TITLE_MAX = 72

export const DRAFT_INSTRUCTION = `You write pull request text for a developer. You have no tools and cannot read files; use only the session notes you are given.
Reply in exactly this form and nothing else:
Title: <one line, at most ${DRAFT_TITLE_MAX} characters, imperative, no trailing period>
<blank line>
<markdown description: a short summary paragraph, then a "## Changes" bullet list, then a "## Testing" line if the notes mention tests>`

/** Codex and Cursor have no system prompt flag: the instruction and the notes travel as one text. */
export function combinedDraftPrompt(notes: string): string {
  return `${DRAFT_INSTRUCTION}\n\n--- session notes ---\n${notes}`
}

/** Claude: the plan check's flags plus streaming; the notes go on stdin. Recorded in `pr-draft/argv.json`. */
export function claudeDraftArgs(model: string, settingsPath: string): string[] {
  return [
    '-p',
    '--model',
    model,
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--tools',
    '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--setting-sources',
    'project',
    '--settings',
    settingsPath,
    '--system-prompt',
    DRAFT_INSTRUCTION,
    '--no-session-persistence'
  ]
}

/** Codex: `exec`, not the app-server; nothing saved; the prompt arrives on stdin through `-`. */
export function codexDraftArgs(model: string): string[] {
  return [
    'exec',
    '--ephemeral',
    '--skip-git-repo-check',
    '--json',
    '-s',
    'read-only',
    '-m',
    model,
    '-c',
    'model_reasoning_effort=low',
    '--ignore-user-config',
    '--ignore-rules',
    ...['plugins', 'apps', 'memories', 'multi_agent', 'hooks'].flatMap((f) => ['--disable', f]),
    '--color',
    'never',
    '-'
  ]
}

/** Cursor: `ask` is the least access it offers; the one prompt argument carries instruction and notes. */
export function cursorDraftArgs(workspace: string, prompt: string): string[] {
  return [
    '-p',
    '--output-format',
    'stream-json',
    '--stream-partial-output',
    '--mode',
    'ask',
    '--model',
    'auto',
    '--trust',
    '--workspace',
    workspace,
    prompt
  ]
}

/**
 * Whether a drafting call may start a real CLI. Tests never spawn one: under `HARNESS_E2E=1` or Vitest the call
 * runs only when that provider's override names a fake (as `planProbeTarget` does for the plan check).
 */
export function draftMayRun(provider: ProviderId, env: NodeJS.ProcessEnv): boolean {
  if (env['HARNESS_E2E'] !== '1' && !env['VITEST']) return true
  const name = {
    claude: 'HARNESS_CLAUDE_BIN',
    codex: 'HARNESS_CODEX_BIN',
    cursor: 'HARNESS_CURSOR_BIN'
  }[provider]
  return !!env[name]
}

export interface DraftTokens {
  input: number
  cacheWrite: number
  cacheRead: number
  output: number
}

/** What one line of a provider's stream means for the draft. */
export interface DraftLine {
  /** Text that continues the answer. */
  delta?: string
  /** The whole answer in one piece (Codex). */
  whole?: string
  /** The model, when the stream names it. */
  model?: string
  /** The call ended: `ok` is false for an error result; `text` is the final text the provider reports. */
  end?: { ok: boolean; text?: string }
  usage?: DraftTokens
}

type JsonObject = Record<string, unknown>

function obj(value: unknown): JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : {}
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function parseJson(line: string): JsonObject | undefined {
  try {
    const value: unknown = JSON.parse(line)
    return typeof value === 'object' && value !== null ? (value as JsonObject) : undefined
  } catch {
    return undefined
  }
}

/** Claude: the text block's `text_delta`s only; thinking, the repeated `assistant` message and the rest are ignored. */
function claudeLines(): (line: string) => DraftLine {
  const blocks = new Map<number, string>()
  return (line) => {
    const msg = parseJson(line)
    if (!msg) return {}
    const type = str(msg['type'])
    if (type === 'system' && msg['subtype'] === 'init') {
      const model = str(msg['model'])
      return model === undefined ? {} : { model }
    }
    if (type === 'stream_event') {
      const event = obj(msg['event'])
      const index = num(event['index'])
      if (event['type'] === 'content_block_start') {
        blocks.set(index, str(obj(event['content_block'])['type']) ?? '')
      } else if (event['type'] === 'content_block_delta') {
        const delta = obj(event['delta'])
        const text = str(delta['text'])
        if (delta['type'] === 'text_delta' && blocks.get(index) === 'text' && text !== undefined) {
          return { delta: text }
        }
      }
      return {}
    }
    if (type === 'result') {
      const usage = obj(msg['usage'])
      const text = str(msg['result'])
      return {
        end: {
          ok: msg['subtype'] === 'success' && msg['is_error'] !== true,
          ...(text === undefined ? {} : { text })
        },
        usage: {
          input: num(usage['input_tokens']),
          cacheWrite: num(usage['cache_creation_input_tokens']),
          cacheRead: num(usage['cache_read_input_tokens']),
          output: num(usage['output_tokens'])
        }
      }
    }
    return {}
  }
}

/** Codex `exec --json`: one `item.completed` with the whole answer, then `turn.completed` with the counters. */
function codexLines(): (line: string) => DraftLine {
  return (line) => {
    const msg = parseJson(line)
    if (!msg) return {}
    const type = str(msg['type'])
    if (type === 'item.completed') {
      const item = obj(msg['item'])
      const text = str(item['text'])
      return item['type'] === 'agent_message' && text !== undefined ? { whole: text } : {}
    }
    if (type === 'turn.completed') {
      const usage = obj(msg['usage'])
      const cached = num(usage['cached_input_tokens'])
      const cacheWrite = num(usage['cache_write_input_tokens'])
      return {
        end: { ok: true },
        // Codex's input counter includes the cached tokens.
        usage: {
          input: Math.max(0, num(usage['input_tokens']) - cached - cacheWrite),
          cacheWrite,
          cacheRead: cached,
          output: num(usage['output_tokens'])
        }
      }
    }
    if (type === 'turn.failed' || type === 'error') return { end: { ok: false } }
    return {}
  }
}

/** Cursor: `assistant` lines with a `timestamp_ms` are deltas; the last one, without it, repeats the whole text. */
function cursorLines(): (line: string) => DraftLine {
  return (line) => {
    const msg = parseJson(line)
    if (!msg) return {}
    const type = str(msg['type'])
    if (type === 'assistant') {
      if (typeof msg['timestamp_ms'] !== 'number') return {}
      const content = obj(msg['message'])['content']
      const text = Array.isArray(content)
        ? content
            .map((part) => obj(part))
            .filter((part) => part['type'] === 'text')
            .map((part) => str(part['text']) ?? '')
            .join('')
        : ''
      return text === '' ? {} : { delta: text }
    }
    if (type === 'result') {
      const text = str(msg['result'])
      const buckets = cursorUsageBuckets(msg['usage'])
      return {
        end: {
          ok: msg['subtype'] === 'success' && msg['is_error'] !== true,
          ...(text === undefined ? {} : { text })
        },
        ...(buckets === undefined ? {} : { usage: buckets })
      }
    }
    return {}
  }
}

/** A parser for the lines of one call; keeps what it needs between lines. */
export function createDraftLineParser(provider: ProviderId): (line: string) => DraftLine {
  switch (provider) {
    case 'claude':
      return claudeLines()
    case 'codex':
      return codexLines()
    case 'cursor':
      return cursorLines()
  }
}

export interface DraftChunkText {
  field: 'title' | 'body'
  text: string
}

type Phase = 'prefix' | 'title' | 'gap' | 'body'

/**
 * Reads the answer as it arrives. The title is what follows `Title:` (the prefix is tolerated when absent) up to
 * the first line break, cut to 72 characters; the description is everything after the blank line. Whitespace that
 * could end a field is held back until more text follows, so a field never ends in whitespace and the Related
 * line can be joined to the description with a blank line. Each `feed` returns at most one chunk per field.
 */
export class DraftTextParser {
  private phase: Phase = 'prefix'
  private head = ''
  private titleText = ''
  private titleHeld = ''
  private titleFull = false
  private bodyHeld = ''
  private bodyStarted = false

  /** The title read so far. */
  get title(): string {
    return this.titleText
  }

  /** True once any description text was passed on. */
  get hasBody(): boolean {
    return this.bodyStarted
  }

  feed(text: string): DraftChunkText[] {
    let rest = text
    let title = ''
    let body = ''
    if (this.phase === 'prefix') {
      this.head += rest
      const probe = this.head.trimStart()
      const lower = probe.toLowerCase()
      // Wait while the text so far could still become "Title:".
      if (probe === '' || (lower.length < 6 && 'title:'.startsWith(lower))) return []
      rest = lower.startsWith('title:') ? probe.slice(6) : probe
      this.head = ''
      this.phase = 'title'
    }
    if (this.phase === 'title') {
      const newline = rest.indexOf('\n')
      const line = newline === -1 ? rest : rest.slice(0, newline)
      title = this.takeTitle(line)
      if (newline === -1) rest = ''
      else {
        rest = rest.slice(newline + 1)
        this.phase = 'gap'
      }
    }
    if (this.phase === 'gap') {
      const start = rest.search(/\S/)
      if (start === -1) rest = ''
      else {
        rest = rest.slice(start)
        this.phase = 'body'
      }
    }
    if (this.phase === 'body' && rest !== '') body = this.takeBody(rest)
    const out: DraftChunkText[] = []
    if (title !== '') out.push({ field: 'title', text: title })
    if (body !== '') out.push({ field: 'body', text: body })
    return out
  }

  private takeTitle(line: string): string {
    let out = ''
    for (const ch of line.replace(/\r/g, '')) {
      if (this.titleFull) break
      if (/\s/.test(ch)) {
        if (this.titleText !== '') this.titleHeld = ' '
        continue
      }
      if (this.titleText.length + this.titleHeld.length + 1 > DRAFT_TITLE_MAX) {
        this.titleFull = true
        break
      }
      out += this.titleHeld + ch
      this.titleText += this.titleHeld + ch
      this.titleHeld = ''
    }
    return out
  }

  private takeBody(text: string): string {
    const all = this.bodyHeld + text
    const kept = all.trimEnd()
    this.bodyHeld = all.slice(kept.length)
    if (kept !== '') this.bodyStarted = true
    return kept
  }
}
