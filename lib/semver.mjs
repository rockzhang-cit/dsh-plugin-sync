/**
 * Minimal semver handling for the plugin-sync planner.
 *
 * Only what the planner needs is implemented: parse a version, compare two
 * versions, test a version against the range forms plugins actually publish
 * (`1.2.3`, `^1.2.3`, `~1.2.3`, `>=1.2.3`, `1.x`, `*`, `||`, space-AND), and
 * read the highest version out of a lockfile `specifier`/`version` pair.
 *
 * Deliberate limitation: a range this module cannot parse is treated as
 * UNKNOWN, never as a silent match, so a caller can refuse to act instead of
 * guessing. That keeps the planner's failure mode "do nothing" rather than
 * "replace a working plugin".
 *
 * @module dsh-plugin-sync/semver
 */

/** One comparable version: numbers for major/minor/patch, prerelease tags when present. */
const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

/**
 * Parse a version string.
 * @param {unknown} input candidate version.
 * @returns {{major: number, minor: number, patch: number, prerelease: string[], text: string} | undefined}
 *   the parsed version, or undefined when the text is not a version.
 */
export function parseVersion(input) {
  if (typeof input !== 'string') return undefined
  const match = VERSION_RE.exec(input.trim())
  if (match === null) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
    text: input.trim(),
  }
}

/** Compare two dot-separated prerelease identifier lists per semver section 11. */
function comparePrerelease(left, right) {
  if (left.length === 0 && right.length === 0) return 0
  if (left.length === 0) return 1
  if (right.length === 0) return -1
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    const aNumeric = /^\d+$/.test(a)
    const bNumeric = /^\d+$/.test(b)
    if (aNumeric && bNumeric) {
      const difference = Number(a) - Number(b)
      if (difference !== 0) return difference < 0 ? -1 : 1
      continue
    }
    if (aNumeric) return -1
    if (bNumeric) return 1
    if (a !== b) return a < b ? -1 : 1
  }
  return 0
}

/**
 * Compare two parsed versions.
 * @returns {number} negative when left < right, 0 when equal, positive when left > right.
 */
export function compareVersions(left, right) {
  for (const key of ['major', 'minor', 'patch']) {
    const difference = left[key] - right[key]
    if (difference !== 0) return difference < 0 ? -1 : 1
  }
  return comparePrerelease(left.prerelease, right.prerelease)
}

/** A range that cannot be interpreted; callers must refuse rather than guess. */
export const UNPARSEABLE_RANGE = Symbol('unparseable range')

/** Turn a numeric floor into the version it denotes. */
function versionOf(major, minor, patch, prerelease) {
  return { major, minor, patch, prerelease: prerelease === undefined ? [] : prerelease.split('.'), text: '' }
}

/** Parse one comparator group such as `>=1.2.3 <2.0.0` into predicates. */
function parseComparatorGroup(group) {
  const text = group.trim()
  if (text === '' || text === '*' || text === 'latest') return []
  const predicates = []
  for (const raw of text.split(/\s+/)) {
    const token = raw.replace(/^v/, '')
    if (token === '' || token === '*') continue
    const comparator = /^(>=|<=|>|<|=|\^|~)?(.*)$/.exec(token)
    if (comparator === null) return UNPARSEABLE_RANGE
    const operator = comparator[1] === undefined ? '=' : comparator[1]
    const body = comparator[2]
    // Partial versions (`1`, `1.2`) as well as x-ranges (`1.x`, `1.2.*`).
    const partial = /^(\d+)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?(?:-([0-9A-Za-z.-]+))?$/.exec(body)
    if (partial === null) return UNPARSEABLE_RANGE
    const major = Number(partial[1])
    const minorToken = partial[2]
    const patchToken = partial[3]
    const prerelease = partial[4]
    const minorIsWild = minorToken === undefined || /^[xX*]$/.test(minorToken)
    const patchIsWild = patchToken === undefined || /^[xX*]$/.test(patchToken)
    const minor = minorIsWild ? 0 : Number(minorToken)
    const patch = patchIsWild ? 0 : Number(patchToken)

    if (operator === '^') {
      // ^1.2.3 := >=1.2.3 <2.0.0, ^0.2.3 := >=0.2.3 <0.3.0, ^0.0.3 := >=0.0.3 <0.0.4
      predicates.push({ operator: '>=', version: versionOf(major, minor, patch, prerelease) })
      if (major > 0) predicates.push({ operator: '<', version: versionOf(major + 1, 0, 0) })
      else if (!minorIsWild && minor > 0) predicates.push({ operator: '<', version: versionOf(0, minor + 1, 0) })
      else if (!minorIsWild && !patchIsWild) predicates.push({ operator: '<', version: versionOf(0, 0, patch + 1) })
      else if (minorIsWild) predicates.push({ operator: '<', version: versionOf(1, 0, 0) })
      else predicates.push({ operator: '<', version: versionOf(0, minor + 1, 0) })
      continue
    }
    if (operator === '~') {
      // ~1.2.3 := >=1.2.3 <1.3.0, ~1.2 := >=1.2.0 <1.3.0, ~1 := >=1.0.0 <2.0.0
      predicates.push({ operator: '>=', version: versionOf(major, minor, patch, prerelease) })
      if (minorIsWild) predicates.push({ operator: '<', version: versionOf(major + 1, 0, 0) })
      else predicates.push({ operator: '<', version: versionOf(major, minor + 1, 0) })
      continue
    }
    if (minorIsWild || patchIsWild) {
      // An x-range is an interval, not an equality: `1.x` covers all of 1. A
      // comparator in front narrows that interval instead of adding a second
      // one — `>=3` must not also mean ">=4", which is where a bump applied to
      // `3` instead of to the containing tuple would land.
      const floor = versionOf(major, minor, patch, prerelease)
      const ceiling = minorIsWild ? versionOf(major + 1, 0, 0) : versionOf(major, minor + 1, 0)
      if (operator === '>=' || operator === '>') {
        predicates.push({ operator, version: floor })
      } else if (operator === '<=' || operator === '<') {
        predicates.push({ operator, version: operator === '<' ? floor : ceiling })
        if (operator === '<=') predicates.push({ operator: '<', version: ceiling })
      } else {
        predicates.push({ operator: '>=', version: floor })
        predicates.push({ operator: '<', version: ceiling })
      }
      continue
    }
    predicates.push({ operator, version: versionOf(major, minor, patch, prerelease) })
  }
  return predicates
}

