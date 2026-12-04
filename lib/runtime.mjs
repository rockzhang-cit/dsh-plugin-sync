/**
 * The plugin-sync runtime: profile I/O, the single-writer lock, and the audit
 * log.
 *
 * This module is host-agnostic on purpose. `apply()` in `index.js` hands it a
 * small {@link Runtime} object — the Cordis context and the shell name — and
 * everything else here is plain `node:fs`/`node:path`, so the same code runs
 * inside a Host plugin, inside the test suite, and from `cli.mjs`.
 *
 * Two rules shape the design:
 *
 * - **The manager mutates profiles; this module never does.** Profile
 *   `package.json`/lockfile are pnpm's documents, and only
 *   `pluginManager.installBundle`/`setBundleEnabled` know how to write them
 *   atomically and how to reload the composition afterwards. Sync reads them to
 *   plan, then asks the manager to act.
 * - **One sync at a time, across both hosts.** The web and desktop processes
 *   share `$DSH_HOME`, so a lock file there is the only mutex both sides can
 *   see. A lock left behind by a dead process (a crash, a reload mid-sync) is
 *   reclaimed by pid liveness, so a stale lock cannot freeze sync forever.
 *
 * @module dsh-plugin-sync/runtime
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, watchFile, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'

import { readImporterVersions } from './lockfile.mjs'
import { describeOperation, installSpecOf, planSync, profileState } from './planner.mjs'

/** Bundles the installation itself offers; a profile difference in these is never "corrected". */
export const SHIPPED_BUNDLES = [
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-experimental-plugin-market-bundle',
]

/** Default runtime settings; every one is overridable from the plugin's Config. */
export const DEFAULTS = {
  enabled: true,
  mode: 'push',
  targetProfile: 'web',
  desktopProfile: 'desktop',
  versionRule: 'lower-wins',
  syncSelection: true,
  syncDeletions: false,
  watch: true,
  watchDebounceMs: 3000,
  intervalMinutes: 10,
  excludedBundles: [],
  logMaxBytes: 262144,
  // Dry run by default: installing the plugin must not start rewriting another
  // profile on its own. The first runs report what they *would* do, and the
  // user turns real writes on once that plan looks right.
  dryRun: true,
  // Writes additionally need this explicit opt-in, which nothing can set by
  // accident: a loader caches the validated config object, so a `dryRun` that
  // flips in the source is not re-read by an already-running host.
  allowWrites: false,
}

/** Merge user configuration over the defaults, ignoring keys the schema does not describe. */
export function resolveSettings(config) {
  const input = (config !== null && typeof config === 'object') ? config : {}
  const settings = { ...DEFAULTS }
  for (const key of Object.keys(DEFAULTS)) {
    if (input[key] === undefined) continue
    settings[key] = input[key]
  }
  settings.excludedBundles = [...SHIPPED_BUNDLES, ...(Array.isArray(settings.excludedBundles) ? settings.excludedBundles : [])]
  settings.mode = settings.mode === 'pull' || settings.mode === 'merge' ? settings.mode : 'push'
  settings.versionRule = settings.versionRule === 'newer-wins' ? 'newer-wins' : 'lower-wins'
  settings.intervalMinutes = Number.isFinite(settings.intervalMinutes) && settings.intervalMinutes > 0 ? settings.intervalMinutes : DEFAULTS.intervalMinutes
  settings.watchDebounceMs = Number.isFinite(settings.watchDebounceMs) && settings.watchDebounceMs >= 0 ? settings.watchDebounceMs : DEFAULTS.watchDebounceMs
  settings.logMaxBytes = Number.isFinite(settings.logMaxBytes) && settings.logMaxBytes >= 4096 ? settings.logMaxBytes : DEFAULTS.logMaxBytes
  return settings
}

