// Shared body of fake-gh.mjs and fake-glab.mjs: a stand-in for the user's `gh` / `glab`, used by e2e and unit
// tests (spec 017). No network and no real sign-in is ever touched.
//
// A scenario is a folder named by FAKE_GH_SCENARIO / FAKE_GLAB_SCENARIO (those variables reach the fake because
// Arc passes `FAKE_GH_*` / `FAKE_GLAB_*` through when HARNESS_GH_BIN / HARNESS_GLAB_BIN names a fake). The folder
// holds `scenario.json`, read again on EVERY call, so a test switches state between calls by rewriting that file
// (copy the folder to a temp directory first; scenarios in the repository stay as they are):
//
//   {
//     "auth": "signed-in" | "signed-out" | "offline",   // what `auth status`, `api user` and every other call say
//     "routes": [
//       { "argv": ["pr", "list", "--repo", "*", "--head", "*", "--json", "*"],   // first match wins
//         "stdout": "pr-list.json",   // optional: a file in the folder, written to stdout
//         "stderr": "oops.txt",       // optional: a file in the folder, written to stderr
//         "exit": 0,                  // optional, default 0
//         "stdin": true,              // optional: read standard input (the body of `gh pr create --body-file -`)
//         "create": {                 // optional: answer like a successful create, with the next request number
//           "url": "https://github.com/{repo}/pull/{n}",   // {repo} is the value of --repo, {n} the number
//           "first": 412 },           // the first number; the next one is kept in `.next-number` in the folder
//       "then": "after.json" }        // optional: after answering, `after.json` of the folder becomes `scenario.json`
//                                     // (a rerun that starts the checks again flips the state the next read sees)
//     ]
//   }
//
// `argv` is the argument list after the binary. A token `*` matches any one argument, a token ending in `*`
// matches by prefix (`projects/*`; a `*` inside a token matches any run of characters), and a last token `**` matches the rest. With `auth` other than `signed-in`,
// only `auth status` is answered by the fake itself and every other call fails the way the real CLI does
// (signed out: exit 4 for gh, `Unauthenticated.` for glab; offline: a transport error), before any route.
// A call no route covers exits 2 and says so on stderr.
//
// FAKE_GH_LOG / FAKE_GLAB_LOG: a file each call appends one JSON line to: {"argv":[...],"exit":N}, for
// assertions on what Arc ran. A route with "stdin" adds "stdin": the text it received.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const TEXTS = {
  gh: {
    id: 'FAKE_GH',
    'signed-in': {
      status: {
        exit: 0,
        stdout:
          'github.com\n  ✓ Logged in to github.com account fake-user (keyring)\n  - Active account: true\n'
      },
      user: '{"login":"fake-user"}\n'
    },
    'signed-out': {
      status: {
        exit: 1,
        stderr: 'You are not logged into any GitHub hosts. To log in, run: gh auth login\n'
      },
      other: {
        exit: 4,
        stderr:
          'To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.\n'
      }
    },
    offline: {
      status: {
        exit: 1,
        stderr:
          'github.com\n  X Failed to log in to github.com account fake-user (keyring)\n  - The token in keyring is invalid.\n'
      },
      other: {
        exit: 1,
        stderr:
          'Post "https://api.github.com/graphql": proxyconnect tcp: dial tcp 127.0.0.1:9: connect: connection refused\n'
      }
    }
  },
  glab: {
    id: 'FAKE_GLAB',
    'signed-in': {
      status: {
        exit: 0,
        stderr:
          'gitlab.com\n  ✓ Logged in to gitlab.com as fake-user (/fake/config.yml)\n  ✓ Token found: **************************\n'
      },
      user: '{"username":"fake-user"}\n'
    },
    'signed-out': {
      status: {
        exit: 1,
        stderr:
          'gitlab.com\n  x gitlab.com: API call failed: GET https://gitlab.com/api/v4/user: 401 {message: 401 Unauthorized}\n  ! No token found (checked config file, keyring, and environment variables).\n'
      },
      other: { exit: 1, stderr: '\n   ERROR  \n\n  Unauthenticated.\n' }
    },
    offline: {
      status: {
        exit: 1,
        stderr:
          'gitlab.com\n  x gitlab.com: API call failed: Get "https://gitlab.com/api/v4/user": proxyconnect tcp: dial tcp 127.0.0.1:9: connect: connection refused\n  ✓ Token found: **************************\n'
      },
      other: {
        exit: 1,
        stderr:
          '\n   ERROR  \n\n  Get "https://gitlab.com/api/v4/user": proxyconnect tcp: dial tcp 127.0.0.1:9: connect: connection refused.\n'
      }
    }
  }
}

