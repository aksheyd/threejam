// Time limits and shutdown of the bundler service.
import { ChildProcess } from 'node:child_process'
import { subscribe } from 'node:diagnostics_channel'
import { constants as osConstants } from 'node:os'
import * as esbuild from 'esbuild'
import { UsageError } from './errors.ts'
import { LimitError } from './sandbox-process.ts'

export const DEFAULT_TIMEOUT = 30

// A day: Node's timers can't wait past about 24.8 days, and a longer one fires at once.
export const MAX_TIMEOUT = 86_400

export function timeLimit(seconds = DEFAULT_TIMEOUT): number {
  if (!(seconds > 0 && seconds <= MAX_TIMEOUT)) throw new UsageError(`--timeout must be a number of seconds above 0, up to ${MAX_TIMEOUT}, got ${seconds}`)
  return seconds
}

// esbuild's service, which its API starts without saying which child it is. Node announces a child before it has its arguments.
let service: ChildProcess | undefined

// esbuild's service shares this process's stderr, and while it watches files or has a build under way it can outlive this process, holding that stderr and even writing to it, so it goes as this process exits or a signal ends it. It's killed before esbuild.stop closes its stdin, since partway through a build that alone can leave it deadlocked, and then it prints so.
export function stopEsbuild(): void {
  service?.kill('SIGKILL')
  void esbuild.stop()
}

subscribe('child_process', (message) => {
  if (typeof message !== 'object' || message === null || !('process' in message) || !(message.process instanceof ChildProcess)) return
  const child = message.process
  child.once('spawn', () => {
    if (child.spawnargs.includes(`--service=${esbuild.version}`)) service = child
  })
})

process.on('exit', stopEsbuild)

// The bundles esbuild's service has under way, and those of them that have run past their time limit.
const bundling = new Set<Promise<unknown>>()

const overdue = new Set<Promise<unknown>>()

// The least time a bundle gets, however short --timeout is: on a busy machine a bundle can take seconds, and --timeout is for the game's code.
export const BUNDLE_FLOOR = 30
let bundleFloor = BUNDLE_FLOOR

// Tests lower the floor, so a bundle that waits on a FIFO fails within a second; a test that runs the CLI does so through an --import of its own.
export function setBundleFloor(seconds: number): void {
  bundleFloor = seconds
}

// esbuild reads each file a bundle takes in, and the package.json, tsconfig.json, and jsconfig.json files in the folders it resolves through, so one that never ends, like a FIFO nothing writes to, would hold the bundle for good. Past its time limit, the longer of the floor and the command's --timeout, the bundle fails, and esbuild's service is killed, which ends it.
export function bundleWithin<T>(bundle: Promise<T>, timeout: number): Promise<T> {
  const seconds = Math.max(bundleFloor, timeout)
  const floor = bundleFloor
  bundling.add(bundle)
  const ended = () => {
    bundling.delete(bundle)
    overdue.delete(bundle)
    reclaim()
  }
  bundle.then(ended, ended)
  return new Promise((done, fail) => {
    const late = setTimeout(() => {
      overdue.add(bundle)
      fail(new LimitError('TIMEOUT', `bundling the game ran past its ${seconds} s time limit, the longer of ${floor} s and --timeout; a file it reads may never end, like a FIFO, or allow more time with a longer --timeout`))
      reclaim()
    }, Math.min(Math.ceil(seconds * 1000), 2 ** 31 - 1))
    bundle.then(
      (value) => {
        clearTimeout(late)
        done(value)
      },
      (error: unknown) => {
        clearTimeout(late)
        fail(error)
      },
    )
  })
}

// Killing esbuild's service ends every bundle it has, as an MCP server's calls can share it, so it goes only once each of them has run past its limit; those then never settle.
const afterReclaim: Array<() => void> = []

function reclaim(): void {
  if (overdue.size === 0 || [...bundling].some((bundle) => !overdue.has(bundle))) return
  bundling.clear()
  overdue.clear()
  stopEsbuild()
  for (const done of afterReclaim.splice(0)) done()
}

// Ends esbuild's service for a watched rebuild that ran past its time limit, once every other bundle has ended or run past its own limit.
export function stopOverdueEsbuild(): Promise<void> {
  return new Promise((done) => {
    const stalled = Promise.resolve()
    bundling.add(stalled)
    overdue.add(stalled)
    afterReclaim.push(done)
    reclaim()
  })
}

export function bundleLimit(timeout?: number): number {
  return Math.max(bundleFloor, timeLimit(timeout))
}

// Ends this process as the signal would have, once what else listens for it, like shots cleaning up after it, is done and calls this again. On macOS and Linux the signal this process sends itself does that. On Windows a process can't send itself SIGHUP, and SIGINT or SIGTERM end it at once with 1, so there what else listens hears the signal from here, and once nothing does, the process exits with the code a shell gives a process the signal ended.
export function endBy(signal: NodeJS.Signals): void {
  stopEsbuild()
  if (process.platform !== 'win32') process.kill(process.pid, signal)
  else if (process.listenerCount(signal) > 0) process.emit(signal, signal)
  else process.exit(128 + osConstants.signals[signal])
}
