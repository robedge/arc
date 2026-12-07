// @spec: 017-pull-requests-and-ci
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  DRAFT_INSTRUCTION,
  DraftTextParser,
  claudeDraftArgs,
  codexDraftArgs,
  combinedDraftPrompt,
  createDraftLineParser,
  cursorDraftArgs,
  draftMayRun,
  type DraftChunkText
} from '../../../src/main/forge/draft-stream'

const FIXTURES = {
  claude: 'tests/fixtures/claude/2.1.334/pr-draft',
  codex: 'tests/fixtures/codex/0.163.0/pr-draft',
  cursor: 'tests/fixtures/cursor/2026.11.13-eacade1/pr-draft'
} as const

function fixtureFile(provider: keyof typeof FIXTURES, name: string): string {
  return readFileSync(resolve(FIXTURES[provider], name), 'utf8')
}

function lines(provider: keyof typeof FIXTURES): string[] {
  return fixtureFile(provider, 'draft-stream.jsonl')
    .split('\n')
    .filter((l) => l.trim() !== '')
}

/** What the dialog would hold after these chunks. */
function fields(chunks: readonly DraftChunkText[]): { title: string; body: string } {
  return {
    title: chunks
      .filter((c) => c.field === 'title')
      .map((c) => c.text)
      .join(''),
    body: chunks
      .filter((c) => c.field === 'body')
      .map((c) => c.text)
      .join('')
  }
}

function parseAll(texts: readonly string[]): DraftChunkText[] {
  const parser = new DraftTextParser()
  return texts.flatMap((t) => parser.feed(t))
}

describe('DraftTextParser', () => {
  it('reads the title up to the first line break and the description after the blank line', () => {
    expect(
      fields(parseAll(['Title: Fix retries\n\nStops the loop.\n\n## Changes\n- one']))
    ).toEqual({
      title: 'Fix retries',
      body: 'Stops the loop.\n\n## Changes\n- one'
    })
  })

  it('handles the prefix, the title and the blank line split across deltas', () => {
    const chunks = parseAll([
      'Ti',
      'tle',
      ': Fix',
      ' the retries',
      '\n',
      '\n',
      'Stops ',
      'the loop.'
    ])
    expect(fields(chunks)).toEqual({ title: 'Fix the retries', body: 'Stops the loop.' })
  })

  it('sends each field at most once per feed, so Codex text arrives as one chunk per field', () => {
    const chunks = new DraftTextParser().feed('Title: Add limit\n\nBody one.\n\nBody two.')
    expect(chunks).toEqual([
      { field: 'title', text: 'Add limit' },
      { field: 'body', text: 'Body one.\n\nBody two.' }
    ])
  })

  it('tolerates a missing "Title:" prefix and any case', () => {
    expect(fields(parseAll(['Fix the retries\n\nBody']))).toEqual({
      title: 'Fix the retries',
      body: 'Body'
    })
    expect(fields(parseAll(['TITLE:   Fix\n\nBody']))).toEqual({ title: 'Fix', body: 'Body' })
  })

  it('cuts the title to 72 characters and ignores the rest of its line', () => {
    const parser = new DraftTextParser()
    const chunks = [...parser.feed(`Title: ${'word '.repeat(30)}\n\nBody`)]
    const { title, body } = fields(chunks)
    expect(title.length).toBeLessThanOrEqual(72)
    expect(title.length).toBeGreaterThan(60)
    expect(title).toBe(title.trim())
    expect(body).toBe('Body')
  })

  it('never ends a field in whitespace, so the Related line can follow a blank line', () => {
    const parser = new DraftTextParser()
    const chunks = [...parser.feed('Title: Fix \n\nBody text\n'), ...parser.feed('\n\n')]
    expect(fields(chunks)).toEqual({ title: 'Fix', body: 'Body text' })
    expect(parser.hasBody).toBe(true)
  })

  it('keeps whitespace inside the description that arrives later', () => {
    const chunks = parseAll(['Title: T\n\nA', '\n\n', 'B'])
    expect(fields(chunks).body).toBe('A\n\nB')
  })

  it('has no title for an empty or whitespace-only answer', () => {
    const parser = new DraftTextParser()
    parser.feed('   \n')
    expect(parser.title).toBe('')
    const noTitle = new DraftTextParser()
    noTitle.feed('Title:\n\nBody only')
    expect(noTitle.title).toBe('')
  })
})

