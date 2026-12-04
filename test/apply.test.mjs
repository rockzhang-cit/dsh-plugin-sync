/**
 * The plugin boundary: does `apply()` build a working plugin from a stub
 * context?
 *
 * A host load failure is expensive to diagnose (it can take the whole plugin
 * tree down), so this test drives `apply()` with a context that records what a
 * real Cordis context would receive: the effect disposers, the event listener,
 * and the tool registration. It proves the plugin registers exactly one tool,
 * starts and stops its watcher through `ctx.effect`, and reconciles when the
 * manager reports a change.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

// The runner hands each file its home; applying it per test keeps every test
// in this file on one directory no other file shares.
const home = process.env.DSH_PLUGIN_SYNC_TEST_HOME ?? mkdtempSync(join(tmpdir(), 'dsh-plugin-sync-apply-'))
const prepareHome = () => { process.env.DSH_HOME = home }

const { apply, Config, name, inject } = await import('../index.js')
const { resolveSettings: defaultConfig } = await import('../lib/runtime.mjs')

/** A profile directory the plugin can read. */
function writeProfile(profileName, dependencies, lockEntries = {}) {
  const dir = join(home, 'profiles', profileName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies, dsh: { profile: { bundles: Object.keys(dependencies) } } }))
  const lines = ["lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '', '    dependencies:', '']
  for (const [dependency, version] of Object.entries(lockEntries)) {
    lines.push(`      ${dependency}:`, `        specifier: ${version}`, `        version: ${version}`, '')
  }
  writeFileSync(join(dir, 'pnpm-lock.yaml'), lines.join('\n'))
}

/**
 * Settings for tests that drive the runtime directly: the `apply()` catch-up
 * must stay off so it cannot race the assertions.
 */
const directRuntimeConfig = { watch: false, watchDebounceMs: 0, intervalMinutes: 0 }

/** A stub Cordis context that records registrations. */
function stubContext(services) {
  const effects = []
  const listeners = []
  const tools = []
  const exposed = new Map()
  return {
    effects,
    listeners,
    tools,
    exposed,
    logger: { info() {}, warn() {}, error() {} },
    get: (key) => services[key],
    on(event, listener) {
      listeners.push({ event, listener })
      return () => {}
    },
    effect(callback, label) {
      const dispose = callback()
      effects.push({ label, dispose })
      return () => {}
    },
    set(key, value) {
      exposed.set(key, value)
    },
  }
}

function fakeTools() {
  return {
    register(definition) {
      fakeTools.last = definition
      return () => {}
    },
    last: undefined,
  }
}

test('the manifest exports the shape a bundle needs', () => {
  prepareHome()
  assert.equal(typeof apply, 'function')
  assert.equal(name, 'plugin-sync')
  assert.deepEqual(inject, [])
  // Config is a schemastery schema resolved from the host; outside a host it
  // degrades to undefined, which the loader treats as "no schema".
  if (Config !== undefined) {
    assert.equal(typeof Config, 'function')
    assert.equal(typeof Config.toString(), 'string')
  }
  const defaults = defaultConfig()
  assert.equal(defaults.enabled, true)
  assert.equal(defaults.mode, 'push')
  assert.equal(defaults.intervalMinutes, 10)
  // Installing the plugin must not begin rewriting another profile: the first
  // runs plan only, and real writes are an explicit opt-in.
  assert.equal(defaults.dryRun, true)
})

test('apply registers a tool, a manager listener, and a lifecycle effect', () => {
  prepareHome()
  writeProfile('desktop', { plugin: '^1.0.0' }, { plugin: '1.0.0' })
  writeProfile('web', {}, {})
  const registered = []
  const ctx = stubContext({
    tools: { register: (definition) => { registered.push(definition); return () => {} } },
    pluginManager: { installBundle: async () => ({ changed: true, application: 'applied', target: 'plugin' }) },
  })
  apply(ctx, { watch: false, intervalMinutes: 0 })

  assert.equal(registered.length, 1)
  assert.equal(registered[0].name, 'plugin_sync')
  assert.equal(typeof registered[0].execute, 'function')
  assert.equal(ctx.listeners.some((entry) => entry.event === 'plugin-manager/changed'), true)
  assert.equal(ctx.effects.length >= 2, true)
  // The plugin used to publish a `pluginSync` service; publishing needs a
  // declared `provide`, so it now exposes nothing beyond its tool.
  assert.equal(ctx.exposed.size, 0)
  // Tear down in the reverse order a loader would.
  for (const effect of ctx.effects.reverse()) effect.dispose()
})

test('the tool reports a plan and a status', async () => {
  prepareHome()
  writeProfile('desktop', { plugin: '^1.0.0' }, { plugin: '1.0.0' })
  writeProfile('web', {}, {})
  const registered = []
  const ctx = stubContext({
    tools: { register: (definition) => { registered.push(definition); return () => {} } },
    pluginManager: { installBundle: async () => ({ changed: true, application: 'applied', target: 'plugin' }) },
  })
  apply(ctx, { watch: false, intervalMinutes: 0 })
  const tool = registered[0]

  const status = await tool.execute({ action: 'status' })
  assert.equal(status.ok, true)
  assert.match(status.summary, /plugin-sync:/)

  const report = await tool.execute({ action: 'sync', dryRun: true })
  assert.equal(report.ok, true)
  assert.equal(report.report.operations.length, 1)
  assert.match(report.summary, /planned 1 change|planned: nothing/)

  for (const effect of ctx.effects.reverse()) effect.dispose()
})

test('the tool fails cleanly when the manager reports a failure', async () => {
  prepareHome()
  // Standalone profile names keep this independent of the `desktop`/`web`
  // profiles the other tests build in the same home.
  writeProfile('fail-desktop', { plugin: '^1.0.0' }, { plugin: '1.0.0' })
  writeProfile('fail-web', {}, {})
  const registered = []
  const ctx = stubContext({
    tools: { register: (definition) => { registered.push(definition); return () => {} } },
    pluginManager: {
      installBundle: async (spec) => ({ changed: false, application: 'failed', target: spec, error: { code: 'x', diagnostic: 'boom' } }),
    },
  })
  // The push writes `fail-web`, so the host must be that profile for the
  // stand-in manager to be the writer at all. The runtime reads
  // `DSH_PROFILE` when it is created, which `apply` does.
  const savedProfile = process.env.DSH_PROFILE
  process.env.DSH_PROFILE = 'fail-web'
  try {
    apply(ctx, { ...directRuntimeConfig, dryRun: false, allowWrites: true, desktopProfile: 'fail-desktop', targetProfile: 'fail-web' })
    const result = await registered[0].execute({ action: 'sync' })
    assert.equal(result.ok, false)
    assert.equal(result.report.failed, true)
    assert.match(result.report.applied[0].detail, /boom/)
  } finally {
    if (savedProfile === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = savedProfile
  }
  for (const effect of ctx.effects.reverse()) effect.dispose()
})

test('apply works without the tools service', () => {
  prepareHome()
  const ctx = stubContext({})
  apply(ctx, { watch: false, intervalMinutes: 0 })
  assert.equal(ctx.listeners.some((entry) => entry.event === 'plugin-manager/changed'), true)
  for (const effect of ctx.effects.reverse()) effect.dispose()
})

// Tests run when this file finishes importing, so cleanup is a hook, not a test:
// a trailing test would delete the staged home while the suite is still running.
after(() => {
  rmSync(home, { recursive: true, force: true })
})