/**
 * The runtime against a throwaway `DSH_HOME`.
 *
 * These tests exercise the parts a pure planner cannot: reading real profile
 * directories, taking and releasing the cross-host lock, applying operations
 * through a stand-in plugin manager, and recording an audit line. The fake
 * manager is the point — it records the exact `installBundle` specs the plugin
 * would pass to the real one, so a regression in the install argument shows up
 * here instead of in a profile.
 *
 * The tests set `DSH_HOME` to a temporary directory before importing the
 * runtime, which reads the environment when a runtime is created rather than
 * when the module loads.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

// The runner hands each file its home; applying it per test keeps every test
// in this file on one directory no other file shares.
const home = process.env.DSH_PLUGIN_SYNC_TEST_HOME ?? mkdtempSync(join(tmpdir(), 'dsh-plugin-sync-test-'))
const prepareHome = () => {
  process.env.DSH_HOME = home
  // The runtime writes the *running* profile through the plugin manager and any
  // other profile through the CLI, so these tests stand in for a desktop host.
  process.env.DSH_PROFILE = 'desktop'
}

const { createRuntime, profileLocations, readProfile } = await import('../lib/runtime.mjs')

/** Write a profile directory with a manifest and a lockfile. */
function writeProfile(name, dependencies, bundles, lockEntries = {}) {
  const dir = join(home, 'profiles', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `dsh-profile-${name}`, dependencies, dsh: { profile: { bundles } } }, undefined, 2))
  const lines = ["lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '']
  if (Object.keys(dependencies).length > 0) {
    lines.push('    dependencies:', '')
    for (const [dependency, specifier] of Object.entries(dependencies)) {
      const version = lockEntries[dependency] ?? specifier.replace(/^[\^~]/, '')
      lines.push(`      ${dependency}:`, `        specifier: ${specifier}`, `        version: ${version}`, '')
    }
  }
  lines.push('packages:', '')
  writeFileSync(join(dir, 'pnpm-lock.yaml'), lines.join('\n'))
}

/** A plugin manager that records calls and reports success. */
function fakeManager() {
  const calls = []
  return {
    calls,
    async installBundle(spec, options) {
      calls.push({ method: 'installBundle', spec, options })
      return { changed: true, application: 'applied', stage: 'install', target: spec }
    },
    async setBundleEnabled(name, enabled) {
      calls.push({ method: 'setBundleEnabled', name, enabled })
      return { changed: true, application: 'applied', stage: 'enable', target: name }
    },
  }
}

function runtimeFor(manager, overrides = {}) {
  const { hostProfile, ...config } = overrides
  const savedProfile = process.env.DSH_PROFILE
  // `hostProfile` names the profile the stand-in manager is allowed to write,
  // because the real manager only ever mutates the profile its host runs.
  process.env.DSH_PROFILE = hostProfile ?? 'desktop'
  const runtime = createRuntime({
    // These tests exercise the write path, which is off by default; each one
    // opts back into a real run and the dry-run test overrides it again.
    config: { intervalMinutes: 0, watch: false, dryRun: false, allowWrites: true, ...config },
    ctx: { get: (key) => (key === 'pluginManager' ? manager : undefined) },
    id: `test-${process.pid}`,
    log: () => {},
  })
  if (savedProfile !== undefined) process.env.DSH_PROFILE = savedProfile
  return runtime
}

test('locations and profile reads point into the temporary home', () => {
  prepareHome()
  const locations = profileLocations()
  assert.equal(locations.home, home)
  assert.equal(locations.profiles, join(home, 'profiles'))
  writeProfile('desktop', { plugin: '^1.2.0' }, ['plugin'], { plugin: '1.2.3' })
  const read = readProfile(locations.profiles, 'desktop')
  assert.equal(read.manifestError, undefined)
  assert.equal(read.state.installed.get('plugin'), '1.2.3')
  assert.equal(read.state.dependencies.get('plugin'), '^1.2.0')
})

