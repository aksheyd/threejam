import type { InputOptions } from './input.ts'
import { ChildProcess, execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { subscribe } from 'node:diagnostics_channel'
import { readFile } from 'node:fs/promises'
import { setMaxListeners } from 'node:events'
import { accessSync, closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { SourceMap } from 'node:module'
import { availableParallelism, constants as osConstants, tmpdir, totalmem } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'
import { FILE_HEAD, fileProblem, isModelFile, isSoundFile } from './assets.ts'
import { callSignal } from './cancellation.ts'
import { confinePlugin, confineRoots, real, within } from './confine.ts'
import { assetsIn, modelProblemIn, modelsIn } from './folder.ts'
import { isSystemError, reasonOf, type SystemError } from './fs-errors.ts'
import { BrowserError, BuildError, GameError, IoError, RunError, UsageError, errorText, show, type Phase } from './errors.ts'
import { ENGINE, NAME, ROOT, TYPES, engineFile, manifestsAbove } from './package.ts'
import { metrics } from './metrics.ts'
import { SANDBOX, SANDBOX_METRICS, type Failure, type Place, type Reply, type Request, type Stage, type Thrown } from './sandbox.ts'
import type { LogEntry, Snapshot, SoundEntry } from './types.ts'

// The heap a game's code may grow to, in MB, the same on every machine, where V8's own default follows the machine's memory. The example games need less than 8 MB to play for 10 minutes, and 192 MB for the most snapshots one run can print.
export const HEAP_MB = 1024
// What a game's code may do in the child process that runs it: Node's permission model grants nothing, so it can't read or write files, start processes or workers, load addons, or, from Node 25, reach the network.
export const SANDBOX_FLAGS = ['--permission', '--disallow-code-generation-from-strings', '--input-type=commonjs', `--max-old-space-size=${HEAP_MB}`] as const
export const DEFAULT_TIMEOUT = 30
// A day: Node's timers can't wait past about 24.8 days, and a longer one fires at once.
export const MAX_TIMEOUT = 86_400

export function timeLimit(seconds = DEFAULT_TIMEOUT): number {
  if (!(seconds > 0 && seconds <= MAX_TIMEOUT)) throw new UsageError(`--timeout must be a number of seconds above 0, up to ${MAX_TIMEOUT}, got ${seconds}`)
  return seconds
}
// The child stops a run at its time limit and reports where it was; this much later, the parent kills a child that didn't.
const GRACE_MS = 10_000
const MAX_REPLY_BYTES = 64 * 1024 * 1024
const MAX_METRICS_BYTES = 64 * 1024
const BUNDLE = 'threejam-sandbox.js'
const ENTRY = 'threejam:entry'

export interface GameFiles {
  readonly folder: string
  readonly game: string
  readonly view: string | undefined
  // The names of the image and sound files next to game.ts, which the engine checks names against.
  readonly assets: readonly string[]
}

export function gameFiles(dir: string): GameFiles {
  const folder = resolve(dir)
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new UsageError(`${named(dir)} isn't a folder`)
  const game = typescript(dir, 'game')
  if (game === undefined) {
    // A folder that can't be searched hides its files from existsSync.
    try {
      accessSync(folder, constants.R_OK | constants.X_OK)
    } catch (error) {
      throw new IoError(`couldn't read ${named(dir)}: ${reasonOf(error)}`)
    }
    throw new UsageError(`${named(dir)} has no game.ts`)
  }
  return { folder, game, view: typescript(dir, 'view'), assets: assetsIn(folder) }
}

// check can only type-check TypeScript, so a game.js or view.js without its .ts is refused instead of run unchecked or left out.
function typescript(dir: string, stem: string): string | undefined {
  const file = join(resolve(dir), `${stem}.ts`)
  if (existsSync(file)) return file
  if (existsSync(join(resolve(dir), `${stem}.js`))) throw new UsageError(`${named(dir)} has ${stem}.js, but ThreeJam reads only ${stem}.ts; rename it to ${stem}.ts`)
  return undefined
}

// A path as given and, when it's relative, where it led, since an MCP server resolves one from wherever its client started it.
export function named(path: string): string {
  const absolute = resolve(path).replaceAll(sep, '/')
  return isAbsolute(path) ? absolute : `${path === '' ? '""' : path.replaceAll(sep, '/')} (${absolute})`
}

export { assetsIn, modelsIn }

// The page loads every image, sound, and model file in the game's folder, so check refuses one that can't be read, then names every one that isn't valid.
export function checkAssets(folder: string): void {
  const problems: string[] = []
  for (const name of assetsIn(folder)) {
    if (isModelFile(name)) {
      const problem = modelProblemIn(folder, name)
      if (problem !== undefined) problems.push(problem)
      continue
    }
    const head = new Uint8Array(FILE_HEAD)
    let length: number
    try {
      const file = openSync(join(folder, name), 'r')
      try {
        length = readSync(file, head, 0, FILE_HEAD, 0)
      } finally {
        closeSync(file)
      }
    } catch (error) {
      throw new IoError(`couldn't read ${isSoundFile(name) ? 'sound' : 'image'} ${show(name)} in the game's folder: ${reasonOf(error)}`)
    }
    const problem = fileProblem(name, head.subarray(0, length))
    if (problem !== undefined) problems.push(problem)
  }
  if (problems.length > 0) throw new GameError(problems.join('; '))
}

// TIMEOUT and OUTPUT_TOO_LARGE: limits the sandbox put on a run, whatever the game does.
export class LimitError extends Error {
  readonly code: 'TIMEOUT' | 'OUTPUT_TOO_LARGE'

  constructor(code: 'TIMEOUT' | 'OUTPUT_TOO_LARGE', message: string) {
    super(message)
    this.name = 'LimitError'
    this.code = code
  }
}

export interface RunOptions extends InputOptions {
  readonly ticks: number
  readonly driver?: string
  readonly set?: readonly string[]
  readonly seed?: number
  readonly every?: number
  readonly until?: string
  readonly only?: string
  readonly clip?: boolean
  // Seconds the game's code may run, DEFAULT_TIMEOUT unless given.
  readonly timeout?: number
}

export interface Run {
  readonly snapshots: readonly Snapshot[]
  readonly logs: readonly LogEntry[]
  readonly sounds: readonly SoundEntry[]
  readonly tick: number
  readonly reached: boolean
}

// Runs a game and its driver, read fresh from disk, in a sandbox: a realm of their own that has only the language and the engine, in a child process that Node's permission model allows nothing.
export async function runGame(dir: string, options: RunOptions): Promise<Run> {
  const cancel = callSignal()
  const run = await loadGame(dir, options)
  return run(options.seed, cancel)
}

type Runner = (seed: number | undefined, cancel?: AbortSignal) => Promise<Run>

// Reads and bundles a game and its driver once, for runs that differ only in their seed, each in a sandbox of its own.
async function loadGame(dir: string, options: RunOptions & { readonly outcome?: boolean }): Promise<Runner> {
  const files = gameFiles(dir)
  const models = modelsIn(files.folder, files.assets, true)
  const driver = options.driver === undefined ? undefined : driverFile(options.driver)
  const seconds = timeLimit(options.timeout)
  const { code, map } = await bundle(files, driver, seconds)
  const { ticks, press, hold, pointer, look, set, every, until, only, clip, outcome } = options
  const timeout = Math.min(Math.ceil(seconds * 1000), 2 ** 32 - 1)
  return async (seed, cancel) => {
    const request: Request = { ticks, press, hold, pointer, look, set, seed, every, until, only, clip, outcome, assets: files.assets, models, driver: options.driver }
    const reply = parseReply(await inChild({ code, request: JSON.stringify(request), timeout, cancel, every }))
    if (reply.ok) return reply
    const error = failed(reply.failure, map, seconds)
    const inner = error instanceof RunError ? error.cause : error
    if (inner instanceof Error) {
      const folders = [files.folder, ...(driver === undefined ? [] : [dirname(driver)])]
      errorFolders.set(inner, [...new Set([...folders, ...folders.map(real)])])
    }
    throw error
  }
}

export type SeedRun = { readonly seed: number; readonly tick: number; readonly reached: boolean } | { readonly seed: number; readonly failure: RunError | GameError | LimitError }

// The memory this process may use: its cgroup's limit when that's below the machine's memory, since Node gives 0, or more than any machine has, when there's none.
export function usableMemory(total: number, constrained: number): number {
  return constrained > 0 && constrained < total ? constrained : total
}

// As many seeds run at once as the machine has threads, so each has about a thread to itself, as one run does, and as fit in half its memory when each grows to its heap limit; one at least.
export function poolSize({ threads, memory, heap }: { readonly threads: number; readonly memory: number; readonly heap: number }): number {
  return Math.max(1, Math.min(threads, Math.floor(memory / 2 / heap)))
}

// A pool's free places, and the runners waiting for one, in the order they asked.
export class Slots {
  readonly size: number
  #free: number
  readonly #waiting = new Set<() => void>()

  constructor(size: number) {
    this.size = size
    this.#free = size
  }

  // True once a place is the caller's, or false if cancel aborts first, when the caller leaves the queue.
  take(cancel: AbortSignal): Promise<boolean> {
    if (cancel.aborted) return Promise.resolve(false)
    if (this.#free > 0) {
      this.#free -= 1
      return Promise.resolve(true)
    }
    return new Promise((done) => {
      const granted = () => {
        cancel.removeEventListener('abort', cancelled)
        done(true)
      }
      const cancelled = () => {
        this.#waiting.delete(granted)
        done(false)
      }
      this.#waiting.add(granted)
      cancel.addEventListener('abort', cancelled, { once: true })
    })
  }

  give(): void {
    const [next] = this.#waiting
    if (next === undefined) this.#free += 1
    else {
      this.#waiting.delete(next)
      next()
    }
  }
}

// One pool for every sim --seeds call in this process, so calls that run at once share the machine's threads and memory instead of each taking all of them.
export const SEEDS_AT_ONCE = poolSize({ threads: availableParallelism(), memory: usableMemory(totalmem(), process.constrainedMemory()), heap: HEAP_MB * 2 ** 20 })
const seedSlots = new Slots(SEEDS_AT_ONCE)

// Runs a game once for each seed from one bundle, so each seed's run is the run sim --seed gives it, with its own time limit. A game that fails on a seed is that seed's outcome.
export async function runSeeds<T>(dir: string, options: Omit<RunOptions, 'seed'>, seeds: readonly number[], keep: (run: SeedRun) => T): Promise<T[]> {
  const run = await loadGame(dir, { ...options, outcome: true })
  const outcome = async (seed: number, stop: AbortSignal): Promise<SeedRun> => {
    try {
      const { tick, reached } = await run(seed, stop)
      return { seed, tick, reached }
    } catch (error) {
      if (error instanceof RunError || error instanceof GameError || error instanceof LimitError) return { seed, failure: error }
      throw error
    }
  }
  const cancel = callSignal()
  return eachSeed({ slots: seedSlots, seeds, run: outcome, keep, ...(cancel === undefined ? {} : { cancel }) })
}

// Runs each seed, a place in slots at a time. As each seed ends, keep turns its run into what the call keeps, in the order of the seeds, so a failed seed's error is dropped once it's been read. A run or a keep that throws, like one for flags that are wrong for every seed, ends the runs still going and fails the whole call.
export async function eachSeed<T>({ slots, seeds, run, keep, cancel }: { slots: Slots; seeds: readonly number[]; run: (seed: number, stop: AbortSignal) => Promise<SeedRun>; keep: (run: SeedRun) => T; cancel?: AbortSignal }): Promise<T[]> {
  const kept = new Array<T>(seeds.length)
  const stop = new AbortController()
  // A runner listens to stop while its seed runs, or to drained while it waits for a place, and drained listens to stop.
  const runners = Math.min(slots.size, seeds.length)
  setMaxListeners(runners + 1, stop.signal)
  // Aborts once the last seed is handed out, or the call stops, so runners still waiting for a place leave the queue.
  const drained = new AbortController()
  setMaxListeners(runners, drained.signal)
  stop.signal.addEventListener('abort', () => drained.abort(), { once: true })
  let fatal: unknown
  let next = 0
  // A runner takes a place in the pool for each seed and gives it back after, so another call's runner waiting for one gets its turn.
  const runner = async () => {
    while (next < seeds.length && (await slots.take(drained.signal))) {
      try {
        // The last seed may have gone to another runner, or the call may have stopped, while this one waited.
        if (next >= seeds.length || stop.signal.aborted) return
        const at = next++
        if (next === seeds.length) drained.abort()
        const ended = await run(seeds[at], stop.signal)
        if (!stop.signal.aborted) kept[at] = keep(ended)
      } catch (error) {
        if (!stop.signal.aborted) {
          fatal = error
          stop.abort()
        }
      } finally {
        slots.give()
      }
    }
  }
  const cancelled = () => {
    if (!stop.signal.aborted) {
      fatal = new Error('the run was cancelled')
      stop.abort()
    }
  }
  if (cancel?.aborted) cancelled()
  else cancel?.addEventListener('abort', cancelled, { once: true })
  try {
    await Promise.all(Array.from({ length: runners }, runner))
  } finally {
    cancel?.removeEventListener('abort', cancelled)
  }
  if (stop.signal.aborted) throw fatal
  return kept
}

function driverFile(path: string): string {
  const file = resolve(path)
  const found = statSync(file, { throwIfNoEntry: false })
  if (found === undefined) throw new UsageError(`--driver ${named(path)} doesn't exist`)
  if (!found.isFile()) throw new UsageError(`--driver ${named(path)} isn't a file; give the driver's file, like bot.ts`)
  return file
}

// One script with the engine, the game, and the driver, whose modules load only when the sandbox runs them, after it has fixed the realm's globals.
function bundle(files: GameFiles, driver: string | undefined, seconds: number): Promise<{ code: string; map: SourceMap }> {
  const collector = metrics.collector
  return collector === undefined ? bundleGame(files, driver, seconds) : collector.measureAsync('bundling', () => bundleGame(files, driver, seconds))
}

async function bundleGame(files: GameFiles, driver: string | undefined, seconds: number): Promise<{ code: string; map: SourceMap }> {
  const roots = confineRoots({ game: files.folder, driver: driver === undefined ? undefined : dirname(driver) })
  const seeds = [files.game]
  const load = (file: string) => `() => require(${JSON.stringify(file)})`
  const entry = [
    `import { sandbox } from ${JSON.stringify(engineFile('sandbox'))}`,
    `sandbox({ game: ${load(files.game)}, driver: ${driver === undefined ? 'undefined' : load(driver)} })`,
  ].join('\n')
  const plugins = [entryPlugin(entry), confinePlugin({ roots, seeds, driver })]
  const build = esbuild
    .build({
      entryPoints: [ENTRY],
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'neutral',
      target: 'es2023',
      banner: { js: '"use strict";' },
      sourcemap: 'external',
      sourcesContent: false,
      // Sources are relative to ROOT, where the bundle would be if it were written.
      outfile: join(ROOT, BUNDLE),
      logLevel: 'silent',
      plugins,
    })
    .catch((failure: unknown) => {
      throw new BuildError(buildMessage(failure))
    })
  const result = await bundleWithin(build, seconds)
  const script = result.outputFiles.find((file) => file.path.endsWith('.js'))
  const map = result.outputFiles.find((file) => file.path.endsWith('.map'))
  if (script === undefined || map === undefined) throw new Error(`esbuild made no script and source map for ${files.game}`)
  return { code: script.text, map: new SourceMap(JSON.parse(map.text)) }
}

// The one entry point: the generated glue, loaded from a namespace so it isn't a file on disk. confinePlugin confines everything it pulls in.
function entryPlugin(entry: string): esbuild.Plugin {
  return {
    name: 'threejam-entry',
    setup(build) {
      build.onResolve({ filter: new RegExp(`^${ENTRY}$`) }, () => ({ path: 'entry', namespace: 'threejam' }))
      build.onLoad({ filter: /.*/, namespace: 'threejam' }, () => ({ contents: entry, loader: 'ts', resolveDir: ROOT }))
    },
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

function failed(failure: Failure, map: SourceMap, seconds: number): Error {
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
function rebuilt(thrown: Thrown, map: SourceMap): GameError {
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

function parseReply(text: string): Reply {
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

// The settings check uses, which threejam new also writes into a new project's tsconfig.json.
export const COMPILER_OPTIONS = {
  strict: true,
  target: 'es2023',
  module: 'nodenext',
  moduleResolution: 'nodenext',
  allowImportingTsExtensions: true,
  erasableSyntaxOnly: true,
  verbatimModuleSyntax: true,
  skipLibCheck: true,
  noEmit: true,
} as const

export async function typecheck({ file, dom, timeout = DEFAULT_TIMEOUT }: { file: string; dom: boolean; timeout?: number }): Promise<string[]> {
  const folder = dirname(file)
  const three = packageFolder('@types/three', ROOT)
  const compilerOptions = {
    ...COMPILER_OPTIONS,
    // TypeScript reads a .ts file as CommonJS unless the nearest package.json says "type": "module", but the engine bundles every game as an ES module.
    ...(isModuleScope(folder) ? {} : { module: 'preserve', moduleResolution: 'bundler' }),
    lib: dom ? ['es2023', 'dom', 'dom.iterable'] : ['es2023'],
    types: [],
    // The engine that's running, as in sim and the page, so a game checks without the package installed beside it, and Three.js's types as that engine has them, which describe the THREE a view receives.
    paths: { [NAME]: [TYPES], ...(three === undefined ? {} : { three: [join(three, 'index.d.ts')] }) },
  }
  const result = await runTsc({ compilerOptions, file, timeout })
  const errors: string[] = []
  const read: string[] = []
  const other: string[] = []
  const game = real(folder)
  let keep = false
  for (const line of result.stdout.split(/\r?\n/)) {
    // A file name can hold a carriage return or a Unicode line separator, which . doesn't match.
    const match = /^([\s\S]+?)\((\d+),\d+\): error TS\d+: ([\s\S]*)$/.exec(line)
    const general = /^error TS\d+: ([\s\S]*)$/.exec(line)
    if (match) {
      const path = resolve(ROOT, match[1])
      keep = within(game, real(path))
      if (keep) errors.push(`${shownPath(path)}:${match[2]}: ${hinted(match[3])}`)
    } else if (general) {
      keep = false
      errors.push(`the TypeScript check failed: ${general[1]}`)
    } else if (keep && line.startsWith('  ')) {
      errors[errors.length - 1] += ` ${line.trim()}`
    } else if (isAbsolute(line)) {
      read.push(resolve(line))
    } else if (line.trim()) {
      other.push(line)
    }
  }
  // A type error can quote what a file holds, so a game that imports past its folder, the engine's files, and the declarations check needs fails the check instead of leaking the file's text. The real path is what counts, so a link out of the folder doesn't exempt it.
  const roots = [game, real(ENGINE)]
  const declarations = declarationFolders()
  const exempt = (path: string) => roots.some((root) => within(root, path)) || (/\.d\.[cm]?ts$/.test(path) && declarations.some((root) => within(root, path)))
  const stray = read.map(real).find((path) => !exempt(path))
  if (stray !== undefined) throw new BuildError(`${shownPath(stray)} is outside the folder; an import must come from the game's folder or ThreeJam's own files`)
  if (result.status !== 0 && !/error TS\d+/.test(result.stdout)) {
    errors.push(`the TypeScript check failed: ${`${other.join('\n')}${result.stderr}`.trim() || `exit ${result.status}`}`)
  }
  return errors
}

// The folders whose declaration files check may read outside the game's and the engine's: TypeScript's libs, and ThreeJam's own type packages (@types/three and the type packages it needs), as this ThreeJam finds them. The code packages those types name, like fflate, and any other node_modules, even one above the game or beside ThreeJam, are outside.
function declarationFolders(): string[] {
  const folders: string[] = []
  const typescript = packageFolder('typescript', ROOT)
  if (typescript !== undefined) {
    folders.push(join(typescript, 'lib'))
    // TypeScript 7 keeps its libs beside its compiler, in the package built for this platform.
    const native = packageFolder(`@typescript/typescript-${process.platform}-${process.arch}`, typescript)
    if (native !== undefined) folders.push(join(native, 'lib'))
  }
  const visit = (name: string, from: string): void => {
    const found = packageFolder(name, from)
    if (found === undefined || folders.includes(found)) return
    folders.push(found)
    for (const dependency of dependenciesOf(found)) if (dependency.startsWith('@types/')) visit(dependency, found)
  }
  for (const name of dependenciesOf(ROOT)) if (name.startsWith('@types/')) visit(name, ROOT)
  return folders.map(real)
}

// Where Node finds a package from a folder: in the nearest node_modules above it that has one.
function packageFolder(name: string, from: string): string | undefined {
  for (let folder = from; ; folder = dirname(folder)) {
    const found = join(folder, 'node_modules', name)
    if (basename(folder) !== 'node_modules' && existsSync(join(found, 'package.json'))) return found
    if (dirname(folder) === folder) return undefined
  }
}

function dependenciesOf(folder: string): string[] {
  const parsed: unknown = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'))
  return isRecord(parsed) && isRecord(parsed.dependencies) ? Object.keys(parsed.dependencies) : []
}

interface Tsc {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

// spawnSync's bound. tsc lists the files it read after its errors, so output cut short couldn't be checked for an import from outside the folder, and none of it is shown.
const MAX_TSC_BYTES = 1024 * 1024

// Ctrl-C, SIGTERM, and the SIGHUP of a closed terminal, which can come twice.
export const STOPS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const

// esbuild's service, which its API starts without saying which child it is. Node announces a child before it has its arguments.
let service: ChildProcess | undefined
subscribe('child_process', (message) => {
  if (typeof message !== 'object' || message === null || !('process' in message) || !(message.process instanceof ChildProcess)) return
  const child = message.process
  child.once('spawn', () => {
    if (child.spawnargs.includes(`--service=${esbuild.version}`)) service = child
  })
})

// esbuild's service shares this process's stderr, and while it watches files or has a build under way it can outlive this process, holding that stderr and even writing to it, so it goes as this process exits or a signal ends it. It's killed before esbuild.stop closes its stdin, since partway through a build that alone can leave it deadlocked, and then it prints so.
export function stopEsbuild(): void {
  service?.kill('SIGKILL')
  void esbuild.stop()
}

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

// The folders of the type checks still running, which this process removes if it ends first: as it exits, as an MCP server does when its client closes stdin, or on Ctrl-C, SIGTERM, or the SIGHUP of a closed terminal, which then end it as they would have. After a SIGKILL, each type check's watcher removes its folder, on macOS and Linux.
const checking = new Set<string>()

function removeChecking(): void {
  for (const config of checking) {
    try {
      rmSync(config, { recursive: true, force: true })
    } catch {
      // An end can't wait for a file Windows still holds a moment; the system's temporary folder keeps it.
    }
  }
}

process.on('exit', removeChecking)

function interrupted(signal: NodeJS.Signals): void {
  removeChecking()
  for (const name of STOPS) process.off(name, interrupted)
  endBy(signal)
}

// A listener changes what a signal does for the whole process, and run stops gently on its own, so these listen only while a type check runs.
function startChecking(config: string): void {
  if (checking.size === 0) for (const name of STOPS) process.on(name, interrupted)
  checking.add(config)
}

function stopChecking(config: string): void {
  checking.delete(config)
  if (checking.size === 0) for (const name of STOPS) process.off(name, interrupted)
}

// paths is only a tsconfig.json setting, so each check writes one for its file, where only this user can read it; a type that never terminates is stopped at the time limit.
async function runTsc({ compilerOptions, file, timeout }: { compilerOptions: object; file: string; timeout: number }): Promise<Tsc> {
  // tsc and its watcher, which removes the folder, run in ROOT, where a relative TMPDIR would lead them to another folder.
  const config = mkdtempSync(join(resolve(tmpdir()), 'threejam-check-'))
  startChecking(config)
  try {
    const project = join(config, 'tsconfig.json')
    writeFileSync(project, JSON.stringify({ compilerOptions, files: [file] }), { mode: 0o600, flag: 'wx' })
    return await new Promise((done, fail) => {
      const tsc = spawnTied(process.execPath, [typescriptEntry(), '-p', project, '--pretty', 'false', '--listFiles'], { cwd: ROOT, remove: config })
      const out: Buffer[] = []
      const errors: Buffer[] = []
      let bytes = 0
      let stopped: LimitError | undefined
      const stop = (error: LimitError) => {
        stopped ??= error
        tsc.kill('SIGKILL')
      }
      const late = new LimitError('TIMEOUT', `the type check ran past the ${timeout} s time limit; a type in the game may not terminate, or allow more time with --timeout`)
      const timer = setTimeout(() => stop(late), Math.min(Math.ceil(timeout * 1000), 2 ** 31 - 1))
      const collect = (into: Buffer[]) => (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes <= MAX_TSC_BYTES) into.push(chunk)
        else stop(new LimitError('OUTPUT_TOO_LARGE', `the type check printed more than ${MAX_TSC_BYTES / 1024 / 1024} MB, as thousands of type errors do, so it shows none; look for code that repeats one mistake, like a long list of data`))
      }
      tsc.stdout.on('data', collect(out))
      tsc.stderr.on('data', collect(errors))
      tsc.once('error', (error) => {
        clearTimeout(timer)
        fail(new Error(`the TypeScript check couldn't run: ${error.message}`))
      })
      // A stopped check settles as tsc exits: on Windows, the tsc.exe that tsc.js's job object ends can hold the pipes a moment longer, and what's left in them isn't needed.
      tsc.once('exit', () => {
        clearTimeout(timer)
        if (stopped === undefined) return
        tsc.stdout.destroy()
        tsc.stderr.destroy()
        fail(stopped)
      })
      tsc.once('close', (status) => {
        if (stopped !== undefined) fail(stopped)
        else done({ status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(errors).toString('utf8') })
      })
      tsc.stdin.end()
    })
  } finally {
    stopChecking(config)
    rmSync(config, { recursive: true, force: true })
  }
}

function isModuleScope(folder: string): boolean {
  for (const { json } of manifestsAbove(folder)) return json.type === 'module'
  return false
}

// npm's shims in node_modules/.bin are .cmd files on Windows, so this Node runs the script the package names.
function typescriptEntry(): string {
  let manifest: string
  try {
    manifest = fileURLToPath(import.meta.resolve('typescript/package.json'))
  } catch {
    throw new Error(`check needs the typescript package, which ${NAME} depends on; run npm install again`)
  }
  const parsed: unknown = JSON.parse(readFileSync(manifest, 'utf8'))
  const tsc = isRecord(parsed) && isRecord(parsed.bin) ? parsed.bin.tsc : undefined
  if (typeof tsc !== 'string') throw new Error(`${manifest} names no tsc to run`)
  return join(dirname(manifest), tsc)
}

export function describe(error: unknown): string {
  if (error instanceof UsageError || error instanceof LimitError || error instanceof BuildError || error instanceof BrowserError || error instanceof IoError) {
    return error.message
  }
  if (isSystemError(error)) return systemMessage(error)
  const inner = error instanceof RunError ? error.cause : error
  const where = locate(inner)
  const text = !(inner instanceof Error)
    ? errorText(inner)
    : inner.name === 'GameError' || inner.name === 'Error'
      ? inner.message
      : `${inner.name}: ${inner.message}`
  const line = where === undefined ? text : `${where}: ${text}`
  return error instanceof RunError ? `${line} (${during(error.phase, error.tick)})` : line
}

export { isSystemError, reasonOf }

function systemMessage(error: SystemError): string {
  return `couldn't ${error.syscall}${typeof error.path === 'string' ? ` ${error.path.replaceAll(sep, '/')}` : ''}: ${reasonOf(error)}`
}

function during(phase: Phase, tick: number): string {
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

function buildMessage(failure: unknown): string {
  if (!isRecord(failure) || !Array.isArray(failure.errors)) return String(failure)
  return failure.errors
    .map((error: unknown) => {
      if (!isRecord(error) || typeof error.text !== 'string') return String(error)
      const location = error.location
      return isRecord(location) && typeof location.file === 'string' && location.namespace !== 'threejam' ? `${location.file}:${location.line}: ${error.text}` : error.text
    })
    .join('; ')
}

// A frame reads "at name (place)" or "at place", where the place is a file URL or a path, which may hold spaces or a drive letter, then :line:column.
const errorFolders = new WeakMap<Error, readonly string[]>()

function locate(error: unknown): string | undefined {
  let stack = error instanceof Error ? (error.stack ?? '') : ''
  const folders = error instanceof Error ? (errorFolders.get(error) ?? []) : []
  if (error instanceof Error && typeof error.message === 'string' && error.message.includes('\n')) {
    // The message itself can hold lines that look like stack frames.
    const header = error.name === '' ? error.message : `${error.name}: ${error.message}`
    if (stack.startsWith(header)) stack = stack.slice(header.length)
  }
  for (const line of stack.split('\n')) {
    const match = /^\s*at (?:.*? \()?(.+?):(\d+):\d+\)?$/.exec(line)
    if (!match) continue
    let file = match[1]
    if (file.startsWith('file://')) {
      // A game can throw an error with any stack; a frame that names no file says nothing about where it failed.
      try {
        file = fileURLToPath(file)
      } catch {
        continue
      }
    }
    if (!isAbsolute(file) || file.startsWith(ENGINE + sep)) continue
    const own = folders.some((folder) => within(folder, file) && !file.slice(folder.length).includes(`${sep}node_modules${sep}`))
    if (!own && file.includes(`${sep}node_modules${sep}`)) continue
    return `${shownPath(file)}:${match[2]}`
  }
  return undefined
}

// Forward slashes on every OS keep messages the same for agents and tests.
function shownPath(file: string): string {
  return relative(process.cwd(), file).replaceAll(sep, '/')
}

// Game logic sees only the language, so these names fail with the fix attached.
const HINTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/'console'/, 'use ctx.print(...), which sim shows with the tick'],
  [/'(setTimeout|setInterval|performance|requestAnimationFrame)'/, 'count ticks with ctx.tick instead'],
  [/'(document|window|HTMLCanvasElement)'/, 'game logic has no page; draw in view.ts'],
]

function hinted(message: string): string {
  const hint = HINTS.find(([pattern]) => message.startsWith('Cannot find name') && pattern.test(message))
  return hint ? `${message.replace(/ Do you need.*$/, '')} Here, ${hint[1]}.` : message
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
