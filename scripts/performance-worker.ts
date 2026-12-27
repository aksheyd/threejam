// One measurement in a fresh process, using the engine of the checkout the controller names.
import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Driver, Game } from '../src/types.ts'

const SIMULATION = { relative: 0.15, absoluteMs: 5, pairs: 5, warningOnly: false, sandbox: false, metrics: false }
const SANDBOX = { relative: 0.2, absoluteMs: 30, pairs: 5, warningOnly: false, sandbox: true, metrics: false }

export const MODES = {
  simulation: SIMULATION,
  sandbox: SANDBOX,
  metrics: { ...SIMULATION, pairs: 3, warningOnly: true, metrics: true },
  'metrics-sandbox': { ...SANDBOX, pairs: 3, warningOnly: true, metrics: true },
} as const

export type Mode = keyof typeof MODES

export interface Workload {
  readonly name: string
  readonly mode: Mode
  readonly game: string
  // A file in the game's folder.
  readonly driver: string | null
  readonly ticks: number
  readonly repeats: number
  readonly seed: number
}

export interface Request {
  readonly checkout: string
  readonly dir: string
  readonly workload: Workload
}

export type Sample =
  | { readonly kind: 'time'; readonly ms: number; readonly hash: string }
  | { readonly kind: 'metrics'; readonly ms: number; readonly disabledMs: number; readonly enabledMs: number; readonly hash: string }