test('a push installs the desktop plugin into the target at the locked version', async () => {
  prepareHome()
  writeProfile('desktop', { alpha: '^2.0.0' }, ['alpha'], { alpha: '2.0.4' })
  writeProfile('web', {}, [])
  const manager = fakeManager()
  // The fake manager stands in for the real one, which owns the running
  // profile only — so the host here must be the push destination.
  const runtime = runtimeFor(manager, { hostProfile: 'web' })
  const report = await runtime.sync({ reason: 'test' })
  assert.equal(report.ran, true)
  assert.equal(report.failed, false)
  assert.equal(manager.calls.length, 1)
  assert.equal(manager.calls[0].spec, 'alpha@2.0.4')
  assert.equal(manager.calls[0].options.enabled, true)
})

test('a second run finds nothing to do once the profiles agree', async () => {
  prepareHome()
  const manager = fakeManager()
  const runtime = runtimeFor(manager)
  // The fake manager does not write the profile, so pre-write the agreement
  // the real one would produce: same concrete version on both sides.
  writeProfile('web', { alpha: '^2.0.0' }, ['alpha'], { alpha: '2.0.4' })
  const report = await runtime.sync({ reason: 'test' })
  assert.equal(report.operations.length, 0)
  assert.equal(manager.calls.length, 0)
})

test('a disabled plugin reports and does not act', async () => {
  prepareHome()
  writeProfile('desktop', { beta: '^1.0.0' }, ['beta'], { beta: '1.0.1' })
  writeProfile('web', {}, [])
  const manager = fakeManager()
  const runtime = runtimeFor(manager, { enabled: false })
  const report = await runtime.sync({ reason: 'test' })
  assert.equal(report.ran, false)
  assert.equal(report.reason, 'disabled')
  assert.equal(manager.calls.length, 0)
})

test('dry run plans without calling the manager', async () => {
  prepareHome()
  writeProfile('desktop', { gamma: '^1.0.0' }, ['gamma'], { gamma: '1.0.0' })
  writeProfile('web', {}, [])
  const manager = fakeManager()
  const runtime = runtimeFor(manager)
  const report = await runtime.sync({ reason: 'test', dryRun: true })
  assert.equal(report.ran, true)
  assert.equal(report.dryRun, true)
  assert.equal(report.operations.length, 1)
  assert.equal(manager.calls.length, 0)
})

test('writes require both switches, so a stale config cannot write', async () => {
  prepareHome()
  writeProfile('desktop', { zeta: '^1.0.0' }, ['zeta'], { zeta: '1.0.0' })
  writeProfile('web', {}, [])
  const manager = fakeManager()
  // dryRun off but allowWrites left at its default: still a plan.
  const runtime = runtimeFor(manager, { allowWrites: false })
  const report = await runtime.sync({ reason: 'test' })
  assert.equal(report.dryRun, true)
  assert.equal(report.operations.length, 1)
  assert.equal(manager.calls.length, 0)
})

test('a manager failure stops the run and reports it', async () => {
  prepareHome()
  writeProfile('desktop', { delta: '^1.0.0', epsilon: '^1.0.0' }, ['delta', 'epsilon'], { delta: '1.0.0', epsilon: '1.0.0' })
  writeProfile('web', {}, [])
  const manager = {
    calls: [],
    async installBundle(spec) {
      manager.calls.push(spec)
      return { changed: false, application: 'failed', stage: 'install', target: spec, error: { code: 'network', diagnostic: 'registry unreachable' } }
    },
    async setBundleEnabled() { throw new Error('not expected') },
  }
  const runtime = runtimeFor(manager, { hostProfile: 'web' })
  const report = await runtime.sync({ reason: 'test' })
  assert.equal(report.failed, true)
  // One failure breaks the loop: the second operation is never attempted.
  assert.equal(manager.calls.length, 1)
  assert.match(report.applied[0].detail, /registry unreachable/)
})

test('a lock held by this process blocks a concurrent run', async () => {
  prepareHome()
  writeProfile('desktop', { zeta: '^1.0.0' }, ['zeta'], { zeta: '1.0.0' })
  writeProfile('web', {}, [])
  const lockDir = join(home, 'plugin-sync')
  mkdirSync(lockDir, { recursive: true })
  writeFileSync(join(lockDir, 'sync.lock'), JSON.stringify({ pid: process.pid, id: 'other', at: new Date().toISOString() }))
  const manager = fakeManager()
  const runtime = runtimeFor(manager)
  const report = await runtime.sync({ reason: 'test' })
  assert.equal(report.ran, false)
  assert.equal(report.reason, 'busy')
  assert.equal(manager.calls.length, 0)
})

