// @spec: 017-pull-requests-and-ci
import { describe, expect, it } from 'vitest'
import {
  TAIL_LINES,
  WINDOW_LINES,
  cleanLog,
  errorWindow,
  findFirstError,
  prepareLog
} from '../../../src/main/forge/check-log'
import { fixture } from './forge-rig'

const ESC = '\u001b'
const prefixed = /^\d{4}-\d{2}-\d{2}T/

describe('cleanLog', () => {
  it('GitHub (spike F1): drops the byte order mark and the timestamp of every line', () => {
    const raw = fixture('gh', 'api-job-logs.txt')
    expect(raw.charCodeAt(0)).toBe(0xfeff)
    const lines = cleanLog(raw)
    expect(lines).toHaveLength(273)
    expect(lines[0]).toBe("Current runner version: '2.338.2'")
    expect(lines[1]).toBe('##[group]Runner Image Provisioner')
    expect(lines.some((l) => prefixed.test(l) || l.includes('﻿'))).toBe(false)
    expect(lines.some((l) => l.includes(ESC))).toBe(false)
  })

  it('GitLab (spike F1): drops timestamps, stream markers, colours, carriage returns and section lines', () => {
    const raw = fixture('glab', 'job-trace.txt')
    expect(raw).toContain('\r')
    expect(raw).toContain('section_start:')
    const lines = cleanLog(raw)
    expect(lines[0]).toBe('Running with gitlab-runner 19.7.0~pre.242.gef597434 (ef597434)')
    expect(lines.at(-1)).toBe('ERROR: Job failed: exit code 2')
    for (const line of lines) {
      expect(line).not.toMatch(/^\d{4}-\d{2}-\d{2}T/)
      expect(line).not.toMatch(/^\d{2}[OE]\+? /)
      expect(line).not.toMatch(/section_(?:start|end):/)
      expect(line).not.toContain(ESC)
      expect(line).not.toContain('\r')
    }
  })

  it('GitLab (spike F3): a continued line (00O+) and a second prefix on one line lose their markers', () => {
    const lines = cleanLog(fixture('glab', 'f3-failed-job-trace.txt'))
    expect(lines).toContain('Preparing environment')
    expect(lines).toContain('ERROR: something')
    expect(lines.at(-1)).toBe('ERROR: Job failed: exit code 1')
    expect(lines.some((l) => /\d{2}[OE]\+/.test(l))).toBe(false)
  })

  it('keeps the last thing a progress bar wrote on its line', () => {
    const raw =
      '2026-12-05T02:18:15.269595Z 00O 10%\r50%\r100% done\n2026-12-05T02:18:16Z 00O next\n'
    expect(cleanLog(raw)).toEqual(['100% done', 'next'])
  })

  it('keeps blank lines the job printed, and the content`s own timestamps', () => {
    const raw =
      '2026-12-04T19:41:09.2Z first\n2026-12-04T19:41:10.2Z \n2026-12-04T19:41:11.2Z 2026-12-04T19:41:11Z INFO x\n'
    expect(cleanLog(raw)).toEqual(['first', '', '2026-12-04T19:41:11Z INFO x'])
  })

  it('handles an empty log', () => {
    expect(cleanLog('')).toEqual([])
  })
})