describe('Claude lines', () => {
  it('replays the recorded stream into the recorded title and one description', () => {
    const parse = createDraftLineParser('claude')
    const parser = new DraftTextParser()
    let usage
    let ok
    const chunks: DraftChunkText[] = []
    for (const line of lines('claude')) {
      const event = parse(line)
      if (event.delta !== undefined) chunks.push(...parser.feed(event.delta))
      if (event.usage) usage = event.usage
      if (event.end) ok = event.end.ok
    }
    const run = JSON.parse(fixtureFile('claude', 'run.json')) as { title: string }
    expect(fields(chunks).title).toBe(run.title)
    expect(fields(chunks).body).toContain('## Changes')
    expect(ok).toBe(true)
    // `result.usage` of the recording: 2 in, 1,512 written to the cache, 800 out (503 of them thinking).
    expect(usage).toEqual({ input: 2, cacheWrite: 1512, cacheRead: 0, output: 800 })
  })

  it('does not stream the repeated assistant message, the thinking block or its signature', () => {
    const parse = createDraftLineParser('claude')
    const deltas = lines('claude')
      .map((l) => parse(l).delta)
      .filter((d): d is string => d !== undefined)
    const run = JSON.parse(fixtureFile('claude', 'run.json')) as { title: string }
    // Streaming the repeated message too would give the answer twice.
    expect(deltas.join('').split('Title: ').length - 1).toBe(1)
    expect(deltas.join('')).toContain(run.title)
  })

  it('skips the text of a thinking block', () => {
    const parse = createDraftLineParser('claude')
    const event = (e: unknown): string => JSON.stringify({ type: 'stream_event', event: e })
    expect(
      parse(
        event({
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'thinking', thinking: '' }
        })
      )
    ).toEqual({})
    expect(
      parse(
        event({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'Let me plan the title' }
        })
      )
    ).toEqual({})
    parse(
      event({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } })
    )
    expect(
      parse(
        event({
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'text_delta', text: 'Title: x' }
        })
      )
    ).toEqual({ delta: 'Title: x' })
  })

  it('reports an error result and ignores lines that are not JSON', () => {
    const parse = createDraftLineParser('claude')
    expect(parse('not json')).toEqual({})
    const result = JSON.stringify({ type: 'result', subtype: 'success', is_error: true, usage: {} })
    expect(parse(result).end).toEqual({ ok: false })
  })
})

describe('Codex lines', () => {
  it('delivers the whole answer in one piece and maps the counters to four buckets', () => {
    const parse = createDraftLineParser('codex')
    const events = lines('codex').map((l) => parse(l))
    const whole = events.find((e) => e.whole !== undefined)?.whole ?? ''
    const run = JSON.parse(fixtureFile('codex', 'run.json')) as { title: string }
    expect(fields(new DraftTextParser().feed(whole)).title).toBe(run.title)
    const end = events.find((e) => e.end !== undefined)
    expect(end?.end).toEqual({ ok: true })
    // 16,787 in of which 11,392 cached: input is what was not cached.
    expect(end?.usage).toEqual({ input: 5395, cacheWrite: 0, cacheRead: 11392, output: 91 })
  })

  it('treats a failed turn as an error', () => {
    const parse = createDraftLineParser('codex')
    expect(parse(JSON.stringify({ type: 'turn.failed', error: { message: 'x' } })).end).toEqual({
      ok: false
    })
  })
})

