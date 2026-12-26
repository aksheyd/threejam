// The side of the sandbox that runs inside the realm each game gets: it fixes the realm's globals, then loads the game and its driver with the guard up and runs one simulation.
import type { InputOptions } from './input.ts'
import { parseGame, simulate, untilCondition } from './engine.ts'
import { RunError, UsageError, type Phase } from './errors.ts'
import type { Models } from './glb-data.ts'
import { loading, withStandIns } from './guard.ts'
import { startMetrics, stringifyMetrics, type MetricProbes, type MetricsCollector } from './metrics.ts'
import { defineDriver, driverFor, isDrive, type Drive, type Game, type LogEntry, type Snapshot, type SoundEntry } from './types.ts'

// The property of the realm's global object the child process finds the sandbox at.
export const SANDBOX = 'threejam'
// A temporary property the child process sets only when collecting metrics; sandbox() takes it away before any game module loads, and the child sets it again only after the run to read the report.
export const SANDBOX_METRICS = 'threejamMetrics'

export interface Request extends InputOptions {
  readonly ticks: number
  readonly set?: readonly string[]
  readonly seed?: number
  readonly every?: number
  readonly until?: string
  readonly only?: string
  readonly clip?: boolean
  readonly assets: readonly string[]
  readonly models?: Models
  // The driver as the command line named it, for messages; its code is in the bundle.
  readonly driver?: string
  // Only the tick and reached go back, for sim --seeds, which prints no entities, log, or sounds.
  readonly outcome?: boolean
}

export type Reply =
  | {
      readonly ok: true
      readonly snapshots: readonly Snapshot[]
      readonly logs: readonly LogEntry[]
      readonly sounds: readonly SoundEntry[]
      readonly tick: number
      readonly reached: boolean
    }
  | { readonly ok: false; readonly failure: Failure }

// lost means the reply couldn't be made, as when a game breaks the built-in objects it needs; timeout comes from the child process.
export type Failure =
  | { readonly kind: 'usage'; readonly message: string }
  | { readonly kind: 'run'; readonly phase: Phase; readonly tick: number; readonly thrown: Thrown }
  | { readonly kind: 'thrown'; readonly thrown: Thrown }
  | { readonly kind: 'timeout'; readonly at: Place }
  | { readonly kind: 'lost' }
  | { readonly kind: 'memory' }

export type Thrown = { readonly kind: 'error'; readonly name: string; readonly message: string; readonly stack: string } | { readonly kind: 'value'; readonly text: string }

// Where the game was, so a run that runs out of time can say: loading its modules, in start, in the driver before a tick, in update at a tick, or after the last tick.
export type Stage = 'load' | Phase | 'end'

export interface Place {
  readonly stage: Stage
  readonly tick: number
}

export interface Modules {
  readonly game: () => unknown
  readonly driver: (() => unknown) | undefined
}

let stage: Stage = 'load'
let updates = 0
let collected: MetricsCollector | undefined
let checkMemory: (() => void) | undefined

// The bundle calls this before any of the game's modules load, which happens on the first run.
export function sandbox(modules: Modules): void {
  // The realm has the language's built-ins and nothing else; its globals get fixed before a game can capture them.
  const memory: unknown = Reflect.get(globalThis, 'threejamMemory')
  if (typeof memory === 'function') {
    Reflect.deleteProperty(globalThis, 'threejamMemory')
    checkMemory = () => void Reflect.apply(memory, undefined, [])
  }
  withStandIns()
  // Browser pages that aren't cross-origin isolated, like the ones ThreeJam serves and exports, have no SharedArrayBuffer.
  Reflect.deleteProperty(globalThis, 'SharedArrayBuffer')
  const bridge: unknown = Reflect.get(globalThis, SANDBOX_METRICS)
  if (bridge !== undefined) {
    Reflect.deleteProperty(globalThis, SANDBOX_METRICS)
    if (isBridge(bridge)) {
      const collector = startMetrics({ source: 'sandbox', probes: bridge, startupRecorded: true })
      collected = collector
      bridge.attach(() => stringifyMetrics(collector.snapshot()))
    }
  }
  Reflect.set(globalThis, SANDBOX, Object.freeze({ run: (request: string) => reply(modules, request), where }))
}

