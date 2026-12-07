// @spec: 017-pull-requests-and-ci
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Nothing in Arc may open a pull or merge request, rerun a check or call a host with a write unless the user
 * clicked for it (spec 017). The commands that do so are built in one file, `forge-publish.ts`, which only the
 * IPC handler for the dialog imports; `forge-cli.ts` (the read-only runner) refuses them. This scans the
 * sources so a new call site cannot appear unnoticed (the same idea as `tests/unit/git/push-guard.test.ts`).
 */
const root = join(__dirname, '..', '..', '..')
const src = join(root, 'src')

const PUBLISH_FILE = 'src/main/forge/forge-publish.ts'
const HANDLER_FILE = 'src/main/ipc/handlers/forge.ts'
/**
 * These classify the agents' own `gh` and `glab` commands as protected, so they name `pr create` and `-X`. They
 * run nothing (checked below).
 */
const CLASSIFIERS = ['src/main/agents/protected-commands.ts', 'src/main/policy/classify.ts']

function sourcesUnder(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...sourcesUnder(full))
    else if (/\.(ts|svelte|js|mjs)$/.test(name)) out.push(full)
  }
  return out
}

const rel = (file: string): string => relative(root, file).split('\\').join('/')

/** A quoted word, as an argument list holds it. */
const word = (...names: string[]): RegExp => new RegExp(`['"\`](?:${names.join('|')})['"\`]`)

/**
 * The tokens of a command that publishes or writes: `pr create` / `mr create`, a rerun or a retry, a method
 * override, a field, an input file, POST. Only files that speak of the CLIs (`gh`, `glab`) can be building one,
 * which keeps words like `retry` or `POST` in unrelated code from counting.
 */
const PUBLISH_TOKENS: readonly RegExp[] = [
  /['"`](?:pr|mr)['"`]\s*,\s*['"`]create['"`]/,
  word('rerun'),
  word('retry'),
  /\/jobs\/[^'"`\s]*\/retry\b/,
  word('-X', '--method', '--input', '-f', '-F', '--field', '--raw-field'),
  word('POST', 'PUT', 'PATCH', 'DELETE')
]
const SPEAKS_OF_CLIS = /\b(?:gh|glab)\b/

function buildsPublishArgv(text: string): boolean {
  return SPEAKS_OF_CLIS.test(text) && PUBLISH_TOKENS.some((token) => token.test(text))
}

const sources = sourcesUnder(src)
const textOf = new Map(sources.map((file) => [rel(file), readFileSync(file, 'utf8')]))

describe('publish guards (spec 017, tech spec 2.1)', () => {
  it('the scan finds the publish module, so it is looking at the right things', () => {
    expect(buildsPublishArgv(textOf.get(PUBLISH_FILE) ?? '')).toBe(true)
    expect(buildsPublishArgv(`const a = ['gh', 'run', 'rerun', '1']`)).toBe(true)
    expect(buildsPublishArgv(`glab(['api', '-X', 'POST', 'projects/1/jobs/2/retry'])`)).toBe(true)
    expect(buildsPublishArgv(`const retry = ['mr', 'create']; // glab`)).toBe(true)
    // Words of other code are not mistaken for a command.
    expect(buildsPublishArgv(`if (req.method !== 'POST') return`)).toBe(false)
    expect(buildsPublishArgv(`const gh = 1; retry(3)`)).toBe(false)
  })

  it('only forge-publish.ts holds create, rerun or retry arguments (and the agents classifiers name them)', () => {
    const offenders = [...textOf.entries()]
      .filter(([, text]) => buildsPublishArgv(text))
      .map(([file]) => file)
      .filter((file) => !CLASSIFIERS.includes(file))
    expect(offenders).toEqual([PUBLISH_FILE])
  })

  it('the classifiers of the agents own commands run no process', () => {
    for (const file of CLASSIFIERS) {
      const text = textOf.get(file)
      expect(text, file).toBeDefined()
      expect(text, file).not.toMatch(/child_process|execFile|spawn\(|forge-cli|forge-publish/)
    }
  })

  it('only the forge IPC handler imports forge-publish or calls createRequest', () => {
    // The renderer spawns nothing and reaches main only over IPC (forge:create needs confirm:true, covered above),
    // so its own `review.createRequest(...)` store method is not a call site of the publish module.
    const processSide = [...textOf.entries()].filter(([file]) => !file.startsWith('src/renderer/'))
    const importers = processSide
      .filter(([, text]) =>
        /(?:from\s+|import\(\s*|require\(\s*)['"][^'"]*forge-publish['"]/.test(text)
      )
      .map(([file]) => file)
    expect(importers).toEqual([HANDLER_FILE])
    const callers = processSide
      .filter(([, text]) => /\bcreateRequest\(/.test(text))
      .map(([file]) => file)
      .sort()
    expect(callers).toEqual([HANDLER_FILE, PUBLISH_FILE].sort())
  })

  it('nothing in the MCP bridge or the session code reaches the publish module or its channels', () => {
    const files = [
      ...sourcesUnder(join(src, 'main', 'bridge')),
      ...sourcesUnder(join(src, 'main', 'sessions'))
    ]
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      expect(readFileSync(file, 'utf8'), rel(file)).not.toMatch(
        /forge-publish|buildCreateCommand|previewCreateCommand|createRequest|forgeRuntime|forge:create|forge:rerun/
      )
    }
  })

  it('the rerun and retry commands live in forge-publish.ts alone: the log reader and the check service hold none, and neither imports it', () => {
    const publish = textOf.get(PUBLISH_FILE) ?? ''
    expect(publish).toMatch(/['"`]rerun['"`]/)
    expect(publish).toMatch(/\/retry`/)
    for (const file of [
      'src/main/forge/forge-read.ts',
      'src/main/forge/check-service.ts',
      'src/main/forge/check-log.ts'
    ]) {
      const text = textOf.get(file) ?? ''
      expect(text, file).not.toBe('')
      expect(buildsPublishArgv(text), file).toBe(false)
      expect(text, file).not.toMatch(/from\s+['"][^'"]*forge-publish['"]/)
    }
    // A rerun literal in a reader is caught by the scan.
    expect(buildsPublishArgv(`const a = ['gh', 'run', 'rerun', '1'] // read`)).toBe(true)
  })

  it('forge-cli.ts, the read-only runner, holds no publish argument', () => {
    const text = textOf.get('src/main/forge/forge-cli.ts') ?? ''
    expect(text).not.toBe('')
    expect(PUBLISH_TOKENS.some((token) => token.test(text))).toBe(false)
  })
})
