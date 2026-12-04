# Plugin Sync — details

Everything the [README](../README.md) only summarised.

## Two processes, one home directory

The Desktop app and a `dsh web` host are separate Node processes. Each is
started with its own `DSH_PROFILE`, and each resolves its profile directory from
the shared `DSH_HOME`:

```
$DSH_HOME/
  profiles/
    desktop/            Desktop app profile
      package.json      dependencies + dsh.profile.bundles
      pnpm-lock.yaml    the versions those dependencies really resolved to
      cordis.patch.yml  model providers, MCP servers, loaded rows
    web/                `dsh web` profile, same shape
  plugin-sync/
    sync.log            audit log written by this plugin
    sync.lock           single-writer lock shared by both processes
```

Because the two profiles are just directories under one home, the processes can
both *read* each other's files but neither one owns the other's. Nothing in DSH
watches the other profile, which is why a plugin installed on one side is
invisible to the other until something reconciles them. That is the job of this
bundle.

The plugin deliberately runs in **whichever host is up** rather than in a
dedicated helper process: only a running host holds the `pluginManager` service,
and the manager is the only thing that may write a profile's `package.json` and
lockfile safely.

## What a run does

```
read desktop package.json + pnpm-lock.yaml ─┐
                                             ├─> plan (pure, lib/planner.mjs)
read web     package.json + pnpm-lock.yaml ─┘
                                             │
                        operations            │  skipped + reason
                                             ▼
                          pluginManager.installBundle(spec, { enabled: true })
                          pluginManager.setBundleEnabled(name, enabled)
                                             │
                                    profile rewritten by DSH,
                                    reload decided by DSH
```

1. **Read.** Both manifests and both lockfiles. The locked version is the
   source of truth for “what is installed”; the declared range only matters for
   specs with no lock entry.
2. **Plan.** `planSync()` decides, in this order: exclude installation bundles →
   copy one-sided plugins → compare installed versions on two-sided plugins →
   mirror bundle enablement. Local links and unreadable specs are reported as
   `skipped` with a reason, never copied.
3. **Apply.** Each operation goes through `pluginManager.installBundle`
   (`${name}@${version}`, `{ enabled: true }`) or `setBundleEnabled`. A failed
   application stops the run: the manager has already restored the profile, and
   the next tick retries instead of stacking a second install on top.
4. **Record.** One JSONL line in `sync.log`; the report is also returned to the
   caller (the tool, the CLI, or the log).

Nothing is applied when `dryRun` is on, and nothing is applied unless
`allowWrites` is `true` — both default to "no writes" (see *Why two switches*
below). Nothing is applied when the plugin is disabled either — a disabled
plugin still answers `status`.

## Triggers

| Trigger | When | Notes |
| --- | --- | --- |
| `watch` | either profile's `package.json` changes | debounced by `watchDebounceMs` (default 3 s) so one install is one run |
| `manager` | this host's plugin manager completes an operation | instant signal; the watcher covers the other host |
| `startup` | 15 s after the host loads the plugin | skipped when neither manifest is newer than the last run |
| `interval` | every `intervalMinutes` (default 10) | the fallback for anything the watch missed; skipped when the last run failed |
| `tool` / `cli` | on demand | `plugin_sync { action: "sync" }` or `node bin/cli.mjs sync` |

The watcher uses the host's `fs` service when it exists (it knows about
overlays and sandbox mappings) and falls back to `node:fs` `watchFile`. Both are
`unref`ed, so neither keeps the process alive.

## The lock

`sync.lock` holds `{ pid, id, at }`. A sync that finds a live owner backs off and
reports `reason: "busy"`; a lock whose pid no longer exists is reclaimed, so a
crash during a sync cannot freeze the feature. Claims are verified by re-reading
the file — `writeFileSync(..., { flag: 'wx' })` alone is not enough on Windows,
where an existing file can be reopened and truncated instead of raising
`EEXIST`.

Two hosts may both want to sync at the same moment (one from a watch, one from
its interval). The lock means one of them does the work and the other finds
nothing left to do on its next attempt.

## The audit log

`sync.log` is JSONL, one object per line:

```json
{"at":"2026-11-24T09:17:11.812Z","event":"sync","reason":"watch","dryRun":true,
 "mode":"push","target":"web","changed":false,"failed":false,
 "planned":["install dshmarket@1.80.0 into web (present on desktop)"],
 "applied":[],
 "skipped":[]}
```

