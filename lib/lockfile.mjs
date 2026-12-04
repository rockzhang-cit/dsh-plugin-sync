/**
 * A line-oriented reader for the pnpm lockfile's `importers` section.
 *
 * The planner needs exactly one fact from a profile's lockfile: which concrete
 * version of each declared dependency pnpm last installed. Rewriting the
 * lockfile is pnpm's job, so this module never writes; it only reads, and it
 * reports "cannot tell" instead of guessing when the document is not the
 * shape pnpm v9 writes.
 *
 * @module dsh-plugin-sync/lockfile
 */

/** Keys whose values live at the same indentation as the importer keys they describe. */
const IMPORTER_SECTIONS = new Set(['dependencies', 'devDependencies', 'optionalDependencies'])

/** YAML scalar forms that need no unquoting. */
function unquote(text) {
  const value = text.trim()
  if (value.length >= 2 && (value[0] === '\'' || value[0] === '"') && value.at(-1) === value[0]) {
    return value.slice(1, -1)
  }
  return value
}

/**
 * Read the root importer's dependency versions.
 *
 * Every profile pnpm manages has one importer (`.:`), so only that importer is
 * read; a document whose root importer is absent or indented differently is
 * reported as unreadable rather than partially understood.
 *
 * @param {string} text lockfile content.
 * @returns {{ ok: true, versions: Map<string, { specifier?: string, version?: string }> } | { ok: false, reason: string }}
 */
export function readImporterVersions(text) {
  if (typeof text !== 'string') return { ok: false, reason: 'lockfile is not text' }
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((line) => /^importers:\s*$/.test(line))
  if (start < 0) return { ok: false, reason: 'lockfile has no importers section' }

  /** @type {Map<string, { specifier?: string, version?: string }>} */
  const versions = new Map()
  let inRoot = false
  let section = undefined
  let current = undefined

  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (/^\S/.test(line)) break // left the importers block entirely
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    const content = line.trim()

    if (indent === 2) {
      // An importer key: `.:` or a workspace path.
      inRoot = content === '.:' || unquote(content.replace(/:\s*$/, '')) === '.'
      section = undefined
      current = undefined
      continue
    }
    if (!inRoot) continue

    if (indent === 4) {
      const key = unquote(content.replace(/:\s*$/, ''))
      section = IMPORTER_SECTIONS.has(key) ? key : undefined
      current = undefined
      continue
    }
    if (section === undefined) continue

    if (indent === 6) {
      // `name:` followed by its specifier/version, or an inline `{...}` value.
      const separator = content.indexOf(':')
      if (separator < 0) {
        current = undefined
        continue
      }
      const name = unquote(content.slice(0, separator))
      const rest = content.slice(separator + 1).trim()
      current = name
      const entry = {}
      if (rest.startsWith('{')) {
        const specifier = /specifier:\s*('(?:[^']|\\')*'|"(?:[^"\\]|\\.)*"|[^,}]*)/.exec(rest)
        const version = /version:\s*('(?:[^']|\\')*'|"(?:[^"\\]|\\.)*"|[^,}]*)/.exec(rest)
        if (specifier !== null) entry.specifier = unquote(specifier[1])
        if (version !== null) entry.version = unquote(version[1])
      }
      versions.set(name, entry)
      continue
    }
    if (indent === 8 && current !== undefined) {
      const entry = versions.get(current)
      const separator = content.indexOf(':')
      if (entry === undefined || separator < 0) continue
      const key = content.slice(0, separator).trim()
      const value = unquote(content.slice(separator + 1))
      if (key === 'specifier' || key === 'version') entry[key] = value
    }
  }

  if (versions.size === 0 && !lines.some((line) => /^ {2}\.:\s*$/.test(line))) {
    return { ok: false, reason: 'lockfile has no root importer' }
  }
  return { ok: true, versions }
}