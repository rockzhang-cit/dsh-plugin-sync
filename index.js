/**
 * dsh-plugin-sync — keep the plugins of two DSH profiles in step.
 *
 * The Desktop app and a `dsh web` host each own a profile directory under
 * `$DSH_HOME/profiles`. They share that home, so a plugin installed through one
 * host's plugin manager is visible to the other as files, but nothing reconciles
 * the two: install something in desktop and the web profile never hears about
 * it, and an upgrade on one side leaves the other on the old build.
 *
 * This plugin closes that gap. It watches both profile manifests, and whenever
 * they disagree it asks *this* host's plugin manager to make the target profile
 * match the desktop's — the same call the "Add plugin" button makes — so the
 * write path, the lockfile, and the reload afterwards are all the manager's,
 * not a hand-edited `package.json`.
 *
 * Behaviour, in one paragraph: only user-added plugins are considered (the
 * installation's own bundles are excluded); a plugin on one side only is
 * installed on the other at the source's concrete locked version; a plugin on
 * both sides converges on the higher version; a `file:`/`link:` declaration
 * never travels, because it names one machine's checkout. The default mode,
 * `push`, treats desktop as the reference; `pull` and `merge` are available.
 * A per-host lock file keeps the two processes from syncing at the same
 * instant, and every run is recorded in `$DSH_HOME/plugin-sync/sync.log`.
 *
 * All of the interesting logic lives in `lib/`: `planner.mjs` decides what to
 * do from two snapshots, `runtime.mjs` does the I/O and the timer/watch wiring,
 * and `semver.mjs`/`lockfile.mjs` are its parsing helpers. This file is the
 * Cordis boundary: it validates configuration, registers the tool, and ties the
 * runtime's lifetime to the plugin's.
 *
 * @module dsh-plugin-sync
 */

import { createRequire } from 'node:module'

import { createRuntime, resolveSettings } from './lib/runtime.mjs'

/** Services this plugin uses when they are present; none is required to load. */
export const inject = []

/** @type {import('@deepseek-ai/schemastery').default} */
export const name = 'plugin-sync'

/**
 * Optional configuration schema.
 *
 * The loader validates a plugin's `Config` whenever it exists, so a plain
 * defaults object is not an option here — it needs `.validate`. Schemastery is
 * not a profile dependency (it ships inside the installation), but `apply()`
 * reads this object to resolve its settings at run time, so it may not be a
 * top-level import: a plugin whose module cannot load takes its whole subtree
 * down at boot. It is therefore built lazily, and if the module is unavailable
 * the export is `undefined`, which the loader treats as "no schema, no config
 * validation" — exactly the fallback the hand-written `cordis.patch.yml` mount
 * channel relies on.
 *
 * @returns {object | undefined} the schema, or undefined when schemastery cannot be loaded.
 */
function optionalConfigSchema() {
  try {
    // A function call keeps the specifier out of static resolution, so a host
    // that cannot resolve it gets the fallback instead of a load failure.
    const require = createRequire(import.meta.url)
    const { default: z } = require('@deepseek-ai/schemastery')
    if (typeof z?.object !== 'function') return undefined
    return z.object({
      enabled: z.boolean().default(true).description('Master switch for every trigger, including the tool.'),
      mode: z.union(['push', 'pull', 'merge']).default('push').description('push: desktop → target, pull: target → desktop, merge: both directions.'),
      targetProfile: z.string().default('web').description('The profile that push writes to.'),
      desktopProfile: z.string().default('desktop').description('The reference profile.'),
      versionRule: z.union(['lower-wins', 'newer-wins']).default('lower-wins').description('lower-wins always takes the higher build; newer-wins refuses an upgrade outside the older side range.'),
      syncSelection: z.boolean().default(true).description('Mirror a bundle enabled/disabled state alongside its presence.'),
      syncDeletions: z.boolean().default(false).description('Reserved: removal is not implemented in v1.'),
      watch: z.boolean().default(true).description('Watch both profile manifests for changes.'),
      watchDebounceMs: z.number().min(0).default(3000).description('Quiet period after a watched change before syncing.'),
      intervalMinutes: z.number().min(0).default(10).description('Fallback catch-up period; 0 disables the timer.'),
      excludedBundles: z.array(z.string()).default([]).description('Extra package names never synced.'),
      logMaxBytes: z.number().min(4096).default(262144).description('Audit log rotation threshold.'),
      dryRun: z.boolean().default(true).description('Plan and log without changing anything; turn this off to let sync write.'),
      allowWrites: z.boolean().default(false).description('Second switch required before any write: both dryRun:false and allowWrites:true must hold.'),
    }).description('Keep two DSH profiles’ plugins in step.')
  } catch {
    return undefined
  }
}

