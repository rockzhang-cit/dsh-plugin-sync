/**
 * Run all test files in one process, each with its own `DSH_HOME`.
 *
 * `node --test` spawns one child process per test file, and a sandboxed host may
 * deny that spawn (EPERM). Importing each file here keeps the same `node:test`
 * assertions without a subprocess.
 *
 * `node:test` runs a file's tests only after that module finishes evaluating, so
 * a loop that changes `DSH_HOME` between imports would leave every file looking
 * at the last home. The home is therefore handed to each file through
 * `DSH_PLUGIN_SYNC_TEST_HOME`, which the files apply inside their own test
 * bodies, when they actually run. Nothing is deleted here: the temporary
 * directories belong to the operating system's cleanup once the run ends.
 *
 * @module dsh-plugin-sync/test/run
 */

import { mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const directory = dirname(fileURLToPath(import.meta.url))
const files = readdirSync(directory)
  .filter((name) => name.endsWith('.test.mjs'))
  .sort()

const only = process.argv.slice(2).filter((argument) => !argument.startsWith('-'))
const selected = only.length === 0 ? files : files.filter((file) => only.some((name) => file.includes(name)))

for (const file of selected) {
  process.env.DSH_PLUGIN_SYNC_TEST_HOME = mkdtempSync(join(tmpdir(), 'dsh-plugin-sync-run-'))
  await import(pathToFileURL(join(directory, file)).href)
}