/**
 * Locate the profile directories sync reads.
 *
 * `$DSH_HOME` is the one location both the Desktop app and a `dsh web` process
 * agree on; the fallback mirrors DSH's own default for a host that starts
 * without it.
 * @param {NodeJS.ProcessEnv} [env] environment to read.
 * @returns {{ home: string, profiles: string }}
 */
export function profileLocations(env = process.env) {
  const home = (typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== '') ? env.DSH_HOME : join(homedir(), '.dsh')
  return { home, profiles: join(home, 'profiles') }
}

/**
 * Read one profile as the planner wants it.
 * @param {string} profilesDir parent directory of the profiles.
 * @param {string} name profile name.
 * @returns {{ name: string, dir: string, manifest?: object, manifestError?: string, state: ReturnType<typeof profileState> }}
 */
export function readProfile(profilesDir, name) {
  const dir = join(profilesDir, name)
  const manifestPath = join(dir, 'package.json')
  /** @type {object | undefined} */
  let manifest
  /** @type {string | undefined} */
  let manifestError
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    manifestError = `${manifestPath}: ${error instanceof Error ? error.message : String(error)}`
  }
  let locked = new Map()
  try {
    const lockPath = join(dir, 'pnpm-lock.yaml')
    if (existsSync(lockPath)) {
      const parsed = readImporterVersions(readFileSync(lockPath, 'utf8'))
      if (parsed.ok) locked = parsed.versions
    }
  } catch {
    // A lockfile that cannot be read only costs resolution precision; the
    // declared ranges still plan a sync.
  }
  return { name, dir, manifest, manifestError, state: profileState(manifest, locked) }
}

/** A comparable identity for the two profiles sync reads and writes. */
function fingerprint(profile) {
  const manifest = profile.manifest
  const dependencies = (manifest?.dependencies !== null && typeof manifest?.dependencies === 'object') ? manifest.dependencies : {}
  const profileBlock = (manifest?.dsh?.profile !== null && typeof manifest?.dsh?.profile === 'object') ? manifest.dsh.profile : {}
  return JSON.stringify({
    dependencies,
    bundles: Array.isArray(profileBlock.bundles) ? profileBlock.bundles : [],
    unselected: Array.isArray(profileBlock.unselectedBundles) ? profileBlock.unselectedBundles : [],
    disabled: Array.isArray(profileBlock.disabledPlugins) ? profileBlock.disabledPlugins : [],
    manifestError: profile.manifestError ?? null,
  })
}

/** The message of a thrown value, for a lock diagnostic line. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Process liveness that answers "is this pid still running?" across platforms. */
function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return error?.code === 'EPERM'
  }
}

/**
 * The DSH entry point to run for another profile.
 *
 * `pluginManager` only ever mutates the *running* profile — asking it to install
 * a package that the running profile already has answers `already-installed`,
 * which is exactly the situation a sync is in on the reference side. The
 * supported way to write a different profile is the documented CLI
 * (`dsh plugin --profile <name> …`), which is the same pnpm path the manager
 * itself forwards to. The script it runs sits next to the running installation.
 * @param {NodeJS.ProcessEnv} env environment to read.
 * @returns {string | undefined} the `bin.js` path, when it can be found.
 */
export function resolveCliEntry(env = process.env) {
  const install = env.DSH_INSTALL_DIR
  const asarEntry = typeof install === 'string' && install !== '' ? join(install, 'lib', 'bin.js') : undefined
  if (asarEntry !== undefined && existsSync(asarEntry)) return asarEntry
  // A plain Node process cannot see inside app.asar — `existsSync` answers
  // false for the CLI even though Electron runs it fine (verified: Node says
  // false, `DeepSeek Harness.exe --expose-internals <bin.js> --version` prints
  // 0.2.3-alpha.2). The desktop binary, when present, is the reader.
  if (asarEntry !== undefined && asarEntry.includes(`app.asar${sep}`) && electronExecutable(env) !== undefined) {
    return asarEntry
  }
  return undefined
}

