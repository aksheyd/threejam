import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { ROOT } from '../src/package.ts'

test('a cancelled Windows sandbox settles when it exits, even if its pipes remain open', () => {
  const module = pathToFileURL(join(ROOT, 'src', 'sandbox-process.ts')).href
  const script = `
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { once } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'

const platform = Object.getOwnPropertyDescriptor(process, 'platform')
Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
const original = childProcess.spawn
let runner
let held
childProcess.spawn = () => {
  runner = original(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'pipe' })
  const emit = runner.emit
  // Keep the close event back, as when another process still holds the sandbox's pipes.
  runner.emit = function (event, ...args) {
    if (event === 'close') {
      held = args
      return false
    }
    return emit.call(this, event, ...args)
  }
  runner.release = () => { if (held !== undefined) emit.call(runner, 'close', ...held) }
  return runner
}
syncBuiltinESMExports()

const { inChild } = await import(${JSON.stringify(module)})
const cancel = new AbortController()
const keep = setInterval(() => {}, 1000)
try {
  const run = inChild({ code: '', request: '{}', timeout: 10000, cancel: cancel.signal })
  const rejected = assert.rejects(run, { message: 'the run was cancelled' })
  await once(runner, 'spawn')
  cancel.abort()
  await Promise.race([
    rejected,
    new Promise((_, fail) => setTimeout(() => fail(new Error('the cancelled sandbox kept waiting for its pipes')), 5000).unref()),
  ])
  assert.equal(runner.stdout.destroyed, true)
  assert.equal(runner.stderr.destroyed, true)
} finally {
  clearInterval(keep)
  runner?.kill('SIGKILL')
  runner?.release()
  Object.defineProperty(process, 'platform', platform)
}
`
  const result = spawnSync(process.execPath, ['--input-type=module', '-'], { input: script, encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
})
