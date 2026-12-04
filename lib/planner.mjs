/**
 * The plugin-sync planner: a pure function from two profile snapshots to the
 * list of operations that would reconcile them.
 *
 * The planner never touches the filesystem, a process, or the plugin manager.
 * Every decision about *what* should change lives here; `index.js` only does
 * I/O and the plugin-manager calls. That split keeps the interesting part
 * testable with plain objects, which is how it is exercised during
 * development (see `test/planner.test.mjs`).
 *
 * Reconciliation rules, in the order the planner applies them:
 *
 * 1. **Only user-added plugins are considered.** Bundles the installation
 *    itself provides (`@deepseek-ai/dsh-base`, `@deepseek-ai/dsh-web-app`,
 *    `@deepseek-ai/dsh-experimental-plugin-market-bundle`, …) are filtered out
 *    by `excludedBundles`, so a profile difference the installation owns is
 *    never "corrected".
 * 2. **A plugin present on one side and absent on the other is copied.**
 * 3. **A plugin installed on both sides at the same concrete version changes
 *    nothing**, even when the two ranges differ (`^1.2.3` vs `~1.2.3` is not a
 *    disagreement). Comparing concrete versions is what stops the two hosts
 *    from rewriting each other's ranges forever.
 * 4. **A plugin installed at different versions converges on the higher one**
 *    when the rule allows it: `lower-wins` always, `newer-wins` only when the
 *    higher version also satisfies the lower side's own range (so a deliberate
 *    `0.1.x` pin is not silently replaced by `0.2.0`).
 *    The operation is a "raise the lower side" move, never a "copy the desktop",
 *    so a plugin the user upgraded in the web profile flows back into desktop.
 *    Only one direction moves: the profile holding the higher build is the
 *    source, so the two sides can never swap versions forever.
 *    Consequence worth knowing: a deliberately pinned profile on the *lower*
 *    build does not hold — the pin is a range, not a lock.
 * 5. **A local link never moves.** A `file:`/`link:`/workspace declaration
 *    names a path that means nothing in the other profile, so the planner
 *    reports it as skipped instead of copying or replacing it.
 * 6. **An unreadable spec is skipped, not replaced.** Registry names with an
 *    exact or range spec are handled; git/tarball URL specs are reported as
 *    skipped everywhere except when copying the source profile's bytes.
 * 7. **Global disable switch wins.** With `enabled: false` the planner still
 *    reports what it would do, marked as not applied.
 *
 * @module dsh-plugin-sync/planner
 */

import { compareVersions, isExactPin, lockedVersion, parseVersion, satisfies } from './semver.mjs'

/** A dependency spec that names a local path rather than a registry version. */
const LOCAL_SPEC_RE = /^(file|link|workspace|portal):/i
/** A dependency spec that names something other than an npm registry package. */
const NON_REGISTRY_SPEC_RE = /^(git\+|git:|github:|gitlab:|bitbucket:|https?:|ssh:|\.{1,2}[\\/]|[A-Za-z]:[\\/]|\/)/i

/**
 * Normalise a profile manifest plus its lockfile into what the planner needs.
 * @param {unknown} manifest parsed `package.json`.
 * @param {Map<string, { specifier?: string, version?: string }>} [locked] lockfile importer entries.
 * @returns {{ dependencies: Map<string, string>, declared: Set<string>, bundles: string[], unselected: Set<string>, installed: Map<string, string> }}
 */
