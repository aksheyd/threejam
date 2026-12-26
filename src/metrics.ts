// Internal performance metrics, off unless a caller starts a collector. Shared by Node, the sandbox, and the page, so it imports nothing from Node.
const METRIC_STAGES = ['bundling', 'startup', 'simulation', 'physics', 'rendering', 'screenshots'] as const
type MetricStage = (typeof METRIC_STAGES)[number]
const METRIC_SOURCES = ['node', 'sandbox', 'browser'] as const
type MetricSource = (typeof METRIC_SOURCES)[number]

// Memory is that of the whole process, sampled at the start and end of calls 1, 65, 129, and so on of each stage; deltaBytes sums the sampled changes and is negative when garbage collection frees more than the stage keeps.
interface MemoryMetrics {
  readonly peakBytes: number
  readonly deltaBytes: number
  readonly lastBytes: number
}

interface StageMetrics {
  readonly source: MetricSource
  readonly stage: MetricStage
  readonly count: number
  readonly failures: number
  readonly totalMs: number
  readonly minMs: number
  readonly maxMs: number
  readonly heap: MemoryMetrics | null
  readonly rss: MemoryMetrics | null
}

export interface MetricsReport {
  readonly version: 1
  readonly stages: readonly StageMetrics[]
}

// The host's clock and memory, kept out of the game's reach. A memory reading is null where the host has none.
export interface MetricProbes {
  now(): number
  heap(): number | null
  rss(): number | null
}

interface MutableMemory {
  peakBytes: number
  deltaBytes: number
  lastBytes: number
}

interface MutableStage {
  readonly source: MetricSource
  readonly stage: MetricStage
  count: number
  failures: number
  totalMs: number
  minMs: number
  maxMs: number
  heap: MutableMemory | null
  rss: MutableMemory | null
}

// A stage appears in reports only once a call ends or a report is merged.
interface Track {
  started: number
  entry: MutableStage | null
}

declare global {
  // esbuild sets this to false for exported games; Node runs the engine directly and leaves it undefined.
  const THREEJAM_INCLUDE_METRICS: boolean | undefined
}

const MEMORY_INTERVAL = 64

export interface MetricSpan {
  readonly sampled: boolean
  end(failed?: boolean): void
}

// Taken when the module loads, before the guard swaps the clock for the stand-in game code sees. Game code can replace built-ins, so metrics keep the originals.
const apply = Reflect.apply
const get = Reflect.get
const create = Object.create
const define = Object.defineProperty
const isFiniteNumber = Number.isFinite
const toNumber = Number
const NO_ARGS: [] = []
const platform = platformProbes()

const UNRECORDED: MetricSpan = { sampled: false, end() {} }

export const metrics: { collector: MetricsCollector | undefined } = { collector: undefined }

export function startMetrics(options: { readonly source?: MetricSource; readonly probes?: MetricProbes; readonly startupRecorded?: boolean } = {}): MetricsCollector {
  if (metrics.collector !== undefined) throw new Error('performance metrics are already being collected')
  const probes = options.probes ?? platform
  if (probes === undefined) throw new Error('this runtime has no clock for performance metrics')
  const source = options.source ?? (typeof document === 'undefined' ? 'node' : 'browser')
  const collector = new MetricsCollector(source, probes, options.startupRecorded === true)
  metrics.collector = collector
  return collector
}

export class MetricsCollector {
  readonly source: MetricSource
  readonly #probes: MetricProbes
  readonly #tracks = dictionary<MetricSource, Partial<Record<MetricStage, Track>>>()
  #stopped = false

  constructor(source: MetricSource, probes: MetricProbes, startupRecorded = false) {
    this.source = source
    this.#probes = probes
    // The sandbox child records the loading of the bundle as the first startup call.
    if (startupRecorded) this.#track(source, 'startup').started = 1
  }

  begin(stage: MetricStage, probes: MetricProbes = this.#probes, source: MetricSource = this.source): MetricSpan {
    try {
      const track = this.#track(source, stage)
      const sampled = track.started++ % MEMORY_INTERVAL === 0
      const heap = sampled ? probes.heap() : null
      const rss = sampled ? probes.rss() : null
      const started = probes.now()
      let ended = false
      return {
        sampled,
        end: (failed = false) => {
          if (ended) return
          ended = true
          this.#finish(track, source, stage, probes, started, sampled, heap, rss, failed)
        },
      }
    } catch {
      // A measurement that can't start leaves the work to run unmeasured.
      return UNRECORDED
    }
  }