test('a stale lock is reclaimed', async () => {
  prepareHome()
  writeProfile('desktop', { eta: '^1.0.0' }, ['eta'], { eta: '1.0.0' })
  writeProfile('web', {}, [])
  const lockDir = join(home, 'plugin-sync')
  mkdirSync(lockDir, { recursive: true })
  // pid 0 is never a live user process, so this reads as a crash leftover.
  writeFileSync(join(lockDir, 'sync.lock'), JSON.stringify({ pid: 0, id: 'dead', at: new Date().toISOString() }))
  const manager = fakeManager()
  const runtime = runtimeFor(manager, { hostProfile: 'web' })
  const report = await runtime.sync({ reason: 'test' })
  assert.equal(report.ran, true)
  assert.equal(manager.calls.length, 1)
  // The lock the run took is released when it finishes.
  assert.equal(existsSync(join(lockDir, 'sync.lock')), false)
})

test('every run is recorded in the audit log', async () => {
  prepareHome()
  writeProfile('desktop', {}, [])
  writeProfile('web', {}, [])
  const runtime = runtimeFor(fakeManager())
  await runtime.sync({ reason: 'test', dryRun: true })
  const logPath = join(home, 'plugin-sync', 'sync.log')
  assert.equal(existsSync(logPath), true)
  const entries = readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  const last = entries.at(-1)
  assert.equal(last.event, 'sync')
  assert.equal(last.reason, 'test')
  assert.equal(last.dryRun, true)
})

test('an unreadable profile skips the run instead of guessing', async () => {
  prepareHome()
  const dir = join(home, 'profiles', 'web')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), '{ this is not json')
  const manager = fakeManager()
  const runtime = runtimeFor(manager)
  const report = await runtime.sync({ reason: 'test' })
  assert.equal(report.ran, false)
  assert.equal(report.reason, 'unreadable-profile')
  assert.equal(manager.calls.length, 0)
})

test('status reports the last run', async () => {
  prepareHome()
  writeProfile('web', {}, [])
  const runtime = runtimeFor(fakeManager())
  await runtime.sync({ reason: 'status-test', dryRun: true })
  const status = runtime.status()
  assert.equal(status.lastRun.reason, 'status-test')
  assert.equal(status.mode, 'push')
  assert.equal(status.targetProfile, 'web')
})

test('a push from a desktop host writes the web profile through the CLI', async () => {
  // The manager only ever mutates the profile its host runs: asking it to
  // install a package this profile already has answers `already-installed`,
  // which is precisely the state a sync is in on the reference side. So a
  // cross-profile write must go through `dsh plugin --profile <name>`.
  prepareHome()
  writeProfile('desktop', { theta: '^1.0.0' }, ['theta'], { theta: '1.0.0' })
  writeProfile('web', {}, [])
  const manager = fakeManager()
  const savedInstall = process.env.DSH_INSTALL_DIR
  delete process.env.DSH_INSTALL_DIR
  try {
    const report = await runtimeFor(manager).sync({ reason: 'test' })
    assert.equal(report.failed, true)
    assert.equal(report.applied[0].error.code, 'cli-missing')
    // The refusal came before the manager was touched.
    assert.equal(manager.calls.length, 0)
  } finally {
    if (savedInstall !== undefined) process.env.DSH_INSTALL_DIR = savedInstall
  }
})

test('a push into the running profile still goes through the manager', async () => {
  prepareHome()
  writeProfile('desktop', { kappa: '^1.0.0' }, ['kappa'], { kappa: '1.0.0' })
  writeProfile('web', {}, [])
  const manager = fakeManager()
  // The host runs web, so the push destination is the profile the manager owns
  // and no CLI is needed.
  const report = await runtimeFor(manager, { hostProfile: 'web' }).sync({ reason: 'test' })
  assert.equal(report.failed, false)
  assert.deepEqual(manager.calls.map((call) => call.spec), ['kappa@1.0.0'])
})

// Tests run when this file finishes importing, so cleanup is a hook, not a test:
// a trailing test would delete the staged home while the suite is still running.
after(() => {
  rmSync(home, { recursive: true, force: true })
})