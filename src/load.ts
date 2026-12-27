import type { InputOptions } from './input.ts'
import { setMaxListeners } from 'node:events'
import { accessSync, closeSync, constants, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { SourceMap } from 'node:module'
import { availableParallelism, totalmem } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import * as esbuild from 'esbuild'
import { FILE_HEAD, fileProblem, isModelFile, isSoundFile } from './assets.ts'
import { callSignal } from './cancellation.ts'
import { confinePlugin, confineRoots, real } from './confine.ts'
import { assetsIn, modelProblemIn, modelsIn } from './folder.ts'
import { reasonOf } from './fs-errors.ts'
import { BuildError, GameError, IoError, RunError, UsageError, show } from './errors.ts'
import { ENGINE, NAME, ROOT, engineFile } from './package.ts'
import { metrics } from './metrics.ts'
import type { Request } from './sandbox.ts'
import type { LogEntry, Snapshot, SoundEntry } from './types.ts'
import { parseReply, inChild, failed, LimitError, HEAP_MB, BUNDLE } from './sandbox-process.ts'
import { errorFolders, buildMessage } from './load-errors.ts'
import { timeLimit, bundleWithin } from './bundling.ts'

const ENTRY = 'threejam:entry'

type BundleMap = Pick<SourceMap, 'findOrigin'>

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
  return inPool(() => run(options.seed, cancel))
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
    const error = failed(reply.failure, map(), seconds)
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

// An MCP call's single simulation or screenshot takes a place in the same pool as seeds, so many calls at once don't each start a process.
export async function inPool<T>(work: () => Promise<T>): Promise<T> {
  const cancel = callSignal()
  if (cancel === undefined) return work()
  if (!(await seedSlots.take(cancel))) throw new Error('the run was cancelled')
  try {
    if (cancel.aborted) throw new Error('the run was cancelled')
    return await work()
  } finally {
    seedSlots.give()
  }
}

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
function bundle(files: GameFiles, driver: string | undefined, seconds: number): Promise<{ code: string; map: () => BundleMap }> {
  const collector = metrics.collector
  return collector === undefined ? bundleGame(files, driver, seconds) : collector.measureAsync('bundling', () => bundleGame(files, driver, seconds))
}

interface Built {
  readonly code: string
  readonly map: string
}

interface EngineBuilt extends Built {
  readonly api: string
}

let engineCache: { readonly stamp: string; readonly built: Promise<EngineBuilt>; readonly api: Promise<string> } | undefined
const SOURCE_ENGINE = engineFile('index').endsWith('.ts')

// A source checkout can change while a long-running process, such as the MCP server, stays open.
function sourceStamp(): string {
  const files = readdirSync(ENGINE, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts'))
    .map((name) => join(ENGINE, name))
  for (const name of ['package.json', 'tsconfig.json', 'jsconfig.json']) files.push(join(ROOT, name))
  let stamp = ''
  for (const file of files) {
    const stat = statSync(file, { throwIfNoEntry: false })
    stamp += stat === undefined ? `${file}:-\n` : `${file}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}:${stat.size}\n`
  }
  return stamp
}

async function buildBundle(options: esbuild.BuildOptions, seconds: number, name: string): Promise<Built> {
  const build = esbuild
    .build({
      ...options,
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'neutral',
      target: 'es2023',
      sourcemap: 'external',
      sourcesContent: false,
      // Sources are relative to ROOT, where the bundle would be if it were written.
      outfile: join(ROOT, BUNDLE),
      logLevel: 'silent',
    })
    .catch((failure: unknown) => {
      throw new BuildError(buildMessage(failure))
    })
  const result = await bundleWithin(build, seconds)
  const script = result.outputFiles.find((file) => file.path.endsWith('.js'))
  const map = result.outputFiles.find((file) => file.path.endsWith('.map'))
  if (script === undefined || map === undefined) throw new Error(`esbuild made no script and source map for ${name}`)
  const prefix = `var ${options.globalName} = `
  if (!script.text.startsWith(prefix)) throw new Error(`esbuild made an unexpected script for ${name}`)
  // Return the bundle directly so game code has no binding through which to reach it.
  return { code: 'return'.padEnd(prefix.length) + script.text.slice(prefix.length), map: map.text }
}

// The public index lists its exports by name. Other export forms fall back to a confined build.
function namedIndexExports(): string[] | undefined {
  let source: string
  try {
    source = readFileSync(engineFile('index'), 'utf8')
  } catch {
    return undefined
  }
  const names: string[] = []
  const rest = source.replace(/^export\s+(type\s+)?\{([^}]*)\}(?:\s+from\s+(['"])[^'"]+\3)?\s*;?/gm, (all: string, type: string | undefined, list: string) => {
    if (type !== undefined) return ''
    const found: string[] = []
    for (const raw of list.split(',')) {
      const item = raw.trim()
      if (item === '' || /^type\s/.test(item)) continue
      const match = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(item)
      if (match === null) return all
      found.push(match[2] ?? match[1])
    }
    names.push(...found)
    return ''
  })
  return /\b(?:export|import)\b/.test(rest) ? undefined : names
}

// An ES module with the public exports gives games the same namespace object as the page.
async function apiModule(seconds: number): Promise<string> {
  let names = namedIndexExports()
  if (names === undefined) {
    const build = esbuild
      .build({
        entryPoints: [engineFile('index')],
        bundle: true,
        plugins: [confinePlugin({ roots: { engine: real(ENGINE), game: real(ROOT), driver: undefined }, seeds: [] })],
        write: false,
        format: 'esm',
        platform: 'neutral',
        metafile: true,
        outfile: join(ROOT, BUNDLE),
        logLevel: 'silent',
      })
      .catch((failure: unknown) => {
        throw new BuildError(buildMessage(failure))
      })
    const result = await bundleWithin(build, seconds)
    names = Object.values(result.metafile.outputs).flatMap((output) => output.exports)
  }
  return [
    'const api = getAPI()',
    ...names.map((name, i) => `const value${i} = api[${JSON.stringify(name)}]\nexport { value${i} as ${name} }`),
  ].join('\n')
}

function cachedEngine(seconds: number): Promise<EngineBuilt> {
  const stamp = SOURCE_ENGINE ? sourceStamp() : ''
  if (engineCache === undefined || stamp !== engineCache.stamp) {
    const entry = [
      `export { sandbox } from ${JSON.stringify(engineFile('sandbox'))}`,
      `export const api = () => require(${JSON.stringify(engineFile('index'))})`,
    ].join('\n')
    const api = apiModule(seconds)
    const built = Promise.all([
      buildBundle({
        entryPoints: [ENTRY],
        globalName: '__threejamEngine',
        plugins: [
          entryPlugin(entry),
          confinePlugin({ roots: { engine: real(ENGINE), game: real(ROOT), driver: undefined }, seeds: [] }),
        ],
      }, seconds, engineFile('sandbox')),
      api,
    ]).then(([engine, api]) => ({ ...engine, api }))
    const cache = { stamp, built, api }
    engineCache = cache
    built.catch(() => {
      if (engineCache === cache) engineCache = undefined
    })
  }
  return engineCache.built
}

function lines(text: string): number {
  let count = 0
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) count++
  return count
}

async function bundleGame(files: GameFiles, driver: string | undefined, seconds: number): Promise<{ code: string; map: () => BundleMap }> {
  const roots = confineRoots({ game: files.folder, driver: driver === undefined ? undefined : dirname(driver) })
  const seeds = [files.game]
  const load = (file: string) => `() => require(${JSON.stringify(file)})`
  const entry = `export { connect } from 'threejam:bridge'\nexport const game = ${load(files.game)}\nexport const driver = ${driver === undefined ? 'undefined' : load(driver)}\n`
  const cached = cachedEngine(seconds)
  const apiContent = engineCache?.api ?? cached.then((engine) => engine.api)
  const api: esbuild.Plugin = {
    name: 'threejam-api',
    setup(build) {
      build.onResolve({ filter: /^threejam$/ }, (args) => (args.path === NAME ? { path: 'api', namespace: 'threejam-api' } : undefined))
      build.onResolve({ filter: /^threejam:bridge$/ }, (args) => ((args.namespace === 'threejam' && args.importer === 'entry') || args.namespace === 'threejam-api' ? { path: 'bridge', namespace: 'threejam-bridge' } : undefined))
      build.onLoad({ filter: /.*/, namespace: 'threejam-bridge' }, () => ({
        contents: 'let source\nexport const connect = (get) => { source = get }\nexport const getAPI = () => source()',
        loader: 'js',
      }))
      build.onLoad({ filter: /.*/, namespace: 'threejam-api' }, async () => ({ contents: `import { getAPI } from 'threejam:bridge'\n${await apiContent}`, loader: 'js' }))
    },
  }
  const plugins = [entryPlugin(entry), api, confinePlugin({ roots, seeds, driver })]
  const [engine, game] = await Promise.all([
    cached,
    buildBundle({ entryPoints: [ENTRY], globalName: '__threejamGame', plugins }, seconds, files.game),
  ])
  // Separate scopes keep the engine's internals out of the game's reach.
  const first = '"use strict";\n((engine, game) => {\ngame.connect(() => engine.api());\nengine.sandbox({ game: game.game, driver: game.driver });\n})((() => {\n'
  const middle = '\n})(), (() => {\n'
  const last = '\n})());\n'
  const code = first + engine.code + middle + game.code + last
  let parsed: BundleMap | undefined
  // Only errors need the source map, so successful runs skip parsing it.
  return {
    code,
    map: () => {
      if (parsed === undefined) {
        const engineMap = new SourceMap(JSON.parse(engine.map))
        const gameMap = new SourceMap(JSON.parse(game.map))
        const engineStart = lines(first)
        const gameStart = engineStart + lines(engine.code) + lines(middle)
        parsed = {
          findOrigin(line, column) {
            return line > gameStart ? gameMap.findOrigin(line - gameStart, column) : engineMap.findOrigin(line - engineStart, column)
          },
        }
      }
      return parsed
    },
  }
}

// The one entry point: the generated glue, loaded from a namespace so it isn't a file on disk. confinePlugin confines everything it pulls in.
function entryPlugin(entry: string): esbuild.Plugin {
  return {
    name: 'threejam-entry',
    setup(build) {
      build.onResolve({ filter: new RegExp(`^${ENTRY}$`) }, (args) => (args.kind === 'entry-point' ? { path: 'entry', namespace: 'threejam' } : undefined))
      build.onLoad({ filter: /.*/, namespace: 'threejam' }, () => ({ contents: entry, loader: 'ts', resolveDir: ROOT }))
    },
  }
}
