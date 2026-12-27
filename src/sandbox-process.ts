// Runs bundled games in sandbox processes and reads their results.
import { ChildProcess, execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { SourceMap } from 'node:module'
import { delimiter, join, resolve } from 'node:path'
import { GameError, RunError, UsageError, type Phase } from './errors.ts'
import { ROOT } from './package.ts'
import { metrics } from './metrics.ts'
import { SANDBOX, SANDBOX_METRICS, type Failure, type Place, type Reply, type Stage, type Thrown } from './sandbox.ts'
import type { LogEntry, Snapshot, SoundEntry } from './types.ts'

// The heap a game's code may grow to, in MB, the same on every machine, where V8's own default follows the machine's memory. The example games need less than 8 MB to play for 10 minutes, and 192 MB for the most snapshots one run can print.
export const HEAP_MB = 1024

// What a game's code may do in the child process that runs it: Node's permission model grants nothing, so it can't read or write files, start processes or workers, load addons, or, from Node 25, reach the network.
export const SANDBOX_FLAGS = ['--permission', '--disallow-code-generation-from-strings', '--input-type=commonjs', `--max-old-space-size=${HEAP_MB}`] as const

// The child stops a run at its time limit and reports where it was; this much later, the parent kills a child that didn't.
const GRACE_MS = 10_000

const MAX_REPLY_BYTES = 64 * 1024 * 1024

const MAX_METRICS_BYTES = 64 * 1024

export const BUNDLE = 'threejam-sandbox.js'

// TIMEOUT and OUTPUT_TOO_LARGE: limits the sandbox put on a run, whatever the game does.
export class LimitError extends Error {
  readonly code: 'TIMEOUT' | 'OUTPUT_TOO_LARGE'

  constructor(code: 'TIMEOUT' | 'OUTPUT_TOO_LARGE', message: string) {
    super(message)
    this.name = 'LimitError'
    this.code = code
  }
}

// The child process that runs the bundle. It starts as Node's -e script, so it uses nothing outside its own body: it makes a realm with the language and nothing else, runs the bundle in it, then the run with a time limit, and writes the reply.
function child(settings: { key: string; bundle: string; metrics: string; memory: number }): void {
  'use strict'
  const vm = require('node:vm')
  const { types } = require('node:util')
  process.on('unhandledRejection', () => {})
  const chunks: Buffer[] = []
  process.stdin.on('data', (chunk: Buffer) => chunks.push(chunk))
  process.stdin.on('end', () => {
    const { code, request, timeout, metrics: collect } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const realm = vm.createContext(vm.constants.DONT_CONTEXTIFY, { codeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate' })
    const watchMemory = process.platform === 'linux' || process.platform === 'darwin'
    const memoryFailure = '{"ok":false,"failure":{"kind":"memory"}}'
    const v8Memory = require('node:v8')
    // Resident memory leaves out buffers the game hasn't written to and pages the system compressed or swapped out.
    const overAllocated = (): boolean => {
      const stats: { used_heap_size: number; external_memory: number } = v8Memory.getHeapStatistics()
      return stats.used_heap_size + stats.external_memory > settings.memory
    }
    if (watchMemory) {
      const { performance } = require('node:perf_hooks')
      let calls = 0
      let last = performance.now()
      Object.defineProperty(realm, 'threejamMemory', {
        value: () => {
          // Check every 16 calls, or sooner after a call that ran for 10 ms, to keep short ticks cheap.
          calls++
          const now: number = performance.now()
          if (calls < 16 && now - last < 10) return
          calls = 0
          last = now
          if (overAllocated()) {
            require('node:fs').writeSync(1, memoryFailure)
            process.exit(0)
          }
        },
        configurable: true,
      })
    }
    // import() would hand game code an error made in this realm, whose constructors reach the process; the realm's own Error reaches nothing.
    const RealmError = realm.Error
    const importModuleDynamically = () => {
      throw new RealmError('import() is not available to game code')
    }
    let readMetrics: (() => string) | undefined
    let evaluation: unknown
    if (collect === true) {
      const { performance } = require('node:perf_hooks')
      const v8 = require('node:v8')
      const heap = () => v8.getHeapStatistics().used_heap_size
      const rss = () => process.memoryUsage.rss()
      realm[settings.metrics] = {
        now: () => performance.now(),
        heap,
        rss,
        attach: (read: () => string) => {
          readMetrics = read
        },
      }
      // Loading the bundle is the first startup call, so its memory is sampled.
      const heapBefore = heap()
      const rssBefore = rss()
      const started = performance.now()
      new vm.Script(code, { filename: settings.bundle, importModuleDynamically }).runInContext(realm)
      const duration = performance.now() - started
      const heapAfter = heap()
      const rssAfter = rss()
      evaluation = {
        source: 'sandbox',
        stage: 'startup',
        count: 1,
        failures: 0,
        totalMs: duration,
        minMs: duration,
        maxMs: duration,
        heap: { peakBytes: Math.max(heapBefore, heapAfter), deltaBytes: heapAfter - heapBefore, lastBytes: heapAfter },
        rss: { peakBytes: Math.max(rssBefore, rssAfter), deltaBytes: rssAfter - rssBefore, lastBytes: rssAfter },
      }
    } else {
      new vm.Script(code, { filename: settings.bundle, importModuleDynamically }).runInContext(realm)
    }
    const { where } = realm[settings.key]
    // The game sees no bridge to the child, as a page has none.
    const key = JSON.stringify(settings.key)
    const call = `((bridge) => bridge.run(${JSON.stringify(request)}))((() => { const bridge = globalThis[${key}]; delete globalThis[${key}]; return bridge })())`
    let reply: unknown
    try {
      reply = new vm.Script(call, { filename: 'threejam-run', importModuleDynamically }).runInContext(realm, { timeout })
    } catch (error) {
      // Only the descriptor is read, since a getter on a value the game threw would run its code outside the time limit.
      const timedOut = types.isNativeError(error) && Object.getOwnPropertyDescriptor(error, 'code')?.value === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
      reply = timedOut ? `{"ok":false,"failure":{"kind":"timeout","at":${where()}}}` : undefined
    }
    process.stdout.on('error', () => {})
    // A short run can end before the parent reads its memory, so the child checks once more before it sends its result.
    if (watchMemory && (overAllocated() || process.memoryUsage.rss() > settings.memory)) reply = memoryFailure
    const output = typeof reply === 'string' ? reply : '{"ok":false,"failure":{"kind":"lost"}}'
    if (collect === true) {
      let extra = ''
      try {
        let report: unknown = { version: 1, stages: [] }
        if (readMetrics !== undefined) {
          // The reader runs in the game's realm, so it gets a time limit of its own, also after the game timed out.
          try {
            Object.defineProperty(realm, settings.metrics, { value: readMetrics, configurable: true })
            const text: unknown = new vm.Script(`globalThis[${JSON.stringify(settings.metrics)}]()`, { filename: 'threejam-metrics', importModuleDynamically }).runInContext(realm, { timeout: 1000 })
            if (typeof text !== 'string') throw new Error('metrics are not text')
            if (Buffer.byteLength(text) > 64 * 1024) throw new Error('metrics are too large')
            report = JSON.parse(text)
          } finally {
            Reflect.deleteProperty(realm, settings.metrics)
          }
        }
        extra = `\n${JSON.stringify([report, { version: 1, stages: evaluation === undefined ? [] : [evaluation] }])}`
        if (Buffer.byteLength(extra) > 64 * 1024) extra = ''
      } catch {
        // A game that broke the built-in objects metrics use loses its metrics, not its result.
      }
      process.stdout.write(output + extra)
    } else process.stdout.write(output)
  })
}

const CHILD = `(${child.toString()})(${JSON.stringify({ key: SANDBOX, bundle: BUNDLE, metrics: SANDBOX_METRICS, memory: 2 * HEAP_MB * 1024 * 1024 })})`

const SHELL = '/bin/sh'

// The shell forks a watcher into the child's new process group, then becomes the child. Only this process holds the other end of the watcher's pipe, so it closes when this process ends, however it ends, and the watcher then removes the folder it was given, if any, and kills its group, which lasts as long as the watcher does, so the kill can't reach another process.
// kill 0 is safe only because detached gives the shell a session and process group of its own; without it, the watcher would kill whoever started this process.
// A shell also exports PWD, which the child isn't given; bash's exec adds SHLVL=0, which tells it nothing. fd 3 closes on a line of its own, since bash 3.2, macOS's sh, keeps a copy of it at fd 10 through exec "$@" 3<&-.
const TIED = 'remove=$1\nshift\n(read -r _ <&3; [ -z "$remove" ] || rm -rf -- "$remove"; kill -KILL 0) </dev/null >/dev/null 2>&1 &\nunset PWD\nexec 3<&-\nexec "$@"'

// bash, macOS's sh, takes exported functions, options, and a timeout for read from its environment, so a function named kill or read, SHELLOPTS=noexec, or TMOUT could change what the watcher does, or keep the child from running at all; the child needs none of them.
const BASH_IMPORTS = /^(BASH_FUNC_.*|SHELLOPTS|BASHOPTS|TMOUT)$/

// remove is a folder the watcher removes as it ends the child, so that one this process would remove after the child goes even when this process is killed.
type Tie = { readonly env?: NodeJS.ProcessEnv; readonly cwd?: string; readonly remove?: string }

// A child that ends when this process does, even by SIGKILL, which on macOS and Linux would otherwise leave it running, along with every process it starts that stays in its process group. Windows does this already: libuv puts every child in a job object that ends with this process. A system with no /bin/sh still starts the child, untied, and so does a command that names no file the child can run, so that it fails as a spawn does rather than as the shell's exec.
export function spawnTied(command: string, args: readonly string[], options: Tie): ChildProcessWithoutNullStreams

// A tied child whose standard streams go nowhere.
export function spawnTied(command: string, args: readonly string[], options: Tie & { readonly stdio: 'ignore' }): ChildProcess

export function spawnTied(command: string, args: readonly string[], { stdio = 'pipe', remove = '', ...options }: Tie & { readonly stdio?: 'pipe' | 'ignore' }): ChildProcess {
  const file = process.platform === 'win32' || !existsSync(SHELL) ? undefined : located(command, options.env ?? process.env, options.cwd)
  if (file === undefined) return spawn(command, args, { ...options, stdio, windowsHide: true })
  const env = Object.fromEntries(Object.entries(options.env ?? process.env).filter(([name]) => !BASH_IMPORTS.test(name)))
  const tied = spawn(SHELL, ['-c', TIED, 'sh', remove, file, ...args], { ...options, env, stdio: [stdio, stdio, stdio, 'pipe'], detached: true })
  // Once the child has exited, closing the watcher's pipe ends the watcher, and anything still left in the group with it.
  const release = () => void tied.stdio[3]?.destroy()
  tied.once('exit', release).once('error', release)
  return tied
}

// The file spawn would run for command: a name with a slash is a path from cwd, and a bare name the first file of that name the child can run in a folder on its PATH, where an empty entry is cwd.
function located(command: string, env: NodeJS.ProcessEnv, cwd = '.'): string | undefined {
  const places = command.includes('/') ? [command] : (env.PATH ?? '').split(delimiter).map((folder) => join(folder || '.', command))
  return places.map((place) => resolve(cwd, place)).find(runnable)
}

// A folder passes the execute check too, but exec can't run one.
function runnable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK)
    return statSync(file).isFile()
  } catch {
    return false
  }
}