/**
 * The command line that runs the dsh CLI for another profile.
 *
 * Under the desktop app the CLI is an ordinary module inside the Electron
 * archive, and Electron only exposes that archive to its own process, so the
 * binary is re-entered as Node with `ELECTRON_RUN_AS_NODE`. A plain Node host
 * (the `dsh` CLI, a development run) just runs the script with itself.
 * @param {string} cliEntry the `bin.js` path.
 * @param {string[]} args CLI arguments after the entry.
 * @returns {{ command: string, args: string[], env: Record<string, string> }}
 */
export function cliInvocation(cliEntry, args) {
  const env = { ...process.env }
  if (process.versions.electron !== undefined) {
    // This process is already Electron: re-enter it as plain Node.
    env.ELECTRON_RUN_AS_NODE = '1'
    return { command: process.execPath, args: [cliEntry, ...args], env }
  }
  // A plain Node host: the entry lives inside app.asar, which only Electron can
  // read, so run the desktop app's binary instead of the current executable.
  const electron = electronExecutable()
  if (electron !== undefined && cliEntry.includes(`app.asar${sep}`)) {
    env.ELECTRON_RUN_AS_NODE = '1'
    return { command: electron, args: [cliEntry, ...args], env }
  }
  return { command: process.execPath, args: [cliEntry, ...args], env }
}