function isBridge(value: unknown): value is MetricProbes & { attach(read: () => string): void } {
  return typeof value === 'object' && value !== null && 'now' in value && typeof value.now === 'function' && 'heap' in value && typeof value.heap === 'function' && 'rss' in value && typeof value.rss === 'function' && 'attach' in value && typeof value.attach === 'function'
}


// Concatenated from a fixed word and a count, so reading it after a timeout runs none of the game's code.
function where(): string {
  return `{"stage":"${stage}","tick":${stage === 'driver' ? updates + 1 : updates}}`
}

function reply(modules: Modules, request: string): string {
  let answer: Reply
  try {
    answer = { ok: true, ...simulated(modules, JSON.parse(request)) }
  } catch (error) {
    answer = { ok: false, failure: failureOf(error) }
  }
  try {
    return JSON.stringify(answer)
  } catch {
    return JSON.stringify({ ok: false, failure: { kind: 'lost' } })
  }
}

function simulated(modules: Modules, request: Request): Omit<Extract<Reply, { ok: true }>, 'ok'> {
  const startup = collected?.begin('startup')
  let game: Game
  let drive: Drive | undefined
  try {
    game = tracked(parseGame(defaultExport(loading(modules.game))))
    checkMemory?.()
    drive = modules.driver === undefined ? undefined : trackedDriver(driverIn(loading(modules.driver), request.driver))
    checkMemory?.()
  } catch (error) {
    startup?.end(true)
    throw error
  }
  startup?.end()
  const until = request.until === undefined ? undefined : untilCondition(request.until)
  const { ticks, press, hold, pointer, look, set, seed, every, clip, assets, models, only } = request
  const run = simulate(game, { ticks, press, hold, pointer, look, set, seed, every, clip, assets, models, drive, until, only })
  stage = 'end'
  if (request.outcome) return { snapshots: [], logs: [], sounds: [], tick: run.tick, reached: run.reached }
  const { snapshots } = run
  return { snapshots, logs: run.logs, sounds: run.sounds, tick: run.tick, reached: run.reached }
}

function defaultExport(module: unknown): unknown {
  return typeof module === 'object' && module !== null && 'default' in module ? module.default : undefined
}

function driverIn(module: unknown, name: string | undefined): Drive {
  const drive = defaultExport(module)
  if (isDrive(drive)) return drive
  throw new UsageError(`--driver ${name} must export default a function ({ world, tick, keys, pointer, random }) => keys or { keys, pointer }, or defineDriver(...)`)
}

function checked<T>(run: () => T): T {
  if (checkMemory === undefined) return run()
  try {
    return run()
  } finally {
    checkMemory()
  }
}

function tracked(game: Game): Game {
  const { start, update } = game
  return {
    ...game,
    start:
      start === undefined
        ? undefined
        : (world, ctx) => {
            stage = 'start'
            return checked(() => start.call(game, world, ctx))
          },
    update(world, ctx) {
      stage = 'update'
      updates += 1
      return checked(() => update.call(game, world, ctx))
    },
  }
}

function trackedDriver(drive: Drive): Drive {
  return defineDriver(() => {
    stage = 'driver'
    const driver = checked(() => driverFor(drive))
    return (frame) => {
      stage = 'driver'
      return checked(() => driver(frame))
    }
  })
}

function failureOf(error: unknown): Failure {
  if (error instanceof UsageError) return { kind: 'usage', message: error.message }
  if (error instanceof RunError) return { kind: 'run', phase: error.phase, tick: error.tick, thrown: thrownOf(error.cause) }
  return { kind: 'thrown', thrown: thrownOf(error) }
}

function thrownOf(value: unknown): Thrown {
  try {
    if (value instanceof Error) return { kind: 'error', name: String(value.name), message: String(value.message), stack: String(value.stack ?? '') }
    return { kind: 'value', text: String(value) }
  } catch {
    return { kind: 'value', text: 'a value that has no text' }
  }
}