// Twice the heap limit, so a game that uses its whole heap still has room for the engine and some buffers.
const MAX_SANDBOX_BYTES = 2 * HEAP_MB * 1024 * 1024

const MEMORY_EVERY_MS = 100

async function residentBytes(pid: number): Promise<number | undefined> {
  try {
    if (process.platform === 'linux') {
      const status = await readFile(`/proc/${pid}/status`, 'utf8')
      const found = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status)
      const swapped = /^VmSwap:\s+(\d+)\s+kB$/m.exec(status)
      return found === null ? undefined : (Number(found[1]) + (swapped === null ? 0 : Number(swapped[1]))) * 1024
    }
    return await new Promise((done) => {
      execFile('/bin/ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8', timeout: 1000 }, (error, stdout) => {
        const kb = Number(stdout?.trim())
        done(error || !Number.isFinite(kb) ? undefined : kb * 1024)
      })
    })
  } catch {
    // The process has ended, or the system doesn't show its memory.
    return undefined
  }
}

export function inChild({ code, request, timeout, cancel, every }: { code: string; request: string; timeout: number; cancel?: AbortSignal; every?: number }): Promise<string> {
  return new Promise((done, fail) => {
    if (cancel?.aborted) return fail(new Error('the run was cancelled'))
    const collector = metrics.collector
    const runner = spawnTied(process.execPath, [...SANDBOX_FLAGS, '-e', CHILD], { env: sandboxEnv() })
    const out: Buffer[] = []
    const trailer: Buffer[] = []
    const errors: Buffer[] = []
    let bytes = 0
    let replyBytes = 0
    let trailerBytes = 0
    let separated = false
    let dropped = false
    let stopped: Error | undefined
    const stop = (error: Error) => {
      stopped ??= error
      runner.kill('SIGKILL')
    }
    const cancelled = () => {
      stop(new Error('the run was cancelled'))
      if (process.platform === 'win32' && (runner.exitCode !== null || runner.signalCode !== null)) releaseStopped()
    }
    cancel?.addEventListener('abort', cancelled)
    const timer = setTimeout(() => stop(new LimitError('TIMEOUT', `the game ran past the ${timeout / 1000} s time limit and had to be stopped; ${MORE_TIME}`)), timeout + GRACE_MS)
    // V8's heap limit leaves out typed arrays and other buffers, so the parent also watches the whole process's memory.
    let readingMemory = false
    let memoryEnded = false
    const memory = process.platform === 'linux' || process.platform === 'darwin'
      ? setInterval(() => {
          const pid = runner.pid
          if (pid === undefined || readingMemory || memoryEnded) return
          readingMemory = true
          void residentBytes(pid).then((bytes) => {
            readingMemory = false
            if (!memoryEnded && bytes !== undefined && bytes > MAX_SANDBOX_BYTES) {
              stop(gameFailure(`the game ran out of memory: the sandbox used more than ${MAX_SANDBOX_BYTES / 1024 / 1024} MB, counting typed arrays and other buffers; look for a list or a loop that keeps growing`))
            }
          })
        }, MEMORY_EVERY_MS)
      : undefined
    memory?.unref()
    const endMemory = () => {
      memoryEnded = true
      clearInterval(memory)
    }
    runner.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (collector !== undefined) {
        let rest: Buffer | undefined
        if (separated) rest = chunk
        else {
          const newline = chunk.indexOf(10)
          const reply = newline === -1 ? chunk : chunk.subarray(0, newline)
          replyBytes += reply.length
          if (replyBytes > MAX_REPLY_BYTES) {
            stop(new LimitError('OUTPUT_TOO_LARGE', `the run's output passed ${MAX_REPLY_BYTES / 1024 / 1024} MB; print less with --only, a larger --every, or --until`))
            return
          }
          out.push(reply)
          if (newline !== -1) {
            separated = true
            rest = chunk.subarray(newline + 1)
          }
        }
        if (rest !== undefined && !dropped) {
          trailerBytes += rest.length + (trailer.length === 0 ? 1 : 0)
          if (trailerBytes > MAX_METRICS_BYTES) {
            dropped = true
            trailer.length = 0
          } else trailer.push(rest)
        }
        return
      }
      if (bytes <= MAX_REPLY_BYTES) out.push(chunk)
      else stop(new LimitError('OUTPUT_TOO_LARGE', `the run's output passed ${MAX_REPLY_BYTES / 1024 / 1024} MB; print less with --only, a larger --every, or --until`))
    })
    runner.stderr.on('data', (chunk: Buffer) => void (errors.length < 64 && errors.push(chunk)))
    runner.stdin.on('error', () => {})
    runner.once('error', (error) => {
      clearTimeout(timer)
      endMemory()
      cancel?.removeEventListener('abort', cancelled)
      fail(new Error(`couldn't start the sandbox: ${error.message}`))
    })
    // A stopped sandbox's output isn't needed. On Windows another process can hold its pipes open after it exits, which would keep its place in the pool until those pipes close.
    const releaseStopped = () => {
      if (stopped === undefined) return
      clearTimeout(timer)
      endMemory()
      cancel?.removeEventListener('abort', cancelled)
      runner.stdin.destroy()
      runner.stdout.destroy()
      runner.stderr.destroy()
      fail(stopped)
    }
    if (process.platform === 'win32') runner.once('exit', releaseStopped)
    runner.once('close', (status, signal) => {
      clearTimeout(timer)
      endMemory()
      cancel?.removeEventListener('abort', cancelled)
      if (stopped !== undefined) fail(stopped)
      else if (status === 0 && bytes > 0) {
        const text = Buffer.concat(out).toString('utf8')
        if (collector !== undefined && separated && !dropped) {
          try {
            const reports: unknown = JSON.parse(Buffer.concat(trailer).toString('utf8'))
            if (Array.isArray(reports)) for (const report of reports) collector.merge(report, 'sandbox')
          } catch {
            // Metrics that can't be read leave the game's result as it is.
          }
        }
        done(text)
      }
      else fail(crashed(Buffer.concat(errors).toString('utf8'), signal ?? `exit code ${status}`, every))
    })
    runner.stdin.end(JSON.stringify(collector === undefined ? { code, request, timeout } : { code, request, timeout, metrics: true }))
  })
}