/** The desktop app's binary, when this machine has one installed. */
function electronExecutable(env = process.env) {
  const roots = [env.DSH_DESKTOP_ROOT, env.LOCALAPPDATA === undefined ? undefined : join(env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness')]
    .filter((root) => typeof root === 'string' && root !== '')
  for (const root of roots) {
    const candidate = join(root, 'DeepSeek Harness.exe')
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * Create the sync runtime.
 *
 * @param {object} options
 * @param {object} options.config the plugin Config object (already validated by the schema).
 * @param {object} options.ctx Cordis context of the Host plugin.
 * @param {string} options.id pid-only identity used in lock and log lines.
 * @param {(message: string) => void} [options.log] logger sink; defaults to the context logger.
 * @returns {{
 *   sync: (options?: { reason?: string, dryRun?: boolean, force?: boolean }) => Promise<object>,
 *   status: () => object,
 *   start: () => void,
 *   stop: () => void,
 *   refresh: () => void,
 *   settings: ReturnType<typeof resolveSettings>,
 *   history: () => object[],
 * }}
 */
export function createRuntime({ config, ctx, id, log }) {
  let settings = resolveSettings(config)
  // Read the environment on every run instead of freezing it here: a host may
  // mount its home after this plugin loads, and tests move `DSH_HOME` around.
  let locations = profileLocations()
  const refreshLocations = () => { locations = profileLocations() }
  const logPath = () => join(locations.home, 'plugin-sync', 'sync.log')
  const lockPath = () => join(locations.home, 'plugin-sync', 'sync.lock')

  /**
   * The profile this host is running, from the environment DSH itself exports.
   * A host started without it cannot be addressed, so `undefined` means "use
   * the manager", which is right for the profile the manager owns.
   */
  const runningProfile = (() => {
    const name = process.env.DSH_PROFILE
    return typeof name === 'string' && name.trim() !== '' ? name.trim() : undefined
  })()

  /** The profile an operation is written to. */
  const destinationProfileOf = (operation) => {
    if (operation.kind === 'selection') return operation.recipientRole === 'desktop' ? settings.desktopProfile : settings.targetProfile
    return operation.to === settings.targetProfile ? settings.targetProfile : settings.desktopProfile
  }

  const write = (line) => {
    const sink = typeof log === 'function' ? log : (message) => ctx?.logger?.info?.(message)
    try {
      sink?.(`[plugin-sync] ${line}`)
    } catch {
      // A logger that throws must not break reconciliation.
    }
  }

  /** Append one audit line, rotating the file once it grows past the configured bound. */
  const audit = (entry) => {
    const line = `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`
    try {
      mkdirSync(dirname(logPath()), { recursive: true })
      if (existsSync(logPath()) && statSize(logPath()) > settings.logMaxBytes) {
        rmSync(`${logPath()}.1`, { force: true })
        writeFileSync(`${logPath()}.1`, readFileSync(logPath()))
        rmSync(logPath(), { force: true })
      }
      writeFileSync(logPath(), line, { flag: 'a' })
    } catch {
      // The audit log is diagnostic; a read-only home must not fail a sync.
    }
  }

  /** Read the most recent audit entries for the status view. */
  const history = (limit = 200) => {
    try {
      if (!existsSync(logPath())) return []
      const text = readFileSync(logPath, 'utf8')
      const lines = text.split('\n').filter((line) => line.trim() !== '')
      return lines.slice(-limit).map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return { at: null, event: 'unparsed', detail: line.slice(0, 200) }
        }
      }).reverse()
    } catch {
      return []
    }
  }

  /**
   * Write the lock body.
   *
   * `writeFileSync(..., { flag: 'wx' })` is the usual way to claim a lock file,
   * but on Windows a file this process already has open can be opened again and
   * truncated instead of raising EEXIST — a lock that silently overwrites is
   * worse than no lock. An explicit existence check is portable, and the window
   * it leaves is closed by re-reading the body: the loser sees the winner's pid
   * and backs off.
   *
   * @returns {{ ok: true, release: () => void } | { ok: false, reason: string, busy?: boolean }}
   */
  const acquireLock = () => {
    const path = lockPath()
    const body = JSON.stringify({ pid: process.pid, id, at: new Date().toISOString() })
    const release = () => { try { rmSync(path, { force: true }) } catch { /* best effort */ } }
    try {
      mkdirSync(dirname(path), { recursive: true })
    } catch (error) {
      return { ok: false, reason: `lock directory could not be created: ${messageOf(error)}` }
    }
    if (!existsSync(path)) {
      try {
        writeFileSync(path, body, { flag: 'wx' })
        return { ok: true, release }
      } catch (error) {
        if (error?.code !== 'EEXIST') return { ok: false, reason: `lock could not be created: ${messageOf(error)}` }
      }
    }
    const owner = readLockOwner()
    if (owner !== undefined && processAlive(owner.pid)) {
      return { ok: false, reason: `another sync is running (pid ${owner.pid})`, busy: true }
    }
    try {
      rmSync(path, { force: true })
      writeFileSync(path, body)
    } catch (error) {
      return { ok: false, reason: `stale lock could not be reclaimed: ${messageOf(error)}` }
    }
    const claimed = readLockOwner()
    if (claimed?.pid !== process.pid) {
      return { ok: false, reason: `another sync claimed the lock (pid ${claimed?.pid ?? 'unknown'})`, busy: true }
    }
    return { ok: true, release }
  }

  /** Read the current lock body, treating a torn or missing file as unowned. */
  const readLockOwner = () => {
    try {
      const parsed = JSON.parse(readFileSync(lockPath(), 'utf8'))
      return typeof parsed === 'object' && parsed !== null ? parsed : undefined
    } catch {
      return undefined
    }
  }

  /** Resolve the plugin manager, which is the only mutator of a profile. */
  const manager = () => {
    const service = ctx?.get?.('pluginManager')
    return service ?? undefined
  }

  /** Render a manager failure into one readable line. */
  const diagnosticOf = (result, fallback) => {
    const error = result?.error
    const parts = [error?.diagnostic, error?.code]
    const output = result?.packageResult?.output
    if (typeof output === 'string' && output.trim() !== '') {
      // pnpm's own tail usually names the real cause (a 404, a version gap).
      parts.push(output.trim().split(/\r?\n/).slice(-6).join(' | '))
    }
    return parts.filter((part) => typeof part === 'string' && part !== '').join(' | ') || fallback
  }

  /**
   * Keep the machine-readable part of a manager failure so the audit log can
   * explain a refusal after the fact, not just that it happened.
   */
  const failureOf = (result) => ({
    code: result?.error?.code,
    stage: result?.stage,
    bundle: result?.bundle,
    version: result?.version,
    kind: result?.packageResult?.kind,
    exitCode: result?.packageResult?.exitCode,
    logPath: result?.packageResult?.logPath,
    fileSources: result?.failedAt,
  })

  /**
   * Apply one planned operation through the plugin manager.
   * @param {object} operation planner operation.
   * @param {object} pluginManager the manager service.
   * @returns {Promise<{ ok: boolean, detail?: string }>}
   */
  const applyOperation = async (operation, pluginManager) => {
    const profileName = destinationProfileOf(operation)
    // The manager only ever mutates the profile this host is running: for any
    // other profile it answers `already-installed` or writes the wrong place.
    // Another profile therefore goes through the same `dsh plugin --profile`
    // path the manager itself forwards to.
    const sameProfile = profileName === undefined || runningProfile === undefined || profileName === runningProfile
    if (!sameProfile) return applyThroughCli(operation, profileName)
    if (operation.kind === 'selection') {
      const result = await pluginManager.setBundleEnabled(operation.name, operation.enable)
      if (result?.application === 'failed') return { ok: false, detail: diagnosticOf(result, 'enablement failed'), error: failureOf(result) }
      return { ok: true, detail: `${operation.enable ? 'enabled' : 'disabled'}: ${result?.application ?? 'applied'}` }
    }
    const result = await pluginManager.installBundle(operation.installSpec, { enabled: true })
    const application = result?.application
    if (application === 'failed' || application === 'cancelled' || application === 'overridden') {
      return { ok: false, detail: `${application}: ${diagnosticOf(result, 'no diagnostic')}`, error: failureOf(result) }
    }
    return { ok: true, detail: `${operation.installSpec} → ${application ?? 'applied'}` }
  }

  /**
   * Apply one operation to a profile other than the running one.
   *
   * `dsh plugin --profile <name> add <spec>` writes that profile's
   * `package.json` and lockfile exactly as the in-app plugin page would, and
   * the JSONL audit trail still records what happened. A refusal or a non-zero
   * exit is returned as a failure, so the run stops instead of piling errors up.
   * @param {object} operation planner operation.
   * @param {string} profileName profile to write.
   * @returns {Promise<{ ok: boolean, detail?: string, error?: object }>}
   */
  const applyThroughCli = async (operation, profileName) => {
    const cli = resolveCliEntry()
    if (cli === undefined) {
      return { ok: false, detail: 'the dsh CLI could not be located (DSH_INSTALL_DIR), so the other profile cannot be changed from this host; install the plugin in that profile instead', error: { code: 'cli-missing' } }
    }
    // `dsh plugin` forwards pnpm arguments verbatim, so it can install and
    // remove packages but has no notion of enabling one. Selection is a
    // profile-level setting the manager writes, so leave it to the manager.
    if (operation.kind === 'selection') {
      return { ok: false, detail: `cannot ${operation.enable ? 'enable' : 'disable'} ${operation.name} in ${profileName} from here: enablement is written by the plugin manager of that profile, not by the CLI`, error: { code: 'selection-needs-manager' } }
    }
    const args = ['plugin', '--profile', profileName, 'add', operation.installSpec]
    const { command, args: argv, env } = cliInvocation(cli, args)
    try {
      const child = spawn(command, argv, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      let output = ''
      child.stdout?.on('data', (chunk) => { output += String(chunk) })
      child.stderr?.on('data', (chunk) => { output += String(chunk) })
      const exitCode = await new Promise((resolveExit, rejectExit) => {
        child.on('error', rejectExit)
        child.on('close', (code) => resolveExit(code ?? 1))
      })
      const tail = output.trim().split(/\r?\n/).filter(Boolean).slice(-4).join(' | ')
      if (exitCode !== 0) {
        return { ok: false, detail: `dsh plugin exited ${exitCode}${tail === '' ? '' : `: ${tail}`}`, error: { code: 'cli-failed', exitCode } }
      }
      return { ok: true, detail: `${operation.installSpec ?? operation.name} → applied in ${profileName}${tail === '' ? '' : `: ${tail}`}` }
    } catch (error) {
      return { ok: false, detail: `dsh plugin could not run: ${messageOf(error)}`, error: { code: 'cli-error' } }
    }
  }

  /**
   * Reconcile the two profiles once.
   *
   * @param {object} [options]
   * @param {string} [options.reason] why the sync is running (`manual`, `watch`, `interval`, `startup`).
   * @param {boolean} [options.dryRun] plan without applying.
   * @param {boolean} [options.force] run even when the plugin is disabled.
   * @returns {Promise<object>} the run report.
   */
  const sync = async (options = {}) => {
    // Coalesce callers: the watcher, the timer, and the settings-page button all
    // want "the profiles agree now", so a second request joins the run in flight
    // instead of stacking a second pnpm install on the same profile files.
    if (inFlight !== undefined) return inFlight
    const run = runOnce(options)
    inFlight = run
    try {
      return await run
    } finally {
      if (inFlight === run) inFlight = undefined
    }
  }

  /**
   * One reconciliation pass: plan, then apply through the plugin manager.
   * @param {{ reason?: string, dryRun?: boolean, force?: boolean }} options
   * @returns {Promise<object>} the run report.
   */
  const runOnce = async (options = {}) => {
    const reason = options.reason ?? 'manual'
    settings = resolveSettings(config)
    const startedAt = Date.now()
    if (!settings.enabled && options.force !== true) {
      return { ran: false, reason: 'disabled', operations: [], skipped: [], at: new Date().toISOString() }
    }
    const dryRun = options.dryRun === true || settings.dryRun || settings.allowWrites !== true
    refreshLocations()
    const lock = dryRun ? { ok: true, release: () => {} } : acquireLock()
    if (!lock.ok) {
      audit({ event: 'sync-skipped', reason, detail: lock.reason })
      write(`skipped (${reason}): ${lock.reason}`)
      return { ran: false, reason: lock.busy === true ? 'busy' : 'lock', detail: lock.reason, operations: [], skipped: [], at: new Date().toISOString() }
    }

    try {
      const desktopName = settings.desktopProfile
      const targetName = settings.targetProfile
      if (desktopName === targetName) {
        const detail = `desktopProfile and targetProfile are both "${targetName}"`
        audit({ event: 'sync-skipped', reason, detail })
        return { ran: false, reason: 'invalid-config', detail, operations: [], skipped: [], at: new Date().toISOString() }
      }
      const desktop = readProfile(locations.profiles, desktopName)
      const target = readProfile(locations.profiles, targetName)
      if (desktop.manifestError !== undefined || target.manifestError !== undefined) {
        const detail = [desktop.manifestError, target.manifestError].filter(Boolean).join('; ')
        audit({ event: 'sync-skipped', reason, detail })
        write(`skipped (${reason}): ${detail}`)
        return { ran: false, reason: 'unreadable-profile', detail, operations: [], skipped: [], at: new Date().toISOString() }
      }

      const before = { desktop: fingerprint(desktop), target: fingerprint(target) }
      const plan = planSync({
        mode: settings.mode,
        desktop,
        target,
        targetName,
        excludedBundles: settings.excludedBundles,
        syncSelection: settings.syncSelection,
        versionRule: settings.versionRule,
        enabled: settings.enabled,
      })

      const pluginManager = manager()
      // The manager is only needed for writes that land in the profile this
      // host runs in. A cross-profile write goes through the CLI instead, so a
      // host without the service can still reconcile the other profile.
      const needsManager = !dryRun && plan.operations.some((operation) => {
        const profileName = destinationProfileOf(operation)
        return profileName === undefined || runningProfile === undefined || profileName === runningProfile
      })
      if (needsManager && pluginManager === undefined) {
        const detail = 'the pluginManager service is not available in this host; nothing was changed'
        audit({ event: 'sync-skipped', reason, detail })
        return { ran: false, reason: 'no-manager', detail, operations: plan.operations, skipped: plan.skipped, at: new Date().toISOString() }
      }

      /** @type {object[]} */
      const applied = []
      if (!dryRun) {
        for (const operation of plan.operations) {
          const outcome = await applyOperation(operation, pluginManager)
          applied.push({ ...operation, ok: outcome.ok, detail: outcome.detail, error: outcome.error })
          write(`${outcome.ok ? 'applied' : 'failed'}: ${describeOperation(operation)}${outcome.detail === undefined ? '' : ` (${outcome.detail})`}`)
          if (!outcome.ok) break // a failed install leaves the profile unchanged; the next run retries
        }
      }

      const failed = applied.some((operation) => operation.ok === false)

      const report = {
        ran: true,
        reason,
        dryRun,
        at: new Date().toISOString(),
        mode: settings.mode,
        target: targetName,
        operations: plan.operations,
        skipped: plan.skipped,
        applied,
        changed: applied.some((operation) => operation.ok),
        failed,
        before,
        after: { desktop: fingerprint(readProfile(locations.profiles, desktopName)), target: fingerprint(readProfile(locations.profiles, targetName)) },
      }
      audit({
        event: 'sync',
        reason,
        dryRun,
        mode: settings.mode,
        target: targetName,
        changed: report.changed,
        failed: report.failed,
        planned: plan.operations.map((operation) => describeOperation(operation)),
        applied: applied.map((operation) => `${operation.ok ? 'ok' : 'failed'}: ${describeOperation(operation)}`),
        failures: applied.filter((operation) => operation.ok === false).map((operation) => ({ operation: describeOperation(operation), detail: operation.detail, error: operation.error })),
        skipped: plan.skipped,
      })
      if (!dryRun && plan.operations.length === 0) write(`nothing to do (${reason}): ${plan.considered} plugin(s) already agree`)
      else if (!dryRun && !report.failed && report.changed) write(`reconciled (${reason}): ${applied.length} change(s)`)
      lastRun = report
      lastRunAt = startedAt
      return report
    } catch (error) {
      const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      audit({ event: 'sync-error', reason, detail })
      write(`error (${reason}): ${detail}`)
      return { ran: false, reason: 'error', detail, operations: [], skipped: [], at: new Date().toISOString() }
    } finally {
      lock.release()
    }
  }

  /** @type {object | undefined} */
  let lastRun
  /** The previous run's start time, used to skip a catch-up that has nothing new to see. */
  let lastRunAt = 0
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let interval
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let debounce
  /** @type {Array<() => void>} */
  const stopHandles = []
  /** @type {Promise<object> | undefined} */
  let inFlight

  /** Schedule one debounced sync after a watched file changes. */
  const onWatchChange = () => {
    if (debounce !== undefined) clearTimeout(debounce)
    debounce = setTimeout(() => {
      debounce = undefined
      void sync({ reason: 'watch' })
    }, settings.watchDebounceMs)
    debounce.unref?.()
  }

  /** Watch both profile manifests; a rename (atomic save) re-establishes the watcher. */
  const startWatcher = () => {
    if (stopHandles.length > 0 || !settings.watch) return
    const watchOne = (path) => {
      try {
        const fsService = ctx?.get?.('fs')
        if (fsService !== undefined && typeof fsService.watch === 'function' && typeof fsService.resolve === 'function') {
          // The fs service knows which file the path really names (overlays,
          // sandbox mappings), so prefer it; `watchFile` is the fallback when it
          // refuses the path or the host exposes no fs service at all.
          const controller = new AbortController()
          stopHandles.push(() => controller.abort())
          fsService.resolve(path)
            .then((target) => fsService.watch(target, () => onWatchChange(), controller.signal))
            .then((close) => { if (close !== undefined) stopHandles.push(() => void close()) })
            .catch(() => { if (!controller.signal.aborted) watchLocal(path) })
          return
        }
      } catch {
        // Fall through to node:fs.
      }
      watchLocal(path)
    }
    const watchLocal = (path) => {
      try {
        const handle = watchFile(path)
        handle.on('error', () => { /* the interval covers a profile that moved or vanished */ })
        stopHandles.push(() => handle.close())
      } catch {
        // A profile directory that does not exist yet is covered by the interval.
      }
    }
    watchOne(join(locations.profiles, settings.desktopProfile, 'package.json'))
    watchOne(join(locations.profiles, settings.targetProfile, 'package.json'))
  }

  /**
   * Re-establish the watcher after a settings change.
   *
   * The watcher only ever observes two file paths, and both names are part of
   * the settings, so a reload closes the old handles and opens new ones.
   */
  const refresh = () => {
    stop()
    settings = resolveSettings(config)
    start()
  }

  /** Start watching and the periodic catch-up timer. */
  const start = () => {
    settings = resolveSettings(config)
    if (!settings.enabled) return
    startWatcher()
    const periodMs = settings.intervalMinutes * 60_000
    if (interval === undefined && periodMs > 0) {
      interval = setInterval(() => {
        const blocked = lastRunBlocked()
        if (blocked) return
        void sync({ reason: 'interval' })
      }, periodMs)
      interval.unref?.()
    }
    // One catch-up run shortly after boot reconciles whatever changed while the
    // other host was closed; the short delay keeps startup off the critical
    // path. Nothing new means nothing to reconcile — an unchanged profile
    // directory would otherwise cost a lock and an audit line on every restart.
    const kick = setTimeout(() => {
      if (profilesMovedSince(lastRunAt)) void sync({ reason: 'startup' })
      else write('startup catch-up skipped: neither profile manifest changed since the last run')
    }, 15_000)
    kick.unref?.()
  }

  /**
   * Whether either profile manifest was written after a moment in time.
   * @param {number} since epoch milliseconds.
   */
  const profilesMovedSince = (since) => {
    if (since === 0) return true // no run in this process: read the profiles once
    for (const name of [settings.desktopProfile, settings.targetProfile]) {
      try {
        if (statSync(join(locations.profiles, name, 'package.json')).mtimeMs > since) return true
      } catch {
        return true // a missing manifest is a reason to look, not to skip
      }
    }
    return false
  }

  /** Whether the previous run failed, so the interval backs off instead of retrying hot. */
  const lastRunBlocked = () => lastRun?.failed === true

  /** Stop watching and clear timers. */
  const stop = () => {
    if (debounce !== undefined) { clearTimeout(debounce); debounce = undefined }
    if (interval !== undefined) { clearInterval(interval); interval = undefined }
    for (const dispose of stopHandles.splice(0)) {
      try { dispose() } catch { /* already closed */ }
    }
  }

  return {
    sync,
    start,
    stop,
    refresh,
    history,
    get settings() { return settings },
    get locations() { return locations },
    status: () => ({
      enabled: settings.enabled,
      mode: settings.mode,
      targetProfile: settings.targetProfile,
      desktopProfile: settings.desktopProfile,
      versionRule: settings.versionRule,
      dryRun: settings.dryRun,
      watching: stopHandles.length > 0,
      intervalMinutes: settings.intervalMinutes,
      profilesDir: locations.profiles,
      lockPath: lockPath(),
      logPath: logPath(),
      running: inFlight !== undefined,
      lastRun,
    }),
  }
}

/** The audit file's current size, or zero when it does not exist yet. */
function statSize(path) {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

/** Resolve a user-supplied profile name against the profiles directory. */
export function resolveProfileDir(profilesDir, name) {
  return resolve(profilesDir, name)
}

export { planSync, profileState, installSpecOf, describeOperation }