/**
 * Parse a range into groups of predicates that are ORed together.
 * @param {unknown} range the declared range text.
 * @returns {Array<Array<{operator: string, version: object}>> | typeof UNPARSEABLE_RANGE}
 */
export function parseRange(range) {
  if (typeof range !== 'string') return UNPARSEABLE_RANGE
  const text = range.trim()
  if (text === '' || text === '*' || text === 'latest') return [[]]
  const groups = []
  for (const alternative of text.split('||')) {
    const predicates = parseComparatorGroup(alternative)
    if (predicates === UNPARSEABLE_RANGE) return UNPARSEABLE_RANGE
    groups.push(predicates)
  }
  return groups
}

/** Test one predicate against a version. */
function testPredicate(version, predicate) {
  const comparison = compareVersions(version, predicate.version)
  switch (predicate.operator) {
    case '>=': return comparison >= 0
    case '<=': return comparison <= 0
    case '>': return comparison > 0
    case '<': return comparison < 0
    default: return comparison === 0
  }
}

/**
 * Whether a version satisfies a range.
 * @param {unknown} candidate the version text to test.
 * @param {unknown} range the range text.
 * @returns {boolean | undefined} true/false, or undefined when either side is unparseable.
 */
export function satisfies(candidate, range) {
  const version = parseVersion(candidate)
  const groups = parseRange(range)
  if (version === undefined || groups === UNPARSEABLE_RANGE) return undefined
  // A prerelease only satisfies a range that names a prerelease of the same tuple.
  if (version.prerelease.length > 0) {
    const namesSameTuple = groups.some((predicates) => predicates.some((predicate) =>
      predicate.version.prerelease.length > 0
      && predicate.version.major === version.major
      && predicate.version.minor === version.minor
      && predicate.version.patch === version.patch))
    if (!namesSameTuple) return false
  }
  return groups.some((predicates) => predicates.every((predicate) => testPredicate(version, predicate)))
}

/** Whether a range pins one exact version rather than allowing a range of them. */
export function isExactPin(range) {
  const version = parseVersion(range)
  return version !== undefined
}

/**
 * The concrete version a lockfile entry records, which is what a sibling
 * profile must install to end up with the same plugin build.
 *
 * Lockfile values carry peer suffixes such as `0.1.216(@types/node@16.9.1)`;
 * those describe the resolution context, not a different package version.
 * @param {string | null | undefined} locked `importers.*.dependencies[name].version`.
 * @param {string | null | undefined} specifier `importers.*.dependencies[name].specifier`.
 * @returns {string | undefined} the pinned version text, when one can be read.
 */
export function lockedVersion(locked, specifier) {
  if (typeof locked === 'string') {
    const bare = locked.split('(')[0].trim()
    const parsed = parseVersion(bare)
    if (parsed !== undefined) return parsed.text
    // Link/link-protocol entries name a path rather than a version.
    return undefined
  }
  if (typeof specifier === 'string' && isExactPin(specifier)) return specifier.trim()
  return undefined
}