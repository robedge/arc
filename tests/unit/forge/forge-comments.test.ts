// @spec: 017-pull-requests-and-ci
import { describe, expect, it } from 'vitest'
import { listComments } from '../../../src/main/forge/forge-read'
import type { RepoRef } from '../../../src/main/forge/forge-types'
import { fixture, scriptedExec, testCli } from './forge-rig'

const gh: RepoRef = { host: 'github', slug: 'cli/cli' }
const gl: RepoRef = { host: 'gitlab', slug: 'gitlab-org/cli' }

/** Answers the three GitHub lists from the recorded fixtures, or what `over` says for a path. */
function github(
  over: Partial<Record<'comments' | 'issues' | 'reviews', Record<string, unknown>>> = {}
) {
  return scriptedExec((args) => {
    const path = String(args[1])
    const kind = path.includes('/issues/')
      ? 'issues'
      : path.includes('/reviews')
        ? 'reviews'
        : 'comments'
    const file = {
      comments: 'api-pulls-comments.json',
      issues: 'api-issue-comments.json',
      reviews: 'api-reviews.json'
    }[kind]
    return over[kind] ?? { stdout: fixture('gh', file) }
  })
}

describe('listComments on GitHub, against the recorded responses', () => {
  it('reads line comments, comments on the request and review texts, each from its own list', async () => {
    const { exec, calls } = github()
    const result = await listComments(testCli(exec).cli, gh, 15111, 'viewer-login')
    expect(calls.map((c) => c.args)).toEqual([
      ['api', 'repos/cli/cli/pulls/15111/comments?per_page=100', '--paginate'],
      ['api', 'repos/cli/cli/issues/15111/comments?per_page=100', '--paginate'],
      ['api', 'repos/cli/cli/pulls/15111/reviews?per_page=100', '--paginate']
    ])
    if (!result.ok) throw new Error('expected comments')
    // 2 line comments, 1 comment on the request, and of 2 reviews only the one with text.
    expect(result.value.map((c) => c.externalId).sort()).toEqual(
      ['issue:7027911464', 'line:4637568826', 'line:4637576652', 'review:5986391264'].sort()
    )
    // The three id spaces cannot collide: the same number in two lists would still be two comments.
    expect(new Set(result.value.map((c) => c.externalId)).size).toBe(4)
  })

  it('keeps author, file, line and side of a line comment, and the line text from the diff hunk', async () => {
    const { exec } = github()
    const result = await listComments(testCli(exec).cli, gh, 15111, 'viewer-login')
    if (!result.ok) throw new Error('expected comments')
    const line = result.value.find((c) => c.externalId === 'line:4637568826')!
    expect(line).toMatchObject({
      author: 'Copilot',
      isOwn: false,
      path: 'pkg/cmd/issue/develop/develop_test.go',
      line: 579,
      side: 'new',
      createdAt: Date.parse('2026-11-20T01:57:03Z'),
      updatedAt: Date.parse('2026-11-20T01:57:03Z')
    })
    expect(line.body.startsWith('🛑 Requirement')).toBe(true)
    // The last line of the hunk is the commented line as it was then, without its "+".
    expect(line.lineText).toContain('wantErr: "failed to create linked branch: branch')
    expect(line.lineText?.startsWith('\t\t\twantErr')).toBe(true)
    const issue = result.value.find((c) => c.externalId === 'issue:7027911464')!
    expect(issue).toMatchObject({ path: null, line: null, side: null, lineText: null })
    const review = result.value.find((c) => c.externalId === 'review:5986391264')!
    expect(review.createdAt).toBe(Date.parse('2026-11-20T01:57:03Z'))
    expect(review.body).toContain('ccr-overview-v2')
  })

  it("marks the signed-in user's comments as own whatever the case of the login", async () => {
    const { exec } = github()
    const result = await listComments(testCli(exec).cli, gh, 15111, 'PERSON-8')
    if (!result.ok) throw new Error('expected comments')
    expect(result.value.filter((c) => c.isOwn).map((c) => c.externalId)).toEqual([
      'line:4637576652'
    ])
  })

  it('maps LEFT to the old side, and uses original_line for a comment on code that has moved', async () => {
    const item = {
      id: 9,
      user: { login: 'sam' },
      body: 'why?',
      path: 'a.ts',
      line: null,
      original_line: 12,
      side: 'LEFT',
      diff_hunk: '@@ -10,3 +10,2 @@\n a\n-b\n-c',
      created_at: '2026-12-01T10:00:00Z',
      updated_at: '2026-12-01T11:00:00Z'
    }
    const { exec } = github({
      comments: { stdout: JSON.stringify([item]) },
      issues: { stdout: '[]' },
      reviews: { stdout: '[]' }
    })
    const result = await listComments(testCli(exec).cli, gh, 1, 'me')
    expect(result).toEqual({
      ok: true,
      value: [
        {
          externalId: 'line:9',
          author: 'sam',
          isOwn: false,
          body: 'why?',
          path: 'a.ts',
          line: 12,
          side: 'old',
          lineText: 'c',
          createdAt: Date.parse('2026-12-01T10:00:00Z'),
          updatedAt: Date.parse('2026-12-01T11:00:00Z')
        }
      ]
    })
  })

  it('leaves out pending reviews and reviews without text, and reads several pages back to back', async () => {
    const pageOne = JSON.stringify([
      {
        id: 1,
        user: { login: 'a' },
        body: 'one',
        state: 'COMMENTED',
        submitted_at: '2026-12-01T10:00:00Z'
      },
      {
        id: 2,
        user: { login: 'a' },
        body: '   ',
        state: 'COMMENTED',
        submitted_at: '2026-12-01T10:00:00Z'
      }
    ])
    const pageTwo = JSON.stringify([
      { id: 3, user: { login: 'b' }, body: 'draft', state: 'PENDING', submitted_at: null }
    ])
    const { exec } = github({
      comments: { stdout: '[]' },
      issues: { stdout: '[]' },
      reviews: { stdout: pageOne + pageTwo }
    })
    const result = await listComments(testCli(exec).cli, gh, 1, 'me')
    if (!result.ok) throw new Error('expected comments')
    expect(result.value.map((c) => c.externalId)).toEqual(['review:1'])
  })

  it('fails as a whole when any list fails, is cut off, or is not a list', async () => {
    for (const bad of [
      { exitCode: 1, stderr: 'HTTP 502' },
      { stdout: '[]', truncated: true },
      { stdout: '{"message":"x"}' }
    ]) {
      const { exec } = github({ issues: bad })
      const result = await listComments(testCli(exec).cli, gh, 1, 'me')
      expect(result.ok).toBe(false)
    }
  })
})