export class StateError extends Error {}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function record(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${what} is not an object`)
  return value
}

function isMode(value: unknown): value is Mode {
  return typeof value === 'string' && Object.hasOwn(MODES, value)
}

function positive(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error(`${what} must be a positive whole number`)
  return value
}

export function parseWorkload(value: unknown): Workload {
  const w = record(value, 'workload')
  if (typeof w.name !== 'string' || !isMode(w.mode) || typeof w.game !== 'string' || (w.driver !== null && typeof w.driver !== 'string') || typeof w.seed !== 'number' || !Number.isSafeInteger(w.seed)) throw new Error('invalid performance workload')
  return { name: w.name, mode: w.mode, game: w.game, driver: w.driver, ticks: positive(w.ticks, 'ticks'), repeats: positive(w.repeats, 'repeats'), seed: w.seed }
}

function parseRequest(value: unknown): Request {
  const r = record(value, 'request')
  if (typeof r.checkout !== 'string' || typeof r.dir !== 'string') throw new Error('invalid performance request')
  return { checkout: r.checkout, dir: r.dir, workload: parseWorkload(r.workload) }
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

export function parseSample(value: unknown): Sample {
  const data = record(value, 'performance worker result')
  if (typeof data.error === 'string') {
    if (data.stateError === true) throw new StateError(data.error)
    throw new Error(data.error)
  }
  if (typeof data.hash !== 'string' || !finite(data.ms)) throw new Error('the performance worker returned an invalid measurement')
  if (data.kind === 'time' && data.ms >= 0) return { kind: 'time', ms: data.ms, hash: data.hash }
  if (data.kind === 'metrics' && finite(data.disabledMs) && data.disabledMs >= 0 && finite(data.enabledMs) && data.enabledMs >= 0) {
    return { kind: 'metrics', ms: data.ms, disabledMs: data.disabledMs, enabledMs: data.enabledMs, hash: data.hash }
  }
  throw new Error('the performance worker returned an invalid measurement')
}

const clock = performance.now.bind(performance)

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (isRecord(value)) return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
  return value
}

function finalHash(value: unknown, ticks: number): string {
  const run = record(value, 'simulation result')
  if (run.tick !== ticks) throw new Error(`the simulation stopped at tick ${String(run.tick)}, expected ${ticks}`)
  if (!Array.isArray(run.snapshots) || run.snapshots.length === 0) throw new Error('the simulation returned no state')
  const last = record(run.snapshots[run.snapshots.length - 1], 'snapshot')
  if (last.tick !== ticks || !Array.isArray(last.entities) || !Array.isArray(run.logs) || !Array.isArray(run.sounds)) throw new Error('the simulation returned an invalid final state, log, or sound list')
  return createHash('sha256').update(JSON.stringify(canonical([run.tick, last.entities, run.logs, run.sounds]))).digest('hex')
}

function isGame(value: unknown): value is Game {
  return isRecord(value) && typeof value.update === 'function' && isRecord(value.entities)
}

function isDrive(value: unknown): value is Driver {
  return typeof value === 'function'
}

type Timed = Extract<Sample, { kind: 'time' }>

async function measure(request: Request): Promise<Sample> {
  const { checkout, dir, workload } = request
  const { ticks, repeats, seed } = workload
  const mode = MODES[workload.mode]
  let run: () => Timed | Promise<Timed>

  if (mode.sandbox) {
    const loader: typeof import('../src/load.ts') = await import(pathToFileURL(join(checkout, 'src', 'load.ts')).href)
    if (typeof loader.runGame !== 'function') throw new Error('the engine has no runGame function')
    const options = {
      ticks,
      seed,
      timeout: 60,
      ...(workload.driver === null ? {} : { driver: join(dir, workload.driver) }),
    }
    run = async () => {
      let first: string | undefined
      const check = (result: unknown): string => {
        const hash = finalHash(result, ticks)
        if (first !== undefined && hash !== first) throw new StateError('repeated sandbox runs in one process ended in different states')
        first = hash
        return hash
      }
      // Repeated workloads measure later calls, after the process has loaded the game once.
      if (repeats > 1) check(await loader.runGame(dir, options))
      let ms = 0
      for (let i = 0; i < repeats; i++) {
        const began = clock()
        const result = await loader.runGame(dir, options)
        ms += elapsed(began, clock())
        check(result)
      }
      if (first === undefined) throw new Error('the sandbox returned no state')
      return { kind: 'time', ms, hash: first }
    }
  } else {
    const nodeUrl = pathToFileURL(join(checkout, 'src', 'node.ts')).href
    const folderUrl = pathToFileURL(dir + '/').href
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        if (specifier === 'threejam' && context.parentURL?.startsWith(folderUrl)) return next(nodeUrl, context)
        return next(specifier, context)
      },
    })
    let game: Game
    let drive: Driver | undefined
    try {
      const loaded: Record<string, unknown> = await import(pathToFileURL(join(dir, 'game.ts')).href)
      if (!isGame(loaded.default)) throw new Error(`${workload.game}/game.ts does not export a game`)
      game = loaded.default
      if (workload.driver !== null) {
        const driver: Record<string, unknown> = await import(pathToFileURL(join(dir, workload.driver)).href)
        if (!isDrive(driver.default)) throw new Error(`${workload.game}/${workload.driver} does not export a driver`)
        drive = driver.default
      }
    } finally {
      hooks.deregister()
    }

    const engine: typeof import('../src/node.ts') = await import(nodeUrl)
    if (typeof engine.simulate !== 'function') throw new Error('the engine has no simulate function')
    const original = game
    const driver = drive
    run = () => {
      let ms = 0
      let first: string | undefined
      for (let i = 0; i < repeats; i++) {
        let began: number | undefined
        let ended: number | undefined
        const timed: Game = {
          ...original,
          start(...args) {
            original.start?.(...args)
            began = clock()
          },
        }
        const result = engine.simulate(timed, {
          ticks,
          seed,
          folder: dir,
          ...(driver === undefined ? {} : { drive: driver }),
          until({ tick }) {
            if (tick === ticks) ended = clock()
            return false
          },
        })
        ms += elapsed(began, ended)
        const current = finalHash(result, ticks)
        if (first !== undefined && current !== first) throw new StateError('repeated simulations in one process ended in different states')
        first = current
      }
      if (first === undefined) throw new Error('the simulation returned no state')
      return { kind: 'time', ms, hash: first }
    }
  }

  if (!mode.metrics) return run()

  const metrics: typeof import('../src/metrics.ts') = await import(pathToFileURL(join(checkout, 'src', 'metrics.ts')).href)
  if (typeof metrics.startMetrics !== 'function') throw new Error('the engine has no startMetrics function')
  const hashes = new Set<string>()
  const once = async (collect: boolean): Promise<number> => {
    if (!collect) {
      const sample = await run()
      hashes.add(sample.hash)
      return sample.ms
    }
    const collector = metrics.startMetrics({ source: 'node' })
    try {
      const sample = await run()
      hashes.add(sample.hash)
      if (!collector.snapshot().stages.some((stage) => stage.stage === 'simulation' && stage.count > 0)) throw new Error('the engine recorded no simulation metrics')
      return sample.ms
    } finally {
      collector.stop()
    }
  }

  // Warm both paths before measuring, then balance the order so that each path runs first equally often.
  await once(false)
  await once(true)
  const disabledFirst = await once(false)
  const enabledFirst = await once(true)
  const enabledSecond = await once(true)
  const disabledSecond = await once(false)
  const [hash] = hashes
  if (hashes.size !== 1 || hash === undefined) throw new StateError('repeated simulations with and without metrics ended in different states')
  const disabledMs = (disabledFirst + disabledSecond) / 2
  const enabledMs = (enabledFirst + enabledSecond) / 2
  return { kind: 'metrics', ms: enabledMs - disabledMs, disabledMs, enabledMs, hash }
}

function elapsed(began: number | undefined, ended: number | undefined): number {
  if (!finite(began) || !finite(ended) || ended < began) throw new Error('the simulation did not provide valid timing clock readings')
  return ended - began
}

export function isMain(url: string): boolean {
  const entry = process.argv[1]
  return entry !== undefined && existsSync(entry) && realpathSync(resolve(entry)) === realpathSync(fileURLToPath(url))
}

if (isMain(import.meta.url)) {
  process.on('disconnect', () => process.exit(1))
  let reply: unknown
  let code = 0
  try {
    const input = process.argv[2]
    if (input === undefined) throw new Error('performance worker needs a request')
    reply = await measure(parseRequest(JSON.parse(input)))
  } catch (error) {
    reply = { error: error instanceof Error ? error.message : String(error), stateError: error instanceof StateError }
    code = 1
  }
  if (process.send === undefined) {
    console.error(JSON.stringify(reply))
    process.exit(1)
  } else {
    process.send(reply, () => process.exit(code))
  }
}
