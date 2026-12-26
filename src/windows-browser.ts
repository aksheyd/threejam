// Puppeteer's taskkill writes directly to stderr, even when a browser process ended before taskkill reached it.
import childProcess, { type ChildProcess } from 'node:child_process'
import { writeSync } from 'node:fs'

const browsers = new Map<number, ChildProcess>()
let installed = false

export function watchWindowsBrowser(browser: ChildProcess): void {
  const pid = browser.pid
  if (pid === undefined || browser.exitCode !== null || browser.signalCode !== null) return
  browsers.set(pid, browser)
  browser.once('exit', () => {
    if (browsers.get(pid) === browser) browsers.delete(pid)
  })
  if (installed) return
  installed = true
  const original = childProcess.execSync
  const execSync = (command: string, options?: childProcess.ExecSyncOptions): string | Buffer => {
    const match = options === undefined ? /^taskkill \/pid (\d+) \/T \/F$/.exec(command) : null
    if (match === null || !browsers.has(Number(match[1]))) return original(command, options as childProcess.ExecSyncOptionsWithBufferEncoding)
    const result = childProcess.spawnSync(command, { shell: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const stderr = result.stderr ?? Buffer.alloc(0)
    // Chrome's child processes can end while taskkill stops the tree, and Windows then reports some of them as unsupported.
    const remaining = Buffer.from(stderr.toString('latin1').replace(/ERROR: The process with PID \d+(?: \(child process of PID \d+\))? could not be terminated\.\r*\nReason: There is no running instance of the task\.\r*(?:\n|$)|ERROR: The process with PID \d+ \(child process of PID \d+\) could not be terminated\.\r*\nReason: The operation attempted is not supported\.\r*(?:\n|$)|ERROR: The process "\d+" not found\.\r*(?:\n|$)/g, ''), 'latin1')
    if (remaining.length > 0) writeSync(2, remaining)
    if (result.error !== undefined) throw result.error
    if (result.status !== 0) throw Object.assign(new Error(`Command failed: ${command}`), { status: result.status, signal: result.signal, stdout: result.stdout, stderr })
    return result.stdout
  }
  childProcess.execSync = execSync as typeof childProcess.execSync
}