export function profileState(manifest, locked = new Map()) {
  const record = (manifest !== null && typeof manifest === 'object') ? manifest : {}
  const dependencies = new Map()
  const source = (record.dependencies !== null && typeof record.dependencies === 'object') ? record.dependencies : {}
  for (const [name, spec] of Object.entries(source)) {
    if (typeof spec === 'string') dependencies.set(name, spec)
  }
  const profile = (record.dsh !== null && typeof record.dsh === 'object' && record.dsh.profile !== null && typeof record.dsh.profile === 'object')
    ? record.dsh.profile
    : {}
  const declared = Array.isArray(profile.bundles) ? profile.bundles.filter((name) => typeof name === 'string') : []
  const bundles = declared
  const unselected = new Set(Array.isArray(profile.unselectedBundles) ? profile.unselectedBundles.filter((name) => typeof name === 'string') : [])
  /** @type {Map<string, string>} */
  const installed = new Map()
  for (const [name, entry] of locked instanceof Map ? locked : new Map()) {
    const version = lockedVersion(entry.version, entry.specifier)
    if (version !== undefined) installed.set(name, version)
  }
  return { dependencies, declared: new Set(declared), bundles, unselected, installed }
}

/** Classify a dependency spec. */
export function specKind(spec) {
  if (typeof spec !== 'string') return 'unsupported'
  if (LOCAL_SPEC_RE.test(spec)) return 'local'
  if (NON_REGISTRY_SPEC_RE.test(spec)) return 'unsupported'
  return 'registry'
}

/** The exact version to install for one side: the lockfile's truth when it has one. */
function versionOf(state, name) {
  const lockedVersionText = state.installed.get(name)
  if (lockedVersionText !== undefined) return parseVersion(lockedVersionText)
  const spec = state.dependencies.get(name)
  const pinned = lockedVersion(undefined, spec)
  return pinned === undefined ? undefined : parseVersion(pinned)
}

/**
 * Whether a bundle's row was switched off in a profile.
 *
 * `setBundleEnabled(false)` deselects one row of a bundle while leaving the
 * package installed, so the same package can be installed on both sides and
 * live on only one. Treating that as a difference is what lets the plugin
 * mirror which host actually runs it instead of dragging it back on.
 */
function rowDisabled(profile, name) {
  const disabled = profile.manifest?.dsh?.profile?.disabledPlugins
  if (Array.isArray(disabled) && disabled.includes(name)) return true
  return profile.state.unselected.has(name)
}

/**
 * Decide what would reconcile two profiles.
 *
 * @param {object} options
 * @param {string} options.mode `'push'` (desktop → target), `'pull'` (target → desktop) or `'merge'`.
 * @param {{ manifest?: object, state: ReturnType<typeof profileState> }} options.desktop desktop profile snapshot.
 * @param {{ manifest?: object, state: ReturnType<typeof profileState> }} options.target target profile snapshot.
 * @param {string} options.targetName the target profile's name (used for `push`).
 * @param {string[]} [options.excludedBundles] package names never synced.
 * @param {boolean} [options.syncSelection] mirror bundle enablement (`true`) or only dependencies.
 * @param {'lower-wins' | 'newer-wins'} [options.versionRule] which side wins a version disagreement.
 * @param {boolean} [options.enabled] global switch; `false` reports without acting.
 * @returns {{ operations: object[], skipped: object[], considered: number, applied: boolean }}
 */
