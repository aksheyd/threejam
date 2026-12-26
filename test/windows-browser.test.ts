import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { ROOT } from '../src/package.ts'
import { CHROME } from './chrome.ts'

test('stopping a Windows browser hides only taskkill errors for processes that already ended', () => {
  const module = pathToFileURL(join(ROOT, 'src', 'windows-browser.ts')).href
  const script = `
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { watchWindowsBrowser } from ${JSON.stringify(module)}

const browser = childProcess.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
await new Promise((done) => browser.once('spawn', done))
const gone = 'ERROR: The process with PID 5492 (child process of PID 10984) could not be terminated.\\r\\nReason: There is no running instance of the task.\\r\\r\\n'
const denied = 'ERROR: The process with PID 5493 (child process of PID 10984) could not be terminated.\\r\\nReason: Access is denied.\\r\\n'
const unsupported = 'ERROR: The process with PID 5494 (child process of PID 10984) could not be terminated.\\r\\nReason: The operation attempted is not supported.\\r\\r\\n'
const rootUnsupported = 'ERROR: The process with PID 10984 could not be terminated.\\r\\nReason: The operation attempted is not supported.\\r\\n'
let output = gone + unsupported
let status = 128
const calls = []
childProcess.spawnSync = (command, options) => {
  calls.push([command, options.shell])
  return { status, signal: null, stdout: Buffer.from('stopped'), stderr: Buffer.from(output) }
}
childProcess.execSync = (command) => {
  calls.push([command, 'original'])
  return Buffer.from('original')
}
watchWindowsBrowser(browser)
const command = 'taskkill /pid ' + browser.pid + ' /T /F'
assert.throws(() => childProcess.execSync(command), (error) => error.status === 128)
output = gone + unsupported + denied + rootUnsupported
assert.throws(() => childProcess.execSync(command), (error) => error.status === 128)
output = 'warning\\r\\n'
status = 0
assert.equal(childProcess.execSync(command).toString(), 'stopped')
assert.equal(childProcess.execSync('taskkill /pid 999999999 /T /F').toString(), 'original')
assert.deepEqual(calls, [[command, true], [command, true], [command, true], ['taskkill /pid 999999999 /T /F', 'original']])
browser.kill()
await new Promise((done) => browser.once('exit', done))
assert.equal(childProcess.execSync(command).toString(), 'original')
`
  // Windows can refuse to start a process with this script on its command line.
  const result = spawnSync(process.execPath, ['--input-type=module', '-'], { input: script, encoding: 'utf8', timeout: 10_000 })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, 'ERROR: The process with PID 5493 (child process of PID 10984) could not be terminated.\r\nReason: Access is denied.\r\nERROR: The process with PID 10984 could not be terminated.\r\nReason: The operation attempted is not supported.\r\nwarning\r\n')
})

test('launching a browser registers it for Windows shutdown after Node sets its arguments', { skip: !CHROME && 'needs Chrome', timeout: 60_000 }, () => {
  const shot = pathToFileURL(join(ROOT, 'src', 'shot.ts')).href
  const chrome = pathToFileURL(join(ROOT, 'src', 'chrome.ts')).href
  const dir = mkdtempSync(join(tmpdir(), 'threejam-windows-browser-'))
  try {
    const script = `
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { launchChrome } from ${JSON.stringify(shot)}
import { removeProfile } from ${JSON.stringify(chrome)}

// Report Windows only while Node announces a child, until it sets the child's arguments, so the browser itself starts as it does on this system.
const platform = Object.getOwnPropertyDescriptor(process, 'platform')
const announce = ({ process: child }) => {
  if (platform.value === 'win32') return
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
  Object.defineProperty(child, 'spawnargs', {
    configurable: true,
    get() { return undefined },
    set(value) {
      Object.defineProperty(process, 'platform', platform)
      Object.defineProperty(child, 'spawnargs', { value, writable: true, configurable: true, enumerable: true })
    },
  })
}
subscribe('child_process', announce)
const original = childProcess.execSync
const profile = ${JSON.stringify(join(dir, 'profile'))}
let browser
try {
  browser = await launchChrome(${JSON.stringify(CHROME)}, { profile, temp: ${JSON.stringify(dir)} })
  assert.notEqual(childProcess.execSync, original)
  const calls = []
  childProcess.spawnSync = (command) => {
    calls.push(command)
    return { status: 128, signal: null, stdout: Buffer.from(''), stderr: Buffer.from('ERROR: The process "' + browser.process().pid + '" not found.\\r\\n') }
  }
  const command = 'taskkill /pid ' + browser.process().pid + ' /T /F'
  assert.throws(() => childProcess.execSync(command), (error) => error.status === 128)
  assert.deepEqual(calls, [command])
} finally {
  unsubscribe('child_process', announce)
  Object.defineProperty(process, 'platform', platform)
  await browser?.close()
  removeProfile(profile)
}
`
    const result = spawnSync(process.execPath, ['--input-type=module', '-'], { input: script, encoding: 'utf8', timeout: 50_000, killSignal: 'SIGKILL' })
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    assert.equal(result.stderr, '')
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
