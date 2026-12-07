// @spec: 017-pull-requests-and-ci
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DRAFT_INPUT_MAX, buildDraftNotes } from '../../../src/main/forge/draft-input'

const base = {
  repoName: 'api',
  baseBranch: 'dev',
  headBranch: 'arc/rate-limit-login',
  requests: [],
  reports: [],
  subjects: [],
  stat: ''
}

describe('buildDraftNotes', () => {
  it('builds the recorded input of spike F4', () => {
    const recorded = readFileSync(
      resolve('tests/fixtures/claude/2.1.334/pr-draft/input.txt'),
      'utf8'
    ).trimEnd()
    const notes = buildDraftNotes({
      repoName: 'api',
      baseBranch: 'dev',
      headBranch: 'arc/rate-limit-login',
      requests: [
        'Add rate limiting to the login endpoint so one IP cannot try more than 5 passwords a minute.',
        'Return a 429 with a Retry-After header when the limit is hit, and add tests.'
      ],
      reports: [
        {
          worker: 'limiter',
          text: 'Added a sliding-window limiter in src/middleware/rate-limit.ts keyed by client IP, wired it into POST /auth/login, and returned 429 with Retry-After. Added 6 unit tests in tests/rate-limit.test.ts and one integration test for the 429 path. All 31 tests pass.'
        }
      ],
      subjects: [
        'Add sliding-window rate limiter middleware',
        'Apply rate limiter to POST /auth/login',
        'Test the 429 response and Retry-After header'
      ],
      stat: [
        ' src/middleware/rate-limit.ts  | 58 ++++++++++++++++++++++++++++',
        ' src/routes/auth.ts            |  6 ++-',
        ' tests/rate-limit.test.ts      | 74 +++++++++++++++++++++++++++++++++++',
        ' tests/auth-login.test.ts      | 22 +++++++++++',
        ' 4 files changed, 159 insertions(+), 1 deletion(-)'
      ].join('\n')
    })
    expect(notes.truncated).toBe(false)
    expect(notes.text).toBe(recorded)
  })

  it('leaves out a section with nothing in it', () => {
    const notes = buildDraftNotes({ ...base, requests: ['Fix it'] })
    expect(notes.text).toBe(
      'Repository: api (base branch: dev, head branch: arc/rate-limit-login)\n\nUser requests in this session:\n1. Fix it'
    )
  })

  it('stays within the cap for one huge request, and never cuts the commits', () => {
    const notes = buildDraftNotes({
      ...base,
      requests: ['x'.repeat(50_000)],
      subjects: ['Add the thing', 'Test the thing'],
      stat: ' a.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)'
    })
    expect(notes.text.length).toBeLessThanOrEqual(DRAFT_INPUT_MAX)
    expect(notes.text).toContain('- Add the thing\n- Test the thing')
    expect(notes.text).toContain('1 file changed')
  })

  it('stays within the cap for a huge stat and many long subjects', () => {
    const stat = [
      ...Array.from({ length: 4000 }, (_, i) => ` src/file-${i}.ts | 10 ++++++++++`),
      ' 4000 files changed, 40000 insertions(+)'
    ].join('\n')
    const subjects = Array.from({ length: 500 }, (_, i) => `Commit ${i} ${'y'.repeat(400)}`)
    const notes = buildDraftNotes({
      ...base,
      requests: ['Ask', 'z'.repeat(40_000)],
      reports: [{ worker: 'w', text: 'r'.repeat(40_000) }],
      subjects,
      stat
    })
    expect(notes.text.length).toBeLessThanOrEqual(DRAFT_INPUT_MAX)
    expect(notes.text).toContain('4000 files changed')
    expect(notes.text).toContain('more files')
    // The newest commits are the ones kept.
    expect(notes.text).toContain('Commit 499')
    expect(notes.text).not.toContain('Commit 0 ')
  })

  it('trims the oldest requests first, then the oldest reports, and says so', () => {
    const requests = [
      'first ' + 'a'.repeat(2900),
      'second ' + 'b'.repeat(2900),
      'third ' + 'c'.repeat(2900)
    ]
    const reports = [
      { worker: 'one', text: 'report one ' + 'd'.repeat(1900) },
      { worker: 'two', text: 'report two ' + 'e'.repeat(1900) }
    ]
    const small = buildDraftNotes({ ...base, requests: requests.slice(0, 2), reports })
    expect(small.truncated).toBe(false)
    const notes = buildDraftNotes({
      ...base,
      requests,
      reports,
      subjects: ['s '.repeat(70)],
      stat: ('x'.repeat(100) + '\n').repeat(30)
    })
    expect(notes.truncated).toBe(true)
    expect(notes.text.length).toBeLessThanOrEqual(DRAFT_INPUT_MAX)
    expect(notes.text).toContain('Older notes were left out')
    expect(notes.text).not.toContain('first aaa')
    expect(notes.text).toContain('third ccc')
    expect(notes.text).toContain('report two')
  })

  it('keeps the newest request when only reports have to go', () => {
    const notes = buildDraftNotes({
      ...base,
      requests: ['newest ask'],
      reports: Array.from({ length: 12 }, (_, i) => ({
        worker: `w${i}`,
        text: `${i} ` + 'r'.repeat(1990)
      })),
      subjects: ['c']
    })
    expect(notes.truncated).toBe(true)
    expect(notes.text).toContain('newest ask')
    expect(notes.text).not.toContain('worker "w0"')
    expect(notes.text).toContain('worker "w11"')
    expect(notes.text.length).toBeLessThanOrEqual(DRAFT_INPUT_MAX)
  })
})