/** Configuration schema, or undefined when the installation ships no schemastery. */
export const Config = optionalConfigSchema()

/** The tool the agent uses to sync on demand or to read the last report. */
const TOOL_NAME = 'plugin_sync'

/**
 * Register the plugin's resources on the host.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} config validated configuration.
 */
export function apply(ctx, config) {
  // Settings are read here and re-read on every run, so a config edit through
  // the settings page takes effect on the next sync without a restart.
  resolveSettings(config)

  const runtime = createRuntime({
    config,
    ctx,
    id: `pid-${process.pid}`,
    log: (message) => {
      // The context logger is the host log; the audit file is written by the runtime.
      try {
        ctx.logger?.info?.(message)
      } catch {
        // A logger that throws must not break reconciliation.
      }
    },
  })

  ctx.effect(() => {
    runtime.start()
    return () => runtime.stop()
  }, 'plugin-sync: watcher and catch-up timer')

  // A plugin manager operation in *this* host is the fastest signal that a
  // profile just changed; the watcher covers what the other host did.
  ctx.on('plugin-manager/changed', () => {
    void runtime.sync({ reason: 'manager' })
  })

  const tools = ctx.get('tools')
  if (tools !== undefined && typeof tools.register === 'function') {
    ctx.effect(() => tools.register({
      name: TOOL_NAME,
      description:
        'Reconcile the plugins of two DeepSeek Harness profiles (by default desktop → web). '
        + 'Returns the operations planned and applied, and which plugins were skipped and why. '
        + 'Use with action "status" to read the last run instead of running one.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['sync', 'status'],
            description: 'sync runs a reconciliation now; status reports the last run without changing anything.',
          },
          dryRun: {
            type: 'boolean',
            description: 'When true, plan and log the operations but change nothing.',
          },
        },
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            summary: { type: 'string' },
            report: { type: 'object' },
          },
          required: ['ok', 'summary'],
          additionalProperties: false,
        },
        render: (_args, value) => [{ type: 'text', text: String(value?.summary ?? 'plugin-sync: no result') }],
      },
      async execute(args) {
        const action = args?.action === 'status' ? 'status' : 'sync'
        if (action === 'status') {
          const status = runtime.status()
          return { ok: true, summary: summarizeStatus(status), report: status }
        }
        const report = await runtime.sync({ reason: 'tool', dryRun: args?.dryRun === true })
        return { ok: report.ran !== false && report.failed !== true, summary: summarizeReport(report), report }
      },
    }), `plugin-sync: ${TOOL_NAME} tool`)
  }
}

/** One readable line describing a run report. */
function summarizeReport(report) {
  if (report?.ran === false) {
    const detail = typeof report.detail === 'string' ? `: ${report.detail}` : ''
    return `plugin-sync did not run (${report.reason})${detail}`
  }
  const applied = Array.isArray(report?.applied) ? report.applied : []
  const failed = applied.filter((operation) => operation.ok === false)
  const skipped = Array.isArray(report?.skipped) ? report.skipped : []
  const prefix = report?.dryRun === true ? 'plugin-sync planned' : 'plugin-sync applied'
  if (applied.length === 0 && skipped.length === 0) {
    return `${prefix}: nothing to do — ${report?.mode ?? 'push'} target ${report?.target ?? 'web'} already agrees`
  }
  const parts = []
  if (applied.length > 0) {
    parts.push(`${prefix} ${applied.length} change(s) → ${report.target}: ${applied.map((operation) => `${operation.name}${operation.toVersion === undefined ? '' : `@${operation.toVersion}`}`).join(', ')}`)
  }
  if (skipped.length > 0) {
    parts.push(`skipped ${skipped.length}: ${skipped.map((entry) => `${entry.name} (${entry.reason})`).join(', ')}`)
  }
  if (failed.length > 0) parts.push(`FAILED: ${failed.map((operation) => operation.name).join(', ')}`)
  return parts.join('; ')
}

/** One readable line describing the plugin's current state. */
function summarizeStatus(status) {
  const last = status?.lastRun
  const where = `${status?.desktopProfile ?? 'desktop'} → ${status?.targetProfile ?? 'web'} (${status?.mode ?? 'push'})`
  const watching = status?.watching === true ? 'watching' : 'not watching'
  if (last === undefined) return `plugin-sync: ${where}, ${watching}, no run yet`
  const when = typeof last.at === 'string' ? last.at : 'unknown time'
  const outcome = last.failed === true ? 'last run failed' : (last.changed === true ? 'last run changed something' : 'last run changed nothing')
  return `plugin-sync: ${where}, ${watching}, ${outcome} at ${when}`
}