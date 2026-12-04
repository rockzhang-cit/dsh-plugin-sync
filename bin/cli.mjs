/**
 * Run the sync runtime outside a DSH host.
 *
 * The plugin normally runs inside whichever DSH host is up. This entry point
 * exists for the cases where no host is running, or where you want to see what
 * a sync *would* do without touching a profile:
 *
 *   node bin/cli.mjs status              # what the plugin would report
 *   node bin/cli.mjs plan                # plan only, change nothing
 *   node bin/cli.mjs sync                # reconcile now
 *   node bin/cli.mjs sync --mode pull    # override one setting for this run
 *
 * Without a host there is no `pluginManager` service, so `sync` cannot apply
 * anything and says so; `plan` is the useful mode offline. Exit codes are 0 for
 * a clean run, 1 for a failed run, and 2 for a configuration problem.
 *
 * @module dsh-plugin-sync/bin/cli
 */

import process from 'node:process'

import { createRuntime, DEFAULTS, profileLocations, readProfile, resolveSettings } from '../lib/runtime.mjs'
import { describeOperation, planSync } from '../lib/planner.mjs'

const USAGE = `usage: node bin/cli.mjs <command> [options]

commands:
  status                 show the sync configuration and the last run recorded in the audit log
  plan                   read both profiles and print the operations a sync would perform
  sync                   reconcile the profiles; plans only unless --apply is given

options:
  --apply                         actually write (sync defaults to a plan)
  --mode <push|pull|merge>        override mode             (default ${DEFAULTS.mode})
  --desktop <name>                override desktopProfile   (default ${DEFAULTS.desktopProfile})
  --target <name>                 override targetProfile    (default ${DEFAULTS.targetProfile})
  --version-rule <lower-wins>     override versionRule      (default ${DEFAULTS.versionRule})
  --no-selection                  do not mirror bundle enablement
  --json                          print the raw report as JSON
  -h, --help                      show this text`

/** Parse argv into a command plus overrides. */
function parseArguments(argv) {
  const options = { command: undefined, json: false, apply: false, overrides: {} }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    switch (argument) {
      case '-h':
      case '--help':
        options.command = 'help'
        continue
      case '--json':
        options.json = true
        continue
      case '--apply':
        options.apply = true
        continue
      case '--no-selection':
        options.overrides.syncSelection = false
        continue
      case '--mode':
      case '--desktop':
      case '--target':
      case '--version-rule': {
        const value = argv[index + 1]
        if (value === undefined || value.startsWith('--')) throw new Error(`${argument} needs a value`)
        index += 1
        if (argument === '--mode') options.overrides.mode = value
        if (argument === '--desktop') options.overrides.desktopProfile = value
        if (argument === '--target') options.overrides.targetProfile = value
        if (argument === '--version-rule') options.overrides.versionRule = value
        continue
      }
      default:
        if (options.command !== undefined) throw new Error(`unknown argument: ${argument}`)
        options.command = argument
    }
  }
  return options
}

/** Print the status view. */
function printStatus(runtime) {
  const status = runtime.status()
  const last = status.lastRun
  console.log(`mode            ${status.mode} (${status.desktopProfile} → ${status.targetProfile})`)
  console.log(`version rule    ${status.versionRule}`)
  console.log(`dry run         ${status.dryRun ? 'yes' : 'no'}`)
  console.log(`profiles dir    ${status.profilesDir}`)
  console.log(`audit log       ${status.logPath}`)
  if (last === undefined) {
    console.log('last run        none recorded in this process')
    return
  }
  const outcome = last.failed === true ? 'failed' : last.changed === true ? 'changed something' : 'nothing to do'
  console.log(`last run        ${last.at} — ${last.reason} — ${outcome}`)
}

/**
 * Plan without a host and print the result.
 *
 * This is a separate path from `runtime.sync` on purpose: `sync` needs the
 * plugin manager to apply anything, whereas `plan` is a pure read of the two
 * profile manifests and works even when no DSH host is running.
 * @param {ReturnType<typeof resolveSettings>} settings
 * @param {boolean} json
 */
