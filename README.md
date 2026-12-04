# dsh-plugin-sync

Keep the plugins of two DeepSeek Harness profiles in step — by default, install
something in the Desktop app and it appears in the `web` profile a few seconds
later.

[中文说明](./README.zh.md)

## Why

The Desktop app and a `dsh web` host each run from their own profile directory
(`$DSH_HOME/profiles/<name>`). They share the home directory, so both can *see*
each other's `node_modules`, but nothing reconciles them: a plugin installed in
one profile is invisible to the other, and an upgrade on one side strands the
other on the old build. Doing it by hand means remembering which of the two you
installed something into, every time.

This bundle closes that gap. It runs inside whichever host is up, watches both
profile manifests, and asks *that host's* plugin manager to reconcile them. The
write path is the same one the “Add plugin” button uses, so the lockfile, the
`dsh.profile.bundles` list, and the reload afterwards are all managed by DSH —
no hand-edited `package.json`.

## What it syncs

Only the **bundle layer** of a profile:

| Synced | Not synced |
| --- | --- |
| `dependencies` in the profile `package.json` | `cordis.patch.yml` (model providers, locale, MCP servers, UI rows) |
| `dsh.profile.bundles` — which bundles are loaded | `dsh.profile.unselectedBundles` / `disabledPlugins` (only mirrored, never invented) |
| the concrete locked version of each plugin | installed plugin *settings*, sessions, credentials |
| a bundle's enabled/disabled state (`syncSelection`) | anything outside `$DSH_HOME/profiles` |

Rules it applies to that layer:

- **User-added plugins only.** The installation's own bundles
  (`@deepseek-ai/dsh-base`, `@deepseek-ai/dsh-web-app`,
  `@deepseek-ai/dsh-experimental-plugin-market-bundle`) are excluded, so a
  difference the installation owns is never “corrected”. Add more names with
  `excludedBundles`.
- **Present on one side only → installed on the other**, at the version the
  source profile actually locked, not at whatever the range resolves to today.
- **Same build on both sides → nothing happens**, even when the two ranges
  differ (`^1.2.3` vs `~1.2.3` is not a disagreement). Comparing *installed*
  versions rather than ranges is what stops the two hosts from rewriting each
  other forever.
- **Different builds → converge on the higher one** (`versionRule: lower-wins`).
  Set `newer-wins` to refuse an upgrade that violates the older side's own pin.
- **`file:` / `link:` declarations never travel.** A local link names one
  machine's checkout; copying it would point the other profile at a directory
  that may not be the same package. Reported as `skipped: local-spec`.
- **A failed install stops the run.** The manager restores the profile, the
  failure is logged, the retry happens on the next tick.

## Modes

| `mode` | Direction |
| --- | --- |
| `push` (default) | desktop → target profile (`web`). Desktop is the reference. |
| `pull` | target profile → desktop. |
| `merge` | both directions: either side's additions and the higher version win. |

`push` is the default because that is the case that prompted the plugin: you
install in the Desktop app, and the web profile should catch up.

## Install

The plugin is a bundle: installing it means adding it to a profile's bundle
list, which DSH does for you.

From a checkout (development):

```
dsh plugin --profile desktop add file:<path to your checkout>
```

or, inside DSH, use the plugin manager with the absolute directory path. A local
directory install links the checkout, so edits there are picked up by a reload
rather than a reinstall.

Then **install it in both profiles that should sync**. The plugin runs in the
host that is up and reconciles both profiles on disk, so one install is usually
enough — but installing it in both means the sync keeps working whichever host
you have open, and neither profile gets a stale view when the other one is
closed.

## Configure

Settings live in the profile's `cordis.patch.yml`, under the `plugin-sync` row:

```yaml
- id: plugin-sync
  config:
    mode: merge            # push | pull | merge
    versionRule: lower-wins
    syncSelection: true
    watch: true
    intervalMinutes: 10
    dryRun: false          # default: true
    allowWrites: true      # default: false
```

### It changes nothing by default

A freshly installed plugin only *records* what it would do. Real writes need both
switches at once, which is deliberate:

- `dryRun: false`
- `allowWrites: true`

Either one alone is still a dry run. The reason is that a running host caches the
configuration object it validated at boot, so flipping a default in the source
does not take effect in a live process; a write therefore requires both switches
to be set explicitly. Check the first plan with
`plugin_sync { action: "sync", dryRun: true }` before turning writes on.

See [detail/DETAIL.md](./detail/DETAIL.md) for every field, the triggers, the
lock and log files, and the CLI.

Full access is required to install a bundle, so the first sync inside a
restricted session will report `pluginManager` denials in the audit log; run it
once from a full-access host (the Desktop app) to reconcile.

## Use it from an agent

The bundle registers one tool, `plugin_sync`:

- `plugin_sync { action: "status" }` — where it is pointed, whether it is
  watching, and what the last run did.
- `plugin_sync { action: "sync", dryRun: true }` — what a sync would change.
- `plugin_sync { action: "sync" }` — reconcile now.

## CLI, without a host

```
node bin/cli.mjs status
node bin/cli.mjs plan                 # read both profiles, print the operations
node bin/cli.mjs plan --mode merge --json
node bin/cli.mjs sync                 # sync, but plan only: add --apply to write
node bin/cli.mjs sync --apply         # reconcile now, without a host
```

`plan` is a pure read and is the safe way to see what the plugin would do.
`sync --apply` writes through `dsh plugin --profile <name>` — the same pnpm path
the plugin manager forwards to — so the other profile can be reconciled while no
second host is running. A write into the profile the CLI itself would be
running in needs the manager, so the plugin does that inside the host instead.

## Files it touches

| Path | Purpose |
| --- | --- |
| `$DSH_HOME/profiles/<name>/package.json`, `pnpm-lock.yaml` | read to plan; written **only** by the plugin manager |
| `$DSH_HOME/plugin-sync/sync.log` | JSONL audit log, one line per run (rotates to `.1`) |
| `$DSH_HOME/plugin-sync/sync.lock` | cross-host single-writer lock, reclaimed when its pid is gone |

## Tests

```
node test/run.mjs
```

(The files are imported in one process rather than run with `node --test`,
because a sandboxed host may refuse the child process `node --test` spawns per
file.)

## License

MIT