#!/usr/bin/env node
// Stand-in for `glab`, named by HARNESS_GLAB_BIN. Scenario folders: tests/e2e/fixtures/glab-scenarios/<name>.
// How scenarios, switching state between calls and FAKE_GLAB_LOG work: see fake-forge-core.mjs.
import { runFake } from './fake-forge-core.mjs'

runFake('glab', process.argv.slice(2))
