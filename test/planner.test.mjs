/**
 * Planner and semver rules, exercised as pure functions.
 *
 * The point of these tests is the set of refusals: the planner must decline to
 * act when a version is unknown, when a declaration names a local checkout, or
 * when the higher build would break a deliberate pin. A sync that guesses is
 * worse than one that does nothing, so each refusal has a test of its own.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { compareVersions, isExactPin, lockedVersion, parseVersion, satisfies } from '../lib/semver.mjs'
import { readImporterVersions } from '../lib/lockfile.mjs'
import { describeOperation, installSpecOf, planSync, profileState, specKind } from '../lib/planner.mjs'

/** Build a profile snapshot the way the runtime builds one. */
function profile(dependencies, bundles, locked) {
  const manifest = {
    dependencies,
    dsh: { profile: { bundles } },
  }
  return { manifest, state: profileState(manifest, new Map(Object.entries(locked ?? {}))) }
}

/** Lockfile entries as the runtime reads them: { name: { version, specifier } }. */
function locked(entries) {
  return Object.fromEntries(Object.entries(entries).map(([name, version]) => [name, { version, specifier: `^${version}` }]))
}

test('semver comparison follows section 11 ordering', () => {
  assert.equal(compareVersions(parseVersion('1.2.3'), parseVersion('1.2.3')), 0)
  assert.ok(compareVersions(parseVersion('1.10.0'), parseVersion('1.9.9')) > 0)
  assert.ok(compareVersions(parseVersion('1.0.0-beta.2'), parseVersion('1.0.0-beta.11')) < 0)
  assert.ok(compareVersions(parseVersion('1.0.0-rc.1'), parseVersion('1.0.0')) < 0)
  assert.equal(parseVersion('not a version'), undefined)
})

test('range satisfaction covers the forms plugins publish', () => {
  assert.equal(satisfies('1.2.3', '^1.2.0'), true)
  assert.equal(satisfies('2.0.0', '^1.2.0'), false)
  assert.equal(satisfies('1.2.9', '~1.2.3'), true)
  assert.equal(satisfies('1.3.0', '~1.2.3'), false)
  assert.equal(satisfies('0.2.9', '^0.2.3'), true)
  assert.equal(satisfies('0.3.0', '^0.2.3'), false)
  assert.equal(satisfies('3.1.0', '1.x || >=3 <4'), true)
  assert.equal(satisfies('4.0.0', '1.x || >=3 <4'), false)
  // A comparator in front of an x-range narrows it; it must not widen it.
  assert.equal(satisfies('5.0.0', '>=3'), true)
  assert.equal(satisfies('3.1.0', '>=3'), true)
  assert.equal(satisfies('2.9.0', '>=3'), false)
  assert.equal(satisfies('2.9.0', '<3'), true)
  assert.equal(satisfies('2.9.0', '<3.0.0'), true)
  assert.equal(satisfies('1.2.3', '>=1.0.0 <2.0.0'), true)
  // An unreadable range is UNKNOWN, never a silent match.
  assert.equal(satisfies('1.2.3', 'workspace:*'), undefined)
  // A prerelease only satisfies a range that names its own tuple.
  assert.equal(satisfies('1.0.0-rc.1', '^1.0.0'), false)
  assert.equal(satisfies('1.0.0-rc.2', '>=1.0.0-rc.1'), true)
})

test('lockfile versions drop the peer suffix and keep exact pins', () => {
  assert.equal(lockedVersion('0.1.216(@types/node@16.9.1)', '^0.1.216'), '0.1.216')
  assert.equal(lockedVersion(undefined, '1.5.4'), '1.5.4')
  assert.equal(lockedVersion(undefined, '^1.5.4'), undefined)
  assert.equal(isExactPin('1.5.4'), true)
  assert.equal(isExactPin('^1.5.4'), false)
})

test('lockfile reader understands the pnpm v9 importer block', () => {
  const text = [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '',
    '    dependencies:',
    '',
    '      billion-context:',
    '        specifier: ^0.1.216',
    '        version: 0.1.216(@types/node@16.9.1)',
    '',
    '      dsh-better-sidebar:',
    '        specifier: ^0.32.1',
    '        version: 0.32.1',
    '',
    'packages:',
    '',
    '  dsh-better-sidebar@0.32.1: {}',
  ].join('\n')
  const parsed = readImporterVersions(text)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.versions.get('billion-context').version, '0.1.216(@types/node@16.9.1)')
  assert.equal(parsed.versions.get('dsh-better-sidebar').version, '0.32.1')
  assert.equal(readImporterVersions('nothing here').ok, false)
})

test('specKind separates registry names from local links and URLs', () => {
  assert.equal(specKind('^1.2.3'), 'registry')
  assert.equal(specKind('1.2.3'), 'registry')
  assert.equal(specKind('file:../plugin'), 'local')
  assert.equal(specKind('link:../plugin'), 'local')
  assert.equal(specKind('workspace:*'), 'local')
  assert.equal(specKind('github:user/repo'), 'unsupported')
  assert.equal(specKind('https://example.com/p.tgz'), 'unsupported')
})