function matches(pattern, argv) {
  for (let i = 0; i < pattern.length; i++) {
    const token = pattern[i]
    if (token === '**' && i === pattern.length - 1) return argv.length >= i
    const arg = argv[i]
    if (arg === undefined) return false
    if (token === '*') continue
    if (token.includes('*')) {
      // A `*` inside a token matches any run of characters (`projects/*/pipelines/*/jobs*`).
      const glob = new RegExp(
        `^${token
          .split('*')
          .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
          .join('.*')}$`
      )
      if (!glob.test(arg)) return false
    } else if (token !== arg) return false
  }
  return pattern.length === argv.length
}

export function runFake(cli, argv) {
  const { id, ...modes } = TEXTS[cli]
  const dir = process.env[`${id}_SCENARIO`]
  const log = process.env[`${id}_LOG`]
  const finish = (exit, stdout = '', stderr = '', extra = {}) => {
    if (log) appendFileSync(log, JSON.stringify({ argv, exit, ...extra }) + '\n')
    process.stdout.write(stdout)
    process.stderr.write(stderr)
    process.exit(exit)
  }
  if (!dir) return finish(2, '', `fake-${cli}: ${id}_SCENARIO is not set\n`)
  const scenario = JSON.parse(readFileSync(join(dir, 'scenario.json'), 'utf8'))
  const auth = scenario.auth ?? 'signed-in'
  const mode = modes[auth]
  if (!mode) return finish(2, '', `fake-${cli}: unknown auth "${auth}"\n`)
  const isStatus = argv[0] === 'auth' && argv[1] === 'status'
  if (isStatus) return finish(mode.status.exit, mode.status.stdout ?? '', mode.status.stderr ?? '')
  if (auth !== 'signed-in') return finish(mode.other.exit, '', mode.other.stderr)
  if (argv[0] === 'api' && argv[1] === 'user') return finish(0, mode.user)
  for (const route of scenario.routes ?? []) {
    if (!matches(route.argv, argv)) continue
    const read = (name) => (name ? readFileSync(join(dir, name), 'utf8') : '')
    const extra = {}
    if (route.stdin) {
      try {
        extra.stdin = readFileSync(0, 'utf8')
      } catch {
        extra.stdin = ''
      }
    }
    if (route.create) {
      const counter = join(dir, '.next-number')
      let n = route.create.first
      try {
        n = Number(readFileSync(counter, 'utf8'))
      } catch {
        // The first create.
      }
      writeFileSync(counter, String(n + 1))
      const repo = argv[argv.indexOf('--repo') + 1] ?? ''
      const url = route.create.url.replace('{repo}', repo).replace('{n}', String(n))
      return finish(0, `${url}\n`, read(route.stderr), extra)
    }
    // The state changes after the answer, so the call that asked sees the old one and the next call the new one.
    if (route.then) writeFileSync(join(dir, 'scenario.json'), read(route.then))
    return finish(route.exit ?? 0, read(route.stdout), read(route.stderr), extra)
  }
  return finish(2, '', `fake-${cli}: no route for ${argv.join(' ')}\n`)
}