// V8 says why it stopped a process before printing its native stack, whose lines mean nothing to a game's author. With --every, the heap also holds the snapshots the run keeps, which may be what filled it.
export function crashed(stderr: string, how: string, every?: number): Error {
  if (stderr.includes('JavaScript heap out of memory')) {
    if (every === undefined) return gameFailure('the game ran out of memory; look for a list or a loop that keeps growing')
    return gameFailure(`the game ran out of memory, and the snapshots --every ${every} keeps count toward it; keep fewer with --only, a larger --every, or --until, or look for a list or a loop that keeps growing`)
  }
  const last = stderr.split('----- Native stack trace -----', 1)[0].split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1)
  return new Error(`the sandbox running the game stopped with ${how}${last ? `: ${last.slice(0, 300)}` : ''}`)
}

// A failure the game caused that ThreeJam noticed outside the game's code, so no line in the game's files is to blame.
export function gameFailure(message: string): GameError {
  return Object.assign(new GameError(message), { stack: '' })
}

// The child gets none of our environment, and runs in UTC and en-US, which the guard gives game code anyway, so sim reads no machine's time zone or language even where the guard might miss one.
export function sandboxEnv(): Record<string, string> {
  const env: Record<string, string> = { TZ: 'UTC', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' }
  if (process.platform === 'win32' && process.env.SystemRoot !== undefined) env.SystemRoot = process.env.SystemRoot
  return env
}

const MORE_TIME = 'look for a loop that never ends, or allow more time with --timeout'

export function failed(failure: Failure, map: Pick<SourceMap, 'findOrigin'>, seconds: number): Error {
  switch (failure.kind) {
    case 'usage':
      return new UsageError(failure.message)
    case 'run':
      return new RunError({ phase: failure.phase, tick: failure.tick, cause: rebuilt(failure.thrown, map) })
    case 'thrown':
      return rebuilt(failure.thrown, map)
    case 'timeout':
      return new LimitError('TIMEOUT', `the game ran past the ${seconds} s time limit; ${MORE_TIME} (${placed(failure.at)})`)
    case 'memory':
      return gameFailure(`the game ran out of memory: the sandbox used more than ${MAX_SANDBOX_BYTES / 1024 / 1024} MB, counting typed arrays and other buffers; look for a list or a loop that keeps growing`)
    case 'lost':
      return gameFailure("the sandbox couldn't send the run back: the game changed built-in objects that ThreeJam's engine uses")
    default: {
      const _exhaustive: never = failure
      return _exhaustive
    }
  }
}

// An error as the game threw it, a GameError under the name it had, with its stack pointed at the files it came from.
function rebuilt(thrown: Thrown, map: Pick<SourceMap, 'findOrigin'>): GameError {
  if (thrown.kind === 'value') return gameFailure(thrown.text)
  const error = new GameError(thrown.message)
  error.name = thrown.name
  const frames = new RegExp(`${BUNDLE.replaceAll('.', '\\.')}:(\\d+):(\\d+)`, 'g')
  error.stack = thrown.stack.replace(frames, (frame, line: string, column: string) => {
    const origin = map.findOrigin(Number(line), Number(column))
    return 'fileName' in origin ? `${resolve(ROOT, origin.fileName)}:${origin.lineNumber}:${origin.columnNumber}` : frame
  })
  return error
}

export function parseReply(text: string): Reply {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    value = undefined
  }
  if (isRecord(value) && value.ok === true) {
    const { snapshots, logs, sounds, tick, reached } = value
    if (listOf(snapshots, isSnapshot) && listOf(logs, isLog) && listOf(sounds, isSound) && typeof tick === 'number' && typeof reached === 'boolean') {
      return { ok: true, snapshots, logs, sounds, tick, reached }
    }
  }
  if (isRecord(value) && value.ok === false && isFailure(value.failure)) return { ok: false, failure: value.failure }
  throw gameFailure("the sandbox sent back a reply ThreeJam can't read: the game may have changed built-in objects, like JSON, that ThreeJam's engine uses")
}