test('push copies a missing plugin at the source lockfile version', () => {
  const desktop = profile({ 'dsh-context': '^0.87.1' }, ['dsh-context'], locked({ 'dsh-context': '0.87.1' }))
  const target = profile({}, [])
  const plan = planSync({ mode: 'push', desktop, target, targetName: 'web' })
  assert.equal(plan.operations.length, 1)
  const [operation] = plan.operations
  assert.equal(operation.kind, 'absent-on-target')
  assert.equal(operation.installSpec, 'dsh-context@0.87.1')
  assert.match(describeOperation(operation), /install dsh-context@0\.87\.1 into web/)
})

test('pull copies the target side only, and merge copies both', () => {
  const desktop = profile({ alpha: '^1.0.0' }, ['alpha'], locked({ alpha: '1.0.0' }))
  const target = profile({ beta: '^2.0.0' }, ['beta'], locked({ beta: '2.0.0' }))
  assert.equal(planSync({ mode: 'pull', desktop, target, targetName: 'web' }).operations.length, 1)
  assert.equal(planSync({ mode: 'pull', desktop, target, targetName: 'web' }).operations[0].name, 'beta')
  const merged = planSync({ mode: 'merge', desktop, target, targetName: 'web' })
  assert.deepEqual(merged.operations.map((operation) => operation.name).sort(), ['alpha', 'beta'])
})

test('identical installed versions never produce work, even with different ranges', () => {
  const desktop = profile({ plugin: '^1.2.0' }, ['plugin'], locked({ plugin: '1.2.3' }))
  const target = profile({ plugin: '~1.2.3' }, ['plugin'], locked({ plugin: '1.2.3' }))
  assert.equal(planSync({ mode: 'push', desktop, target, targetName: 'web' }).operations.length, 0)
})

test('a version disagreement converges on the higher build', () => {
  const desktop = profile({ plugin: '^1.0.0' }, ['plugin'], locked({ plugin: '1.4.0' }))
  const target = profile({ plugin: '^1.0.0' }, ['plugin'], locked({ plugin: '1.2.0' }))
  const plan = planSync({ mode: 'merge', desktop, target, targetName: 'web' })
  assert.equal(plan.operations.length, 1)
  assert.equal(plan.operations[0].fromVersion, '1.2.0')
  assert.equal(plan.operations[0].toVersion, '1.4.0')
  assert.equal(plan.operations[0].installSpec, 'plugin@1.4.0')
})

test('newer-wins refuses to break a deliberate pin', () => {
  const desktop = profile({ plugin: '0.2.0' }, ['plugin'], locked({ plugin: '0.2.0' }))
  const target = profile({ plugin: '~0.1.0' }, ['plugin'], locked({ plugin: '0.1.9' }))
  const plan = planSync({ mode: 'merge', desktop, target, targetName: 'web', versionRule: 'newer-wins' })
  assert.equal(plan.operations.length, 0)
  assert.equal(plan.skipped[0].reason, 'version-pin')
})

test('a local link never travels to the other profile', () => {
  const desktop = profile({ local: 'file:../local' }, ['local'])
  const target = profile({}, [])
  const plan = planSync({ mode: 'push', desktop, target, targetName: 'web' })
  assert.equal(plan.operations.length, 0)
  assert.equal(plan.skipped[0].reason, 'local-spec')
})

test('an unreadable version is skipped instead of guessed', () => {
  const desktop = profile({ plugin: '^1.0.0' }, ['plugin'], {})
  const target = profile({ plugin: '^1.0.0' }, ['plugin'], {})
  const plan = planSync({ mode: 'merge', desktop, target, targetName: 'web' })
  assert.equal(plan.operations.length, 0)
  assert.equal(plan.skipped[0].reason, 'unknown-version')
})

test('shipped bundles are excluded from every mode', () => {
  const desktop = profile({ 'dsh-better-sidebar': '^0.32.1' }, ['dsh-better-sidebar'])
  const target = profile({}, [])
  const plan = planSync({
    mode: 'merge',
    desktop,
    target,
    targetName: 'web',
    excludedBundles: ['dsh-better-sidebar'],
  })
  assert.equal(plan.operations.length, 0)
  assert.equal(plan.considered, 0)
})

test('installSpecOf prefers the locked version over the declared range', () => {
  const state = profile({ plugin: '^1.0.0' }, ['plugin'], locked({ plugin: '1.4.2' })).state
  assert.equal(installSpecOf(state, 'plugin', '^1.0.0'), 'plugin@1.4.2')
  assert.equal(installSpecOf(state, 'plugin', '2.0.0'), 'plugin@2.0.0')
  assert.equal(installSpecOf(profile({ plugin: '^1.0.0' }, ['plugin']).state, 'plugin', '^1.0.0'), 'plugin@^1.0.0')
})