function printPlan(settings, json) {
  const locations = profileLocations()
  const desktop = readProfile(locations.profiles, settings.desktopProfile)
  const target = readProfile(locations.profiles, settings.targetProfile)
  const problems = [desktop.manifestError, target.manifestError].filter((problem) => typeof problem === 'string')
  if (problems.length > 0) {
    for (const problem of problems) console.error(`unreadable profile: ${problem}`)
    return 2
  }
  const plan = planSync({
    mode: settings.mode,
    desktop,
    target,
    targetName: settings.targetProfile,
    excludedBundles: settings.excludedBundles,
    syncSelection: settings.syncSelection,
    versionRule: settings.versionRule,
    enabled: settings.enabled,
  })
  if (json) {
    console.log(JSON.stringify({ mode: settings.mode, target: settings.targetProfile, ...plan }, undefined, 2))
    return 0
  }
  console.log(`mode            ${settings.mode} (${settings.desktopProfile} → ${settings.targetProfile})`)
  console.log(`considered      ${plan.considered} user-added plugin(s)`)
  if (plan.operations.length === 0) {
    console.log('operations      none — the profiles already agree')
  } else {
    console.log(`operations      ${plan.operations.length}`)
    for (const operation of plan.operations) console.log(`  - ${describeOperation(operation)}  [${operation.installSpec ?? operation.kind}]`)
  }
  if (plan.skipped.length > 0) {
    console.log(`skipped         ${plan.skipped.length}`)
    for (const entry of plan.skipped) console.log(`  - ${entry.name} (${entry.reason})${entry.detail === undefined ? '' : `: ${entry.detail}`}`)
  }
  return 0
}

async function main() {
  let options
  try {
    options = parseArguments(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    console.error(USAGE)
    return 2
  }
  if (options.command === undefined || options.command === 'help') {
    console.log(USAGE)
    return options.command === undefined ? 2 : 0
  }
  const settings = resolveSettings(options.overrides)

  if (options.command === 'plan') return printPlan(settings, options.json)

  if (options.command === 'status' || options.command === 'sync') {
    // No host context: no pluginManager, no watcher. Cross-profile writes go
    // through `dsh plugin --profile`, which needs no host, so `sync` can still
    // reconcile the *other* profile here; a write into the running profile is
    // refused rather than attempted.
    const config = resolveSettings(options.apply ? { ...options.overrides, dryRun: false, allowWrites: true } : options.overrides)
    const runtime = createRuntime({
      config,
      ctx: { get: () => undefined },
      id: `cli-${process.pid}`,
      log: (message) => { if (options.json) console.error(message) },
    })
    if (options.command === 'status') {
      printStatus(runtime)
      return 0
    }
    const report = await runtime.sync({ reason: 'cli', dryRun: options.apply !== true })
    if (options.json) {
      console.log(JSON.stringify(report, undefined, 2))
      return report.failed === true ? 1 : 0
    }
    if (report.ran === false) {
      console.log(`not run         ${report.reason}: ${report.detail ?? ''}`.trim())
      return report.reason === 'invalid-config' || report.reason === 'unreadable-profile' ? 2 : 1
    }
    console.log(`mode            ${report.mode} → ${report.target}`)
    console.log(`dry run         ${report.dryRun ? 'yes — nothing was changed' : 'no'}`)
    console.log(`operations      ${report.operations.length}`)
    for (const operation of report.operations) {
      const outcome = report.applied.find((entry) => entry.name === operation.name && entry.kind === operation.kind)
      const mark = outcome === undefined ? '  ' : outcome.ok ? 'ok ' : 'ERR '
      console.log(`  ${mark}- ${describeOperation(operation)}`)
      if (outcome?.detail !== undefined) console.log(`        ${outcome.detail}`)
    }
    for (const entry of report.skipped) console.log(`  --  ${entry.name} (${entry.reason})${entry.detail === undefined ? '' : `: ${entry.detail}`}`)
    console.log(`result          ${report.operations.length === 0 ? 'the profiles already agree' : report.dryRun ? 'planned only' : report.failed ? 'FAILED' : 'reconciled'}`)
    return report.failed === true ? 1 : 0
  }

  console.error(`unknown command: ${options.command}`)
  console.error(USAGE)
  return 2
}

process.exitCode = await main()