  // For callers that read memory asynchronously before they begin a call.
  samplesNext(stage: MetricStage, source: MetricSource = this.source): boolean {
    return (this.#tracks[source]?.[stage]?.started ?? 0) % MEMORY_INTERVAL === 0
  }

  measure<T>(stage: MetricStage, work: () => T): T {
    // Synchronous calls, which include every tick, record without a span object.
    const probes = this.#probes
    let track: Track
    let sampled: boolean
    let heap: number | null
    let rss: number | null
    let started: number
    try {
      track = this.#track(this.source, stage)
      sampled = track.started++ % MEMORY_INTERVAL === 0
      heap = sampled ? probes.heap() : null
      rss = sampled ? probes.rss() : null
      started = probes.now()
    } catch {
      // A measurement that can't start leaves the work to run unmeasured.
      return work()
    }
    let result: T
    try {
      result = work()
    } catch (error) {
      this.#finish(track, this.source, stage, probes, started, sampled, heap, rss, true)
      throw error
    }
    this.#finish(track, this.source, stage, probes, started, sampled, heap, rss, false)
    return result
  }

  async measureAsync<T>(stage: MetricStage, work: () => Promise<T>): Promise<T> {
    const span = this.begin(stage)
    let result: T
    try {
      result = await work()
    } catch (error) {
      span.end(true)
      throw error
    }
    span.end()
    return result
  }

  #finish(track: Track, source: MetricSource, stage: MetricStage, probes: MetricProbes, started: number, sampled: boolean, heap: number | null, rss: number | null, failed: boolean): void {
    try {
      const elapsed = probes.now() - started
      const duration = elapsed > 0 ? elapsed : 0
      const heapEnd = sampled ? probes.heap() : null
      const rssEnd = sampled ? probes.rss() : null
      if (this.#stopped) return
      const entry = track.entry ?? this.#create(track, source, stage)
      add(entry, 1, failed ? 1 : 0, duration, duration, duration)
      if (sampled) {
        entry.heap = sampleMemory(entry.heap, heap, heapEnd)
        entry.rss = sampleMemory(entry.rss, rss, rssEnd)
      }
    } catch {
      // Recording metrics never changes the work's result or the error it threw.
    }
  }

  // Adds what a sandbox or a page collected, which the parent checks since the game ran in that realm.
  merge(value: unknown, expected?: MetricSource): boolean {
    if (this.#stopped) return false
    const report = parseMetrics(value)
    if (report === undefined) return false
    if (expected !== undefined) {
      for (let i = 0; i < report.stages.length; i++) {
        const stage = report.stages[i]
        // Only the host records screenshots; a page records its own startup, simulation, physics, and rendering.
        if (stage.source !== expected || (expected === 'browser' && stage.stage === 'screenshots')) return false
      }
    }
    // Check every sum first, so a report that would overflow changes nothing.
    for (let i = 0; i < report.stages.length; i++) {
      const stage = report.stages[i]
      const entry = this.#tracks[stage.source]?.[stage.stage]?.entry
      if (entry === undefined || entry === null) continue
      if (stage.count > 0 && (!Number.isSafeInteger(entry.count + stage.count) || !isFiniteNumber(entry.totalMs + stage.totalMs))) return false
      if (entry.heap !== null && stage.heap !== null && !isFiniteNumber(entry.heap.deltaBytes + stage.heap.deltaBytes)) return false
      if (entry.rss !== null && stage.rss !== null && !isFiniteNumber(entry.rss.deltaBytes + stage.rss.deltaBytes)) return false
    }
    for (let i = 0; i < report.stages.length; i++) {
      const stage = report.stages[i]
      const track = this.#track(stage.source, stage.stage)
      const entry = track.entry ?? this.#create(track, stage.source, stage.stage)
      add(entry, stage.count, stage.failures, stage.totalMs, stage.minMs, stage.maxMs)
      entry.heap = addMemory(entry.heap, stage.heap)
      entry.rss = addMemory(entry.rss, stage.rss)
    }
    return true
  }

  snapshot(): MetricsReport {
    const stages: StageMetrics[] = []
    for (let i = 0; i < METRIC_SOURCES.length; i++) {
      for (let j = 0; j < METRIC_STAGES.length; j++) {
        const entry = this.#tracks[METRIC_SOURCES[i]]?.[METRIC_STAGES[j]]?.entry
        if (entry !== undefined && entry !== null) append(stages, { ...entry, heap: entry.heap === null ? null : { ...entry.heap }, rss: entry.rss === null ? null : { ...entry.rss } })
      }
    }
    return { version: 1, stages }
  }

  stop(): MetricsReport {
    const exact = this.snapshot()
    this.#stopped = true
    if (metrics.collector === this) metrics.collector = undefined
    const stages: StageMetrics[] = []
    for (let i = 0; i < exact.stages.length; i++) {
      const stage = exact.stages[i]
      append(stages, {
        source: stage.source,
        stage: stage.stage,
        count: capCount(stage.count),
        failures: capCount(stage.failures),
        totalMs: roundMetric(stage.totalMs, 'time'),
        minMs: roundMetric(stage.minMs, 'time'),
        maxMs: roundMetric(stage.maxMs, 'time'),
        heap: roundMemory(stage.heap),
        rss: roundMemory(stage.rss),
      })
    }
    return { version: 1, stages }
  }

  #track(source: MetricSource, stage: MetricStage): Track {
    let tracks = this.#tracks[source]
    if (tracks === undefined) {
      tracks = dictionary<MetricStage, Track>()
      this.#tracks[source] = tracks
    }
    let track = tracks[stage]
    if (track === undefined) {
      track = { started: 0, entry: null }
      tracks[stage] = track
    }
    return track
  }

  #create(track: Track, source: MetricSource, stage: MetricStage): MutableStage {
    const entry: MutableStage = { source, stage, count: 0, failures: 0, totalMs: 0, minMs: 0, maxMs: 0, heap: null, rss: null }
    track.entry = entry
    return entry
  }
}