`event` is one of `sync`, `sync-skipped` (disabled, busy, unreadable profile, no
manager) or `sync-error`. The file rotates to `sync.log.1` once it passes
`logMaxBytes`.

## Configuration

Every field, its default, and what it changes:

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch. Off disables the watcher, the timer and the tool. |
| `mode` | `'push'` | `push` = desktop → target, `pull` = target → desktop, `merge` = both. |
| `desktopProfile` | `'desktop'` | The reference profile. Any profile name works. |
| `targetProfile` | `'web'` | The profile `push` writes to. |
| `versionRule` | `'lower-wins'` | `lower-wins` always takes the higher build; `newer-wins` refuses an upgrade that violates the older side's range (`skipped: version-pin`). |
| `syncSelection` | `true` | Also mirror `disabledPlugins`/`unselectedBundles` so a bundle switched off on one side is switched off on the other. |
| `syncDeletions` | `false` | Reserved: removal is not implemented in v1 — the plugin only adds and upgrades. |
| `watch` | `true` | Watch both manifests. |
| `watchDebounceMs` | `3000` | Quiet period after a watched change. |
| `intervalMinutes` | `10` | Fallback catch-up period; `0` disables it. |
| `excludedBundles` | `[]` | Extra package names never synced (the installation's own bundles are always excluded). |
| `logMaxBytes` | `262144` | Audit log rotation threshold. |
| `dryRun` | `true` | Plan and log, change nothing. |
| `allowWrites` | `false` | Second switch for writing: a run writes only when `dryRun` is `false` **and** `allowWrites` is `true`. |

Set them in the profile's `cordis.patch.yml`:

```yaml
- id: plugin-sync
  config:
    mode: merge
    versionRule: newer-wins
    intervalMinutes: 5
    dryRun: false
    allowWrites: true
    excludedBundles:
      - only-on-this-machine
```

### Why two switches

A running host caches the configuration object it validated at boot: changing a
default in the source does not reach a live process, and the plugin's hot reload
reloads the module without re-reading config. Whether a run may write therefore
cannot rest on a single boolean that might be stale. `allowWrites` only becomes
`true` when someone writes it into the config on purpose, so a stale or partial
config leaves the plugin planning instead of writing.

A patch row that matches the plugin's id **replaces** that row's whole config, so
spell out the fields you want rather than assuming the defaults survive.

## CLI

```
node bin/cli.mjs status [--json]
node bin/cli.mjs plan   [--mode push|pull|merge] [--desktop NAME] [--target NAME]
                        [--version-rule lower-wins|newer-wins] [--no-selection] [--json]
node bin/cli.mjs sync   [--apply]
```

`plan` and `status` read the profiles from `$DSH_HOME` (or `~/.dsh`) with no host
attached. `sync` without `--apply` produces the plan and changes nothing; with
`--apply` it writes through `dsh plugin --profile <name>`, the same pnpm path the
manager forwards to, so the *other* profile can be reconciled with no host
running. A write into the profile the caller itself lives in still needs the
manager, and is reported as `selection-needs-manager` / refused rather than
half-done. Exit codes: `0` clean, `1` a run failed, `2` a configuration problem.

## Failure modes and what they look like

| Symptom | Meaning |
| --- | --- |
| `did not run (disabled)` | `enabled: false` in the config. |
| `did not run (busy)` | The other host (or a previous run) still holds the lock. |
| `did not run (unreadable-profile)` | One profile has no readable `package.json`; the detail names the file. |
| `did not run (no-manager)` | Only possible in the CLI / a host without the plugin manager; run it inside DSH. |
| `skipped: local-spec` | A `file:`/`link:` plugin, which cannot meaningfully cross profiles. |
| `skipped: version-pin` | `newer-wins` refused: the upgrade is outside the other side's declared range. |
| `skipped: unknown-version` | Neither the lockfile nor the declaration names a version to install. |
| `FAILED: <name>` | The manager refused or failed the install; the profile is unchanged and the next run retries. |

## Why not a background service?

A plugin that outlives the host would need its own supervision, its own copy of
the DSH runtime, and a way to reload profiles it does not own. Running inside a
host costs nothing while the host is closed, and the interval + startup catch-up
already cover the case where the two hosts are never open at the same time.