export function planSync(options) {
  const {
    mode,
    desktop,
    target,
    targetName,
    excludedBundles = [],
    syncSelection = true,
    versionRule = 'lower-wins',
    enabled = true,
  } = options

  const excluded = new Set(excludedBundles)
  const sides = [
    { role: 'desktop', label: 'desktop', state: desktop.state, snapshot: desktop },
    { role: 'target', label: targetName ?? 'web', state: target.state, snapshot: target },
  ]

  const sender = mode === 'push' ? sides[0] : mode === 'pull' ? sides[1] : undefined
  const receiver = mode === 'push' ? sides[1] : mode === 'pull' ? sides[0] : undefined

  const names = new Set()
  for (const side of sides) {
    for (const name of side.state.dependencies.keys()) names.add(name)
    for (const name of side.state.bundles) names.add(name)
  }

  /** @type {object[]} */
  const operations = []
  /** @type {object[]} */
  const skipped = []
  let considered = 0

  for (const name of [...names].sort()) {
    if (excluded.has(name)) continue
    const left = sides[0]
    const right = sides[1]
    const leftHas = left.state.dependencies.has(name)
    const rightHas = right.state.dependencies.has(name)
    if (!leftHas && !rightHas) continue
    considered += 1

    const leftSpec = left.state.dependencies.get(name)
    const rightSpec = right.state.dependencies.get(name)

    if (leftHas && !rightHas) {
      const kind = specKind(leftSpec)
      if (kind !== 'registry') {
        skipped.push({ name, reason: kind === 'local' ? 'local-spec' : 'unsupported-spec', from: 'desktop', detail: leftSpec })
        continue
      }
      if (sender !== undefined && sender.role !== 'desktop') continue // pull mirrors only the target's additions
      operations.push({
        kind: 'absent-on-target',
        name,
        from: 'desktop',
        to: targetName,
        spec: leftSpec,
        installSpec: installSpecOf(left.state, name, leftSpec),
        label: left.label,
      })
      continue
    }

    if (!leftHas && rightHas) {
      const kind = specKind(rightSpec)
      if (kind !== 'registry') {
        skipped.push({ name, reason: kind === 'local' ? 'local-spec' : 'unsupported-spec', from: targetName, detail: rightSpec })
        continue
      }
      if (sender !== undefined && sender.role !== 'target') continue // push mirrors only the desktop's additions
      operations.push({
        kind: 'absent-on-desktop',
        name,
        from: targetName,
        to: 'desktop',
        spec: rightSpec,
        installSpec: installSpecOf(right.state, name, rightSpec),
        label: targetName,
      })
      continue
    }

    // Present on both sides: compare what is actually installed, not the ranges.
    const leftKind = specKind(leftSpec)
    const rightKind = specKind(rightSpec)
    if (leftKind === 'local' || rightKind === 'local') {
      // A link names one machine's checkout; copying it would break the other profile.
      skipped.push({ name, reason: 'local-spec', detail: `desktop=${leftSpec} target=${rightSpec}` })
      continue
    }
    if (leftKind !== 'registry' || rightKind !== 'registry') {
      skipped.push({ name, reason: 'unsupported-spec', detail: `desktop=${leftSpec} target=${rightSpec}` })
      continue
    }

    const leftVersion = versionOf(left.state, name)
    const rightVersion = versionOf(right.state, name)
    if (leftVersion !== undefined && rightVersion !== undefined && compareVersions(leftVersion, rightVersion) === 0) {
      // Same build on both sides; differing ranges are not a disagreement.
      continue
    }

    let converged
    if (leftVersion !== undefined && rightVersion !== undefined) {
      const comparison = compareVersions(leftVersion, rightVersion)
      const higher = comparison > 0 ? { side: left, version: leftVersion, spec: leftSpec } : { side: right, version: rightVersion, spec: rightSpec }
      const lower = comparison > 0 ? { side: right, version: rightVersion, spec: rightSpec } : { side: left, version: leftVersion, spec: leftSpec }
      if (versionRule === 'newer-wins') {
        const allowed = satisfies(higher.version.text, lower.spec)
        if (allowed !== true) {
          skipped.push({
            name,
            reason: 'version-pin',
            detail: `${lower.side.label} pins ${lower.spec} (installed ${lower.version.text}); higher ${higher.version.text} does not satisfy it`,
          })
          continue
        }
      }
      const recipient = comparison > 0 ? right : left
      const source = comparison > 0 ? left : right
      if (sender !== undefined && sender.role !== recipient.role) continue
      operations.push({
        kind: 'version',
        name,
        from: source.label,
        to: recipient.label,
        fromVersion: lower.version.text,
        toVersion: higher.version.text,
        spec: higher.spec,
        installSpec: installSpecOf(source.state, name, higher.spec, higher.version.text),
        sourceRole: source.role,
        recipientRole: recipient.role,
      })
      continue
    }

    // One side has no readable version: the side that names a concrete version wins.
    const known = leftVersion !== undefined ? { side: left, version: leftVersion } : rightVersion !== undefined ? { side: right, version: rightVersion } : undefined
    const unknownSide = leftVersion !== undefined ? right : left
    if (known === undefined) {
      skipped.push({ name, reason: 'unknown-version', detail: `desktop=${leftSpec} target=${rightSpec}` })
      continue
    }
    if (sender !== undefined && sender.role !== unknownSide.role) continue
    operations.push({
      kind: 'version',
      name,
      from: known.side.label,
      to: unknownSide.label,
      fromVersion: known.version.text,
      toVersion: known.version.text,
      spec: unknownSide.role === 'desktop' ? rightSpec : leftSpec,
      installSpec: installSpecOf(known.side.state, name, unknownSide.role === 'desktop' ? rightSpec : leftSpec, known.version.text),
      sourceRole: known.side.role,
      recipientRole: unknownSide.role,
    })
  }

  // Selection: which bundle layers are on in one profile and off in the other.
  if (syncSelection) {
    /** @type {Set<string>} */
    const both = new Set()
    for (const name of sides[0].state.dependencies.keys()) {
      if (sides[1].state.dependencies.has(name) && !excluded.has(name)) both.add(name)
    }
    for (const name of both) {
      const leftDisabled = rowDisabled(desktop, name)
      const rightDisabled = rowDisabled(target, name)
      if (leftDisabled === rightDisabled) continue
      if (sender !== undefined) {
        const senderDisabled = sender.role === 'desktop' ? leftDisabled : rightDisabled
        const recipientDisabled = sender.role === 'desktop' ? rightDisabled : leftDisabled
        if (senderDisabled === recipientDisabled) continue
        operations.push({
          kind: 'selection',
          name,
          from: sender.label,
          to: sender.role === 'desktop' ? targetName : 'desktop',
          enable: !senderDisabled,
          recipientRole: sender.role === 'desktop' ? 'target' : 'desktop',
        })
        continue
      }
      skipped.push({ name, reason: 'selection-differs', detail: `desktop=${leftDisabled ? 'disabled' : 'enabled'} target=${rightDisabled ? 'disabled' : 'enabled'}` })
    }
  }

  return { operations, skipped, considered, applied: enabled }
}

