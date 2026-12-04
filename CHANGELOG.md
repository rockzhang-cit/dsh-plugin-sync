# Changelog

## 0.1.0 — 2026-12-04

First release.

- Reconciles the bundle layer (profile `dependencies` plus `dsh.profile.bundles`)
  of two DSH profiles; desktop (or web) is the reference side.
- Plans `install`, `upgrade`, `downgrade` and selection changes; compares the
  **locked** versions, never registry ranges, so a sync cannot upgrade on its
  own and cannot ping-pong.
- Writes through the running host's `pluginManager` when the destination is the
  profile the host lives in, and through `dsh plugin --profile <name>` when it
  is not — the same pnpm path the manager forwards to.
- Locates an Electron-bundled CLI (`app.asar`) by launching the desktop binary
  with `ELECTRON_RUN_AS_NODE=1`, since a plain Node process cannot read inside
  an asar archive.
- Dry run by default: writing needs both `dryRun: false` and `allowWrites: true`,
  so a stale cached config can never write.
- File watcher with a debounce window plus an interval fallback; single-flight
  lock; JSONL audit log with size-based rotation.
- CLI that needs no host: `status`, `plan`, `sync` (plan) and `sync --apply`.
- Never touches `cordis.patch.yml`, model settings, `link:`/`file:` specs, or
  bundles shipped with DSH itself.
- 33 tests covering the planner, the runtime and the tool surface.

Known limitation: removals are not propagated. Uninstalling on one side leaves
the other side as it is, on purpose — see the security note in the README.