const MULTIPLIERS = [1, 1.5, 2, 3, 4, 5, 6, 8]

type MetricKind = 'time' | 'memory' | 'throughput'

interface MetricScale {
  readonly values: readonly number[]
  readonly midpoints: readonly number[]
}

const scales: Partial<Record<MetricKind, MetricScale>> = create(null)

// A value halfway between two representative values rounds away from zero.
export function roundMetric(value: number, kind: MetricKind): number {
  if (value === 0) return 0
  if (value !== value) return value
  let scale = scales[kind]
  if (scale === undefined) {
    const values: number[] = []
    const midpoints: number[] = []
    const first = kind === 'memory' ? 3 : -3
    const last = kind === 'memory' ? 11 : 8
    for (let exponent = first; exponent < last; exponent++) {
      for (let i = 0; i < MULTIPLIERS.length; i++) {
        const multiplier = MULTIPLIERS[i]
        const next = i + 1 < MULTIPLIERS.length ? MULTIPLIERS[i + 1] : 10
        append(values, toNumber(`${multiplier}e${exponent}`))
        append(midpoints, toNumber(`${(multiplier + next) / 2}e${exponent}`))
      }
    }
    append(values, toNumber(`1e${last}`))
    scale = { values, midpoints }
    scales[kind] = scale
  }
  const magnitude = value < 0 ? -value : value
  const { values, midpoints } = scale
  let rounded = values[0]
  if (magnitude >= values[values.length - 1]) rounded = values[values.length - 1]
  else if (magnitude > values[0]) {
    let i = 0
    while (i < midpoints.length && magnitude >= midpoints[i]) i++
    rounded = values[i]
  }
  return value < 0 ? -rounded : rounded
}

function roundMemory(memory: MemoryMetrics | null): MemoryMetrics | null {
  return memory === null ? null : {
    peakBytes: roundMetric(memory.peakBytes, 'memory'),
    deltaBytes: roundMetric(memory.deltaBytes, 'memory'),
    lastBytes: roundMetric(memory.lastBytes, 'memory'),
  }
}

function capCount(count: number): number {
  return count > 1000000 ? 1000000 : count
}

// A dictionary without a prototype, so properties game code adds to Object.prototype don't reach it.
function dictionary<K extends string, V>(): Partial<Record<K, V>> {
  return create(null)
}

function append<T>(array: T[], value: T): void {
  define(array, array.length, { value, writable: true, enumerable: true, configurable: true })
}

function larger(a: number, b: number): number {
  return a > b ? a : b
}

function add(entry: MutableStage, count: number, failures: number, total: number, min: number, max: number): void {
  if (count === 0) return
  entry.minMs = entry.count === 0 || min < entry.minMs ? min : entry.minMs
  entry.maxMs = entry.count === 0 ? max : larger(entry.maxMs, max)
  entry.count += count
  entry.failures += failures
  entry.totalMs += total
}

function sampleMemory(into: MutableMemory | null, start: number | null, end: number | null): MutableMemory | null {
  if (start === null || end === null) return into
  const peak = larger(start, end)
  if (into === null) return { peakBytes: peak, deltaBytes: end - start, lastBytes: end }
  into.peakBytes = larger(into.peakBytes, peak)
  into.deltaBytes += end - start
  into.lastBytes = end
  return into
}