describe('findFirstError', () => {
  it('finds the first ##[error] line of the GitHub log (F1)', () => {
    const lines = cleanLog(fixture('gh', 'api-job-logs.txt'))
    const at = findFirstError(lines)
    expect(at).toBe(221)
    expect(lines[at as number]).toMatch(/^##\[error\]/)
  })

  it('finds the ERROR: line of the failed GitHub job (F3), before the exit code line', () => {
    const lines = cleanLog(fixture('gh', 'f3-failed-job-log.txt'))
    expect(lines[findFirstError(lines) as number]).toBe('ERROR: something')
  })

  it('GitLab (F1): prefers the test failure over the closing "Job failed" line', () => {
    const lines = cleanLog(fixture('glab', 'job-trace.txt'))
    const at = findFirstError(lines) as number
    expect(lines[at]).toContain('Error:')
    expect(at).toBeLessThan(lines.length - 1)
  })

  it('GitLab (F3): an ERROR: line of the script comes before "Job failed"', () => {
    const lines = cleanLog(fixture('glab', 'f3-failed-job-trace.txt'))
    expect(lines[findFirstError(lines) as number]).toBe('ERROR: something')
  })

  it('falls back to "ERROR: Job failed" when nothing else says what went wrong', () => {
    const lines = ['$ make', 'ERROR: Job failed: exit code 1']
    expect(findFirstError(lines)).toBe(1)
  })

  it.each([
    ['a compiler error', 'src/a.c:3:1: error: expected ;'],
    ['FAILED', 'tests/a.test.ts FAILED'],
    ['a cross', '  ✗ it works'],
    ['Error:', 'Error: boom']
  ])('recognises %s', (_name, line) => {
    expect(findFirstError(['ok', line, 'ok'])).toBe(1)
  })

  it('is null for a log with no error line', () => {
    expect(findFirstError(['all', 'good', '0 failed'])).toBeNull()
  })
})

describe('prepareLog', () => {
  const long = (n: number, errorAt?: number): string =>
    Array.from({ length: n }, (_, i) =>
      i === errorAt ? `2026-12-05T10:00:00Z ##[error]line ${i}` : `2026-12-05T10:00:00Z line ${i}`
    ).join('\n')

  it('a short log comes back whole, with the error index into it', () => {
    const log = prepareLog(fixture('gh', 'f3-failed-job-log.txt'), false)
    expect(log.truncated).toBe(false)
    expect(log.totalLines).toBe(39)
    expect(log.lines).toHaveLength(39)
    expect(log.firstErrorIndex).toBe(36)
  })

  it('a log over 500 lines shows the last 500, and says so', () => {
    const log = prepareLog(long(1200), false)
    expect(log.truncated).toBe(true)
    expect(log.totalLines).toBe(1200)
    expect(log.lines).toHaveLength(TAIL_LINES)
    expect(log.lines[0]).toBe('line 700')
    expect(log.lines.at(-1)).toBe('line 1199')
    expect(log.firstErrorIndex).toBeNull()
  })

  it('the error index points into the returned lines', () => {
    const log = prepareLog(long(1200, 900), false)
    expect(log.firstErrorIndex).toBe(200)
    expect(log.lines[200]).toBe('##[error]line 900')
  })

  it('an error before the last 500 lines is found in the full log only', () => {
    const raw = long(1200, 100)
    expect(prepareLog(raw, false).firstErrorIndex).toBeNull()
    const full = prepareLog(raw, true)
    expect(full.truncated).toBe(false)
    expect(full.lines).toHaveLength(1200)
    expect(full.firstErrorIndex).toBe(100)
  })

  it('exactly 500 lines is not truncated', () => {
    expect(prepareLog(long(500), false).truncated).toBe(false)
  })
})

describe('errorWindow', () => {
  const lines = Array.from({ length: 200 }, (_, i) => (i === 100 ? 'Error: boom' : `line ${i}`))

  it('is 30 lines before and after the first error', () => {
    const window = errorWindow(lines)
    expect(window).toHaveLength(WINDOW_LINES)
    expect(window[0]).toBe('line 70')
    expect(window[30]).toBe('Error: boom')
    expect(window.at(-1)).toBe('line 129')
  })

  it('keeps its size when the error is near either end', () => {
    const quiet = Array.from({ length: 200 }, (_, i) => `line ${i}`)
    const early = ['Error: first', ...quiet.slice(1)]
    expect(errorWindow(early)).toHaveLength(WINDOW_LINES)
    expect(errorWindow(early)[0]).toBe('Error: first')
    const late = [...quiet.slice(0, 199), 'Error: last']
    expect(errorWindow(late)).toHaveLength(WINDOW_LINES)
    expect(errorWindow(late).at(-1)).toBe('Error: last')
  })

  it('is the last 60 lines when nothing reads as an error', () => {
    const quiet = Array.from({ length: 200 }, (_, i) => `line ${i}`)
    const window = errorWindow(quiet)
    expect(window).toHaveLength(WINDOW_LINES)
    expect(window[0]).toBe('line 140')
  })

  it('is the whole log when it is short', () => {
    expect(errorWindow(['a', 'Error: b'])).toEqual(['a', 'Error: b'])
  })
})