describe('Cursor lines', () => {
  it('streams only the assistant lines that carry a timestamp, so the repeated final line is skipped', () => {
    const parse = createDraftLineParser('cursor')
    const parser = new DraftTextParser()
    const chunks: DraftChunkText[] = []
    let usage
    let finalText
    const all = lines('cursor')
    const untimed = all.filter(
      (l) => l.includes('"type":"assistant"') && !l.includes('"timestamp_ms"')
    )
    expect(untimed.length).toBeGreaterThan(0)
    for (const line of all) {
      const event = parse(line)
      if (event.delta !== undefined) chunks.push(...parser.feed(event.delta))
      if (event.usage) usage = event.usage
      if (event.end) finalText = event.end.text
    }
    const run = JSON.parse(fixtureFile('cursor', 'run.json')) as { title: string }
    expect(fields(chunks).title).toBe(run.title)
    // The answer exists once in the chunks and equals the result line's text.
    expect(`Title: ${fields(chunks).title}\n\n${fields(chunks).body}`).toBe(finalText?.trim())
    expect(usage).toEqual({ input: 13758, cacheWrite: 0, cacheRead: 4224, output: 240 })
  })
})

describe('arguments', () => {
  it('Claude: the recorded flags, with the instruction as the system prompt', () => {
    const recorded = JSON.parse(fixtureFile('claude', 'argv.json')) as { argv: string[] }
    const expected = recorded.argv.map((a) =>
      a === '<SCRATCH>/claude/settings.json'
        ? '/data/s.json'
        : a === '<contents of instruction.txt>'
          ? DRAFT_INSTRUCTION
          : a
    )
    expect(claudeDraftArgs('haiku', '/data/s.json')).toEqual(expected)
    expect(fixtureFile('claude', 'instruction.txt').trim()).toBe(DRAFT_INSTRUCTION)
  })

  it('Codex: the recorded flags, the prompt on stdin through "-"', () => {
    const recorded = JSON.parse(fixtureFile('codex', 'argv.json')) as { argv: string[] }
    expect(codexDraftArgs('gpt-6-luna')).toEqual(recorded.argv)
  })

  it('Cursor: the recorded flags, the workspace and the prompt as the last argument', () => {
    const recorded = JSON.parse(fixtureFile('cursor', 'argv.json')) as { argv: string[] }
    const expected = recorded.argv.map((a) =>
      a === '<SCRATCH>/cursor'
        ? '/data/pr-draft'
        : a === '<contents of prompt-combined.txt>'
          ? 'P'
          : a
    )
    expect(cursorDraftArgs('/data/pr-draft', 'P')).toEqual(expected)
  })

  it('the combined prompt is the recorded one', () => {
    const notes = fixtureFile('codex', 'input.txt')
    expect(combinedDraftPrompt(notes)).toBe(fixtureFile('codex', 'prompt-combined.txt'))
  })
})

describe('draftMayRun', () => {
  it('runs a real CLI outside tests', () => {
    expect(draftMayRun('claude', {})).toBe(true)
  })

  it('never does under e2e or Vitest unless the provider has a named fake', () => {
    for (const base of [{ HARNESS_E2E: '1' }, { VITEST: 'true' }]) {
      expect(draftMayRun('claude', base)).toBe(false)
      expect(draftMayRun('codex', base)).toBe(false)
      expect(draftMayRun('cursor', base)).toBe(false)
      expect(draftMayRun('claude', { ...base, HARNESS_CLAUDE_BIN: '/fake/claude' })).toBe(true)
      expect(draftMayRun('claude', { ...base, HARNESS_CODEX_BIN: '/fake/codex' })).toBe(false)
      expect(draftMayRun('codex', { ...base, HARNESS_CODEX_BIN: '/fake/codex' })).toBe(true)
      expect(draftMayRun('cursor', { ...base, HARNESS_CURSOR_BIN: '/fake/agent' })).toBe(true)
    }
  })
})