function addMemory(into: MutableMemory | null, next: MemoryMetrics | null): MutableMemory | null {
  if (next === null) return into
  if (into === null) return { ...next }
  into.peakBytes = larger(into.peakBytes, next.peakBytes)
  into.deltaBytes += next.deltaBytes
  into.lastBytes = next.lastBytes
  return into
}

// Writes the report without JSON.stringify, which would call a toJSON that game code added to Object.prototype.
export function stringifyMetrics(report: MetricsReport): string {
  let text = '{"version":1,"stages":['
  for (let i = 0; i < report.stages.length; i++) {
    const stage = report.stages[i]
    if (i > 0) text += ','
    text += `{"source":"${stage.source}","stage":"${stage.stage}","count":${numberText(stage.count)},"failures":${numberText(stage.failures)},"totalMs":${numberText(stage.totalMs)},"minMs":${numberText(stage.minMs)},"maxMs":${numberText(stage.maxMs)},"heap":${memoryText(stage.heap)},"rss":${memoryText(stage.rss)}}`
  }
  return text + ']}'
}

function memoryText(memory: MemoryMetrics | null): string {
  return memory === null ? 'null' : `{"peakBytes":${numberText(memory.peakBytes)},"deltaBytes":${numberText(memory.deltaBytes)},"lastBytes":${numberText(memory.lastBytes)}}`
}

function numberText(value: number): string {
  return isFiniteNumber(value) ? `${value}` : 'null'
}

export function parseMetrics(value: unknown): MetricsReport | undefined {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.stages)) return undefined
  const stages: StageMetrics[] = []
  const seen = new Set<string>()
  for (const item of value.stages) {
    if (!isRecord(item)) return undefined
    const source = METRIC_SOURCES.find((each) => each === item.source)
    const stage = METRIC_STAGES.find((each) => each === item.stage)
    const { count, failures, totalMs, minMs, maxMs } = item
    if (source === undefined || stage === undefined || !isCount(count) || !isCount(failures) || failures > count || !isTime(totalMs) || !isTime(minMs) || !isTime(maxMs)) return undefined
    const heap = parseMemory(item.heap)
    const rss = parseMemory(item.rss)
    const key = `${source}:${stage}`
    if (heap === undefined || rss === undefined || seen.has(key)) return undefined
    seen.add(key)
    stages.push({ source, stage, count, failures, totalMs, minMs, maxMs, heap, rss })
  }
  return { version: 1, stages }
}

function parseMemory(value: unknown): MemoryMetrics | null | undefined {
  if (value === null) return null
  if (!isRecord(value)) return undefined
  const { peakBytes, deltaBytes, lastBytes } = value
  if (!isTime(peakBytes) || typeof deltaBytes !== 'number' || !Number.isFinite(deltaBytes) || !isTime(lastBytes)) return undefined
  return { peakBytes, deltaBytes, lastBytes }
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isCallable(value: unknown): value is (this: unknown, ...args: string[]) => unknown {
  return typeof value === 'function'
}

function platformProbes(): MetricProbes | undefined {
  const clock: unknown = Reflect.get(globalThis, 'performance')
  if (!isRecord(clock) || !isCallable(clock.now)) return undefined
  const now = clock.now
  const proc: unknown = Reflect.get(globalThis, 'process')
  const usage = isRecord(proc) && typeof proc.memoryUsage === 'function' ? proc.memoryUsage : undefined
  const resident: unknown = usage === undefined ? undefined : Reflect.get(usage, 'rss')
  const getBuiltin: unknown = usage !== undefined && isRecord(proc) ? proc.getBuiltinModule : undefined
  // V8 is loaded only when a call samples memory, so runs without metrics don't load it.
  let v8: unknown
  let heapStatistics: unknown
  return {
    now: () => {
      const value: unknown = apply(now, clock, NO_ARGS)
      return typeof value === 'number' ? value : 0
    },
    heap: () => {
      if (usage !== undefined) {
        if (v8 === undefined && isCallable(getBuiltin)) {
          v8 = apply(getBuiltin, proc, ['node:v8'])
          heapStatistics = isRecord(v8) ? v8.getHeapStatistics : undefined
        }
        return isCallable(heapStatistics) ? numberAt(apply(heapStatistics, v8, NO_ARGS), 'used_heap_size') : null
      }
      return numberAt(get(clock, 'memory'), 'usedJSHeapSize')
    },
    rss: () => {
      if (!isCallable(resident)) return null
      const value: unknown = apply(resident, usage, NO_ARGS)
      return typeof value === 'number' && isFiniteNumber(value) ? value : null
    },
  }
}

function numberAt(value: unknown, key: string): number | null {
  if (!isRecord(value)) return null
  const number: unknown = get(value, key)
  return typeof number === 'number' && isFiniteNumber(number) ? number : null
}
