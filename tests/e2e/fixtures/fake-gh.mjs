#!/usr/bin/env node
// Stand-in for `gh`, named by HARNESS_GH_BIN. Scenario folders: tests/e2e/fixtures/gh-scenarios/<name>.
// How scenarios, switching state between calls and FAKE_GH_LOG work: see fake-forge-core.mjs.
import { runFake } from './fake-forge-core.mjs'

runFake('gh', process.argv.slice(2))