function listOf<T>(value: unknown, item: (each: unknown) => each is T): value is T[] {
  return Array.isArray(value) && value.every(item)
}

function isSnapshot(value: unknown): value is Snapshot {
  return isRecord(value) && typeof value.tick === 'number' && Array.isArray(value.entities) && value.entities.every((entity) => isRecord(entity) && typeof entity.name === 'string')
}

function isLog(value: unknown): value is LogEntry {
  return isRecord(value) && typeof value.tick === 'number' && typeof value.text === 'string'
}

function isSound(value: unknown): value is SoundEntry {
  return isRecord(value) && typeof value.tick === 'number' && typeof value.name === 'string' && typeof value.volume === 'number' && typeof value.pitch === 'number'
}

function isFailure(value: unknown): value is Failure {
  if (!isRecord(value)) return false
  switch (value.kind) {
    case 'usage':
      return typeof value.message === 'string'
    case 'run':
      return (value.phase === 'start' || value.phase === 'update' || value.phase === 'driver') && typeof value.tick === 'number' && isThrown(value.thrown)
    case 'thrown':
      return isThrown(value.thrown)
    case 'timeout':
      return isPlace(value.at)
    case 'memory':
    case 'lost':
      return true
    default:
      return false
  }
}

function isThrown(value: unknown): value is Thrown {
  if (!isRecord(value)) return false
  if (value.kind === 'value') return typeof value.text === 'string'
  return value.kind === 'error' && typeof value.name === 'string' && typeof value.message === 'string' && typeof value.stack === 'string'
}

const STAGES: readonly Stage[] = ['load', 'start', 'update', 'driver', 'end']

function isPlace(value: unknown): value is Place {
  return isRecord(value) && STAGES.some((stage) => stage === value.stage) && typeof value.tick === 'number'
}

function placed({ stage, tick }: Place): string {
  switch (stage) {
    case 'load':
      return 'while its modules load'
    case 'end':
      return 'after the last tick'
    default:
      return during(stage, tick)
  }
}

export function during(phase: Phase, tick: number): string {
  switch (phase) {
    case 'start':
      return 'in start'
    case 'update':
      return `in update at tick ${tick}`
    case 'driver':
      return `in the driver before tick ${tick}`
    default: {
      const _exhaustive: never = phase
      return _exhaustive
    }
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
