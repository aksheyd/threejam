import { accessSync, constants, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { IoError, UsageError, quote } from './errors.ts'
import { STOPS } from './typecheck.ts'
import { endBy, timeLimit } from './bundling.ts'
import { isSystemError, reasonOf } from './fs-errors.ts'
import { runGame, runSeeds } from './load.ts'
import { metrics, roundMetric, startMetrics, type MetricsReport } from './metrics.ts'
import { replaceFile } from './output.ts'
import { shoot } from './shot.ts'

const FLAT = `import { defineGame, group, type Entities } from 'threejam'

const entities = {
  camera: { lens: 'orthographic' },
  shapes: group(100, (i) => ({
    x: (i % 10) * 0.36 - 1.62,
    y: Math.floor(i / 10) * 0.27 - 1.2,
    w: 0.12,
    h: 0.12,
    shape: i % 2 === 0 ? 'square' as const : 'circle' as const,
    color: 'orange',
    vx: 0.5 + (i % 5) * 0.1,
  })),
} satisfies Entities

export default defineGame({
  title: '2D benchmark',
  entities,
  update(world, ctx) {
    for (const shape of world.shapes) {
      shape.x += shape.vx * ctx.dt
      if (shape.x > 1.9 || shape.x < -1.9) shape.vx = -shape.vx
    }
  },
})
`

const SOLID = `import { defineGame, group, type Entities } from 'threejam'

const entities = {
  camera: { lens: 'perspective', y: 1, z: 5 },
  sun: { light: 'sun', pitch: -1 },
  floor: { y: -1, w: 4, h: 0.2, d: 4, shape: 'box', color: 'gray', rigidbody: 'static', collider: 'box' },
  boxes: group(20, (i) => ({
    x: (i % 5) * 0.6 - 1.2,
    y: Math.floor(i / 5) * 0.5,
    w: 0.3,
    h: 0.3,
    d: 0.3,
    shape: 'box' as const,
    color: 'blue',
    rigidbody: 'dynamic' as const,
    collider: 'box' as const,
    bounce: 0.8,
    vx: 0.4,
    vy: 1,
  })),
} satisfies Entities

export default defineGame({
  title: '3D benchmark',
  entities,
  update(world) {
    for (const box of world.boxes) {
      if (box.grounded) box.vy = 2
      if (box.x > 1.8 || box.x < -1.8) box.vx = -box.vx
    }
  },
})
`

export interface BenchmarkOptions {
  readonly ticks?: number
  readonly parallel?: number
  readonly skipShot?: boolean
  readonly out?: string
  readonly timeout?: number
}

type Stages = MetricsReport['stages']

export async function benchmark(options: BenchmarkOptions = {}) {
  const { ticks = 1200, parallel = 4, skipShot = false, timeout } = options
  if (!Number.isInteger(ticks) || ticks < 1 || ticks > 100000) throw new UsageError(`--ticks must be a whole number from 1 to 100000, got ${ticks}`)
  if (!Number.isInteger(parallel) || parallel < 1 || parallel > 16) throw new UsageError(`--parallel must be a whole number from 1 to 16, got ${parallel}`)
  timeLimit(timeout)
  const out = options.out === undefined ? undefined : outputPath(options.out)

  const remove = () => {
    if (root !== undefined) rmSync(root, { recursive: true, force: true })
  }
  const onExit = () => {
    try {
      remove()
    } catch {
      // Windows may still hold a file as the process ends; the system's temporary folder keeps it.
    }
  }
  const interrupted = (signal: NodeJS.Signals) => {
    finishActive?.()
    unlisten()
    // A shot cleans up its Chrome first and then raises the signal again; its folder stays until the process exits.
    if (shooting) {
      process.once('exit', onExit)
      return
    }
    onExit()
    endBy(signal)
  }
  const unlisten = () => {
    process.off('exit', onExit)
    for (const signal of STOPS) process.off(signal, interrupted)
  }
  process.once('exit', onExit)
  for (const signal of STOPS) process.on(signal, interrupted)

  // Listen before making the folder, so a signal that comes as soon as it exists removes it too.
  let root: string | undefined
  try {
    root = mkdtempSync(join(resolve(tmpdir()), 'threejam-benchmark-'))
  } catch (error) {
    unlisten()
    throw new IoError(`couldn't make a folder for the benchmark: ${isSystemError(error) ? reasonOf(error) : String(error)}`)
  }

  let finishActive: (() => void) | undefined
  let shooting = false
  async function phase<T>(work: () => Promise<T>): Promise<{ value: T; exact: Stages }> {
    const outer = metrics.collector
    metrics.collector = undefined
    let collector: ReturnType<typeof startMetrics>
    try {
      collector = startMetrics({ source: 'node' })
    } catch (error) {
      metrics.collector = outer
      throw error
    }
    let finished: { exact: Stages } | undefined
    const finish = () => {
      if (finished === undefined) {
        const exact = collector.snapshot()
        collector.stop()
        metrics.collector = outer
        outer?.merge(exact)
        finished = { exact: exact.stages }
        finishActive = undefined
      }
      return finished
    }
    finishActive = finish
    try {
      const value = await work()
      return { value, ...finish() }
    } finally {
      finish()
    }
  }

  try {
    const games = []
    for (const [game, source] of [['2d', FLAT], ['3d', SOLID]] as const) {
      const dir = join(root, game)
      try {
        mkdirSync(dir)
        writeFileSync(join(dir, 'game.ts'), source, { mode: 0o600 })
      } catch (error) {
        throw new IoError(`couldn't write the benchmark game: ${isSystemError(error) ? reasonOf(error) : String(error)}`)
      }
      const simulation = await phase(() => runGame(dir, { ticks, seed: 0, timeout }))
      let screenshots: { exact: Stages } | null = null
      if (!skipShot) {
        shooting = true
        try {
          screenshots = await phase(() => shoot({ dir, at: [1, 10], out: join(dir, 'frame.png'), seed: 0, timeout }))
        } finally {
          shooting = false
        }
      }
      const batch = await phase(async () => {
        const started = performance.now()
        const seeds = Array.from({ length: parallel }, (_, i) => i)
        const runs = await runSeeds(dir, { ticks, timeout }, seeds, (run) => run)
        let completed = 0
        for (const run of runs) {
          if ('failure' in run) throw run.failure
          completed += run.tick
        }
        return { completed, ms: performance.now() - started }
      })

      const simulated = required(simulation.exact, 'sandbox', 'simulation')
      const captured = screenshots === null ? null : required(screenshots.exact, 'browser', 'screenshots')
      const rendering = screenshots === null ? null : required(screenshots.exact, 'browser', 'rendering')
      let heap: number | null = null
      let rss: number | null = null
      for (const stages of [simulation.exact, screenshots?.exact ?? [], batch.exact]) {
        for (const stage of stages) {
          if (stage.heap !== null && (heap === null || stage.heap.peakBytes > heap)) heap = stage.heap.peakBytes
          if (stage.rss !== null && (rss === null || stage.rss.peakBytes > rss)) rss = stage.rss.peakBytes
        }
      }
      games.push({
        game,
        startupMs: roundMetric(required(simulation.exact, 'sandbox', 'startup').totalMs, 'time'),
        bundlingMs: roundMetric(required(simulation.exact, 'node', 'bundling').totalMs, 'time'),
        physicsMs: roundMetric(required(simulation.exact, 'sandbox', 'physics').totalMs, 'time'),
        ticksPerSecond: throughput(simulated.count, simulated.totalMs),
        browserStartupMs: screenshots === null ? null : roundMetric(required(screenshots.exact, 'browser', 'startup').totalMs, 'time'),
        renderingMs: rendering === null ? null : roundMetric(rendering.totalMs / rendering.count, 'time'),
        screenshotMs: captured === null ? null : roundMetric(captured.totalMs / captured.count, 'time'),
        heapBytes: heap === null ? null : roundMetric(heap, 'memory'),
        rssBytes: rss === null ? null : roundMetric(rss, 'memory'),
        parallel: {
          runs: parallel,
          totalMs: roundMetric(batch.value.ms, 'time'),
          ticksPerSecond: throughput(batch.value.completed, batch.value.ms),
        },
      })
    }
    const result = { version: 1, ticks, games }
    unlisten()
    try {
      remove()
    } catch (error) {
      throw new IoError(`couldn't remove the benchmark's temporary folder: ${isSystemError(error) ? reasonOf(error) : String(error)}`)
    }
    if (out !== undefined) replaceFile(out, `${JSON.stringify(result, null, 2)}\n`, 0o600)
    return result
  } catch (error) {
    unlisten()
    onExit()
    throw error
  }
}

function outputPath(out: string): string {
  if (!/\.json$/i.test(out)) throw new UsageError(`--out ${quote(out)} should be a .json file, like benchmark.json`)
  const path = resolve(out)
  const shared = process.env.THREEJAM_METRICS
  if (shared !== undefined && shared !== '' && destination(shared) === destination(path)) throw new UsageError('--out and THREEJAM_METRICS must name different files')
  try {
    if (!statSync(dirname(path), { throwIfNoEntry: false })?.isDirectory()) throw new IoError(`couldn't write ${out.replaceAll('\\', '/')}: its folder doesn't exist`)
    if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new IoError(`couldn't write ${out.replaceAll('\\', '/')}: it is a folder`)
    accessSync(dirname(path), constants.W_OK)
  } catch (error) {
    if (error instanceof IoError) throw error
    throw new IoError(`couldn't write ${out.replaceAll('\\', '/')}: ${isSystemError(error) ? reasonOf(error) : String(error)}`)
  }
  return path
}

function destination(path: string): string {
  const absolute = resolve(path)
  let folder = dirname(absolute)
  try {
    folder = realpathSync.native(folder)
  } catch (error) {
    if (!isSystemError(error)) throw error
  }
  const full = join(folder, basename(absolute))
  return process.platform === 'darwin' || process.platform === 'win32' ? full.toLowerCase() : full
}

function required(stages: Stages, source: Stages[number]['source'], stage: Stages[number]['stage']): Stages[number] {
  const found = stages.find((entry) => entry.source === source && entry.stage === stage)
  if (found === undefined) throw new Error(`the benchmark recorded no ${source} ${stage} metrics`)
  return found
}

function throughput(ticks: number, ms: number): number {
  return roundMetric(ms > 0 ? ticks * 1000 / ms : 0, 'throughput')
}