/**
 * Turn a declared spec into the argument the plugin manager installs.
 *
 * An exact declared version installs as-is. A range installs at the concrete
 * version the source profile actually resolved, so both hosts end up on the
 * same build instead of each resolving the range at its own convenience.
 * @param {ReturnType<typeof profileState>} state source profile state.
 * @param {string} name package name.
 * @param {string} spec declared spec.
 * @param {string} [forcedVersion] the version to install instead of the declared range.
 * @returns {string} the install spec.
 */
export function installSpecOf(state, name, spec, forcedVersion) {
  if (typeof forcedVersion === 'string' && parseVersion(forcedVersion) !== undefined) return `${name}@${forcedVersion}`
  if (isExactPin(spec)) return `${name}@${spec}`
  const resolved = state.installed.get(name)
  if (resolved !== undefined) return `${name}@${resolved}`
  return `${name}@${spec}`
}

/**
 * Render one operation as the sentence a person reads in the log or the
 * plugin's settings page.
 * @param {object} operation a plan operation.
 * @returns {string}
 */
export function describeOperation(operation) {
  switch (operation.kind) {
    case 'absent-on-target':
      return `install ${operation.name}@${operation.spec.replace(/^[\^~>=<]+/, '')} into ${operation.to} (present on ${operation.from})`
    case 'absent-on-desktop':
      return `install ${operation.name} into desktop (present on ${operation.from})`
    case 'version':
      return `move ${operation.name} from ${operation.fromVersion} to ${operation.toVersion} on ${operation.to} (source: ${operation.from})`
    case 'selection':
      return `${operation.enable ? 'enable' : 'disable'} ${operation.name} on ${operation.from === 'desktop' ? 'the target profile' : 'desktop'} to match ${operation.from}`
    default:
      return `unknown operation ${String(operation.kind)}`
  }
}