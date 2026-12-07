import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { vi } from 'vitest'
import type { Mock } from 'vitest'
import { createForgeCli } from '../../../src/main/forge/forge-cli'
import type {
  ForgeCli,
  ForgeExecFn,
  ForgeExecOptions,
  ForgeExecResult
} from '../../../src/main/forge/forge-cli'

/** The recorded CLI output of spike F1 and F2 (`tests/fixtures/forge/<cli>@<version>/`). */
const FOLDERS = {
  gh: resolve('tests/fixtures/forge/gh@2.83.1'),
  glab: resolve('tests/fixtures/forge/glab@1.92.1')
}

export function fixture(cli: keyof typeof FOLDERS, name: string): string {
  return readFileSync(resolve(FOLDERS[cli], name), 'utf8')
}

export interface ExecCall {
  file: string
  args: string[]
  options: ForgeExecOptions
}

export type Answer = Partial<ForgeExecResult> | undefined

/**
 * A process runner that never starts a process: `answer` maps the argument list to what the CLI printed
 * (anything it does not know is a failure of the test). Nothing real can run through it.
 */
export function scriptedExec(answer: (args: string[], call: ExecCall) => Answer): {
  exec: ForgeExecFn
  calls: ExecCall[]
} {
  const calls: ExecCall[] = []
  const exec: ForgeExecFn = (file, args, options) => {
    const call = { file, args, options }
    calls.push(call)
    const out = answer(args, call)
    if (out === undefined) throw new Error(`unscripted forge call: ${args.join(' ')}`)
    return Promise.resolve({
      stdout: '',
      stderr: '',
      exitCode: 0,
      timedOut: false,
      truncated: false,
      ...out
    })
  }
  return { exec, calls }
}

type LogFn = (message: string, ...rest: unknown[]) => void

export interface TestCli {
  cli: ForgeCli
  log: { debug: Mock<LogFn>; warn: Mock<LogFn> }
}

/** A runner for a test: the fakes are "named" (so it is enabled) but the injected `exec` answers. */
export function testCli(exec: ForgeExecFn, env: NodeJS.ProcessEnv = {}): TestCli {
  const log = { debug: vi.fn<LogFn>(), warn: vi.fn<LogFn>() }
  const cli = createForgeCli({
    exec,
    env: { HARNESS_GH_BIN: '/fake/gh', HARNESS_GLAB_BIN: '/fake/glab', ...env },
    isPackaged: false,
    resolvePath: () => Promise.resolve('/resolved/bin:/usr/bin'),
    log
  })
  return { cli, log }
}