describe('listComments on GitLab, against the recorded discussions', () => {
  const run = () => scriptedExec(() => ({ stdout: fixture('glab', 'mr-discussions.json') }))

  it('reads the discussions of the request, paginated, never a write', async () => {
    const { exec, calls } = run()
    await listComments(testCli(exec).cli, gl, 4654, 'viewer-login')
    expect(calls.map((c) => c.args)).toEqual([
      [
        'api',
        'projects/gitlab-org%2Fcli/merge_requests/4654/discussions?per_page=100',
        '--paginate'
      ]
    ])
  })

  it('keeps every note that is not a system note, including the ones inside a thread on a line', async () => {
    const { exec } = run()
    const result = await listComments(testCli(exec).cli, gl, 4654, 'viewer-login')
    if (!result.ok) throw new Error('expected comments')
    // 20 notes are not system notes; the 5 system notes inside diff threads ("changed this line in ...") are dropped.
    expect(result.value).toHaveLength(20)
    expect(result.value.some((c) => c.body.startsWith('changed this line in'))).toBe(false)
    expect(result.value.some((c) => c.body.startsWith('assigned to'))).toBe(false)
    expect(new Set(result.value.map((c) => c.externalId)).size).toBe(20)
  })

  it('gives a comment on a line its file, line and side, and one on the request none', async () => {
    const { exec } = run()
    const result = await listComments(testCli(exec).cli, gl, 4654, 'person-4')
    if (!result.ok) throw new Error('expected comments')
    const onLine = result.value.find((c) => c.externalId === 'note:4403591911')!
    expect(onLine).toMatchObject({
      author: 'GitLabDuo',
      path: 'internal/commands/stack/save/stack_amend.go',
      line: 196,
      side: 'new',
      lineText: null,
      isOwn: false
    })
    const general = result.value.find((c) => c.externalId === 'note:4401529059')!
    expect(general).toMatchObject({ path: null, line: null, side: null })
    // person-4 wrote some of the notes: they are the signed-in user's.
    const own = result.value.filter((c) => c.isOwn)
    expect(own.length).toBeGreaterThan(0)
    expect(own.every((c) => c.author === 'person-4')).toBe(true)
  })

  it('fails as a whole when the read fails or is not a list', async () => {
    for (const bad of [{ exitCode: 1, stderr: 'HTTP 502' }, { stdout: '{"message":"404"}' }]) {
      const { exec } = scriptedExec(() => bad)
      expect((await listComments(testCli(exec).cli, gl, 1, 'me')).ok).toBe(false)
    }
  })
})
