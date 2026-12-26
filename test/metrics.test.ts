import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import pong from '../games/pong/game.ts'
import ragdoll from '../games/ragdoll/game.ts'
import { RunError } from '../src/errors.ts'
import { Session, defineGame, simulate } from '../src/index.ts'
import { metrics, parseMetrics, roundMetric, startMetrics, type MetricsReport } from '../src/metrics.ts'

afterEach(() => {
  metrics.collector?.stop()
})

test('metrics are off by default and aggregate time, memory, and failures when started', async () => {
  assert.equal(metrics.collector, undefined)
  let time = 0
  let heap = 100
  const collector = startMetrics({
    source: 'node',
    probes: { now: () => time, heap: () => heap, rss: () => null },
  })
  assert.throws(() => startMetrics(), /already being collected/)
  const result = collector.measure('simulation', () => {
    time += 3
    heap += 50
    collector.measure('physics', () => {
      time += 2
      heap -= 20
    })
    return 7
  })
  assert.equal(result, 7)
  const failure = new Error('failed')
  await assert.rejects(collector.measureAsync('bundling', async () => {
    time += 4
    throw failure
  }), (error) => error === failure)
  collector.measure('simulation', () => {
    time += 1
  })
  const late = collector.begin('rendering')
  const exact = collector.snapshot()
  assert.deepEqual(exact, {
    version: 1,
    stages: [
      { source: 'node', stage: 'bundling', count: 1, failures: 1, totalMs: 4, minMs: 4, maxMs: 4, heap: { peakBytes: 130, deltaBytes: 0, lastBytes: 130 }, rss: null },
      { source: 'node', stage: 'simulation', count: 2, failures: 0, totalMs: 6, minMs: 1, maxMs: 5, heap: { peakBytes: 130, deltaBytes: 30, lastBytes: 130 }, rss: null },
      { source: 'node', stage: 'physics', count: 1, failures: 0, totalMs: 2, minMs: 2, maxMs: 2, heap: { peakBytes: 150, deltaBytes: -20, lastBytes: 130 }, rss: null },
    ],
  })
  const report = collector.stop()
  late.end()
  assert.equal(metrics.collector, undefined)
  assert.deepEqual(report, {
    version: 1,
    stages: [
      { source: 'node', stage: 'bundling', count: 1, failures: 1, totalMs: 4, minMs: 4, maxMs: 4, heap: { peakBytes: 1000, deltaBytes: 0, lastBytes: 1000 }, rss: null },
      { source: 'node', stage: 'simulation', count: 2, failures: 0, totalMs: 6, minMs: 1, maxMs: 5, heap: { peakBytes: 1000, deltaBytes: 1000, lastBytes: 1000 }, rss: null },
      { source: 'node', stage: 'physics', count: 1, failures: 0, totalMs: 2, minMs: 2, maxMs: 2, heap: { peakBytes: 1000, deltaBytes: -1000, lastBytes: 1000 }, rss: null },
    ],
  })
  assert.deepEqual(collector.snapshot(), exact)
  const next = startMetrics()
  assert.equal(next.merge({ version: 1, stages: [{ stage: 'simulation' }] }), false)
  assert.equal(next.merge(parseMetrics(JSON.parse(JSON.stringify(report)))), true)
  assert.equal(next.merge(report), true)
  assert.equal(next.stop().stages.find((stage) => stage.stage === 'simulation')?.count, 4)
})

test('final metrics round aggregated values to fixed ranges and cap counts', () => {
  const probes = { now: () => 0, heap: () => null, rss: () => null }
  const entry = (source: 'node' | 'sandbox' | 'browser', time: number, memory: number, count = 1, failures = 0) => ({
    source,
    stage: 'simulation',
    count,
    failures,
    totalMs: time,
    minMs: time,
    maxMs: time,
    heap: { peakBytes: memory < 0 ? 0 : memory, deltaBytes: memory, lastBytes: memory < 0 ? 0 : memory },
    rss: null,
  })
  const cases: [time: number, memory: number, roundedTime: number, roundedMemory: number][] = [
    [0, 0, 0, 0],
    [-0, -0, 0, 0],
    [0.00001, 1, 0.001, 1000],
    [0.001, 1000, 0.001, 1000],
    [0.00124, -999, 0.001, -1000],
    [0.00125, -1250, 0.0015, -1500],
    [0.0045, 4500, 0.005, 5000],
    [0.009, -9000, 0.01, -10000],
    [1.4, 1400, 1.5, 1500],
    [1.74, 1740, 1.5, 1500],
    [1.75, 1750, 2, 2000],
    [2.4, 2400, 2, 2000],
    [2.5, -2500, 3, -3000],
    [3.5, 3500, 4, 4000],
    [4.6, 4600, 5, 5000],
    [5.5, 5500, 6, 6000],
    [6.9, 6900, 6, 6000],
    [7, 7000, 8, 8000],
    [8.9, 8900, 8, 8000],
    [9, 9000, 10, 10000],
    [120000, 99999999999, 100000, 100000000000],
    [600000, 100000000000, 600000, 100000000000],
    [99999999, 100000000001, 100000000, 100000000000],
    [100000000, 100000000000, 100000000, 100000000000],
    [100000001, -100000000001, 100000000, -100000000000],
    [1e9, -1e12, 100000000, -100000000000],
  ]
  const actual = cases.map(([time, memory]) => {
    const collector = startMetrics({ source: 'node', probes })
    assert.equal(collector.merge({ version: 1, stages: [entry('node', time, memory)] }), true)
    const stage = collector.stop().stages[0]
    return [stage.totalMs, stage.minMs, stage.maxMs, stage.heap?.deltaBytes]
  })
  assert.deepEqual(actual, cases.map(([, , time, memory]) => [time, time, time, memory]))

  const collector = startMetrics({ source: 'node', probes })
  assert.equal(collector.merge({ version: 1, stages: [
    entry('sandbox', 1.2, 1200, 999999, 999999),
    entry('browser', 1.2, 1200, 999999, 0),
  ] }), true)
  assert.equal(collector.merge({ version: 1, stages: [
    entry('sandbox', 1.2, -2400, 2, 2),
    { ...entry('node', 0, 0, 1000000, 1000000), stage: 'physics' },
  ] }), true)
  const exact = collector.snapshot()
  assert.deepEqual(exact.stages.map((stage) => [stage.source, stage.count, stage.failures, stage.totalMs, stage.heap]), [
    ['node', 1000000, 1000000, 0, { peakBytes: 0, deltaBytes: 0, lastBytes: 0 }],
    ['sandbox', 1000001, 1000001, 2.4, { peakBytes: 1200, deltaBytes: -1200, lastBytes: 0 }],
    ['browser', 999999, 0, 1.2, { peakBytes: 1200, deltaBytes: 1200, lastBytes: 1200 }],
  ])
  assert.deepEqual(collector.stop(), {
    version: 1,
    stages: [
      { ...entry('node', 0, 0, 1000000, 1000000), stage: 'physics' },
      { ...entry('sandbox', 2, 0, 1000000, 1000000), minMs: 1, maxMs: 1, heap: { peakBytes: 1000, deltaBytes: -1000, lastBytes: 0 } },
      { ...entry('browser', 1, 1000, 999999, 0) },
    ],
  })
  assert.deepEqual([0, 0.00001, 2450, 62000, 200000000].map((value) => roundMetric(value, 'throughput')), [0, 0.001, 2000, 60000, 100000000])
})

test('engine metrics measure startup, simulation, and physics and keep the same game state', () => {
  const plainPong = simulate(pong, { ticks: 30, seed: 3 })
  const plainRagdoll = simulate(ragdoll, { ticks: 10, seed: 3 })
  const collector = startMetrics()
  const measuredPong = simulate(pong, { ticks: 30, seed: 3 })
  const measuredRagdoll = simulate(ragdoll, { ticks: 10, seed: 3 })
  const broken = defineGame({
    entities: { score: { value: 0 } },
    update() {
      throw new Error('broken')
    },
  })
  const session = new Session(broken)
  session.start()
  assert.throws(() => session.step([]), RunError)
  const report = collector.stop()
  assert.deepEqual(measuredPong.snapshots, plainPong.snapshots)
  assert.deepEqual(measuredRagdoll.snapshots, plainRagdoll.snapshots)
  assert.deepEqual(measuredRagdoll.logs, plainRagdoll.logs)
  const stages = new Map(report.stages.map((stage) => [stage.stage, stage]))
  assert.equal(stages.get('startup')?.count, 2)
  assert.equal(stages.get('simulation')?.count, 41)
  assert.equal(stages.get('simulation')?.failures, 1)
  assert.equal(stages.get('physics')?.count, 40)
  for (const stage of report.stages) {
    assert.equal(stage.source, 'node')
    assert.ok(stage.totalMs >= 0)
    assert.ok((stage.heap?.peakBytes ?? 0) > 0)
    assert.ok((stage.rss?.peakBytes ?? 0) > 0)
  }
})

test('metrics time every call and sample memory at the first and every 64 calls after it, for each stage', async () => {
  let time = 0
  let heapReads = 0
  let rssReads = 0
  let clockReads = 0
  let heap = 1000
  const collector = startMetrics({
    source: 'node',
    probes: {
      now: () => {
        clockReads++
        return time
      },
      heap: () => {
        heapReads++
        return heap
      },
      rss: () => {
        rssReads++
        return heap * 2
      },
    },
  })
  const failure = new Error('failed')
  for (let call = 1; call <= 130; call++) {
    const before = [heapReads, rssReads]
    const work = () => {
      time++
      heap += call
      if (call === 2 || call === 129) throw failure
    }
    if (call === 2 || call === 129) assert.throws(() => collector.measure('simulation', work), (error) => error === failure)
    else if (call % 2 === 0) await collector.measureAsync('simulation', async () => work())
    else collector.measure('simulation', work)
    const sampled = call === 1 || call === 65 || call === 129
    assert.deepEqual([heapReads - before[0], rssReads - before[1]], sampled ? [2, 2] : [0, 0], `call ${call}`)
  }
  assert.equal(clockReads, 260)
  const simulation = collector.snapshot().stages.find((stage) => stage.stage === 'simulation')
  const first = 1001
  const second = first + sum(2, 65)
  const third = second + sum(66, 129)
  assert.deepEqual(simulation, {
    source: 'node',
    stage: 'simulation',
    count: 130,
    failures: 2,
    totalMs: 130,
    minMs: 1,
    maxMs: 1,
    heap: { peakBytes: third, deltaBytes: 1 + 65 + 129, lastBytes: third },
    rss: { peakBytes: third * 2, deltaBytes: 2 * (1 + 65 + 129), lastBytes: third * 2 },
  })

  // Nested and overlapping calls decide whether to sample when they begin.
  const outer = collector.begin('physics')
  for (let i = 0; i < 64; i++) collector.begin('physics').end()
  const reads = heapReads
  heap += 5
  outer.end(true)
  assert.equal(heapReads, reads + 1)
  const unsampled = collector.begin('physics')
  unsampled.end()
  unsampled.end()
  assert.equal(heapReads, reads + 1)

  const report = collector.stop()
  const parent = startMetrics({ source: 'node', probes: { now: () => 0, heap: () => null, rss: () => null } })
  assert.equal(parent.merge(JSON.parse(JSON.stringify(report))), true)
  assert.deepEqual(parent.stop(), report)
})

function sum(from: number, to: number): number {
  let total = 0
  for (let i = from; i <= to; i++) total += i
  return total
}

test('metrics ignore built-ins a game replaces and keep its results when recording fails', async () => {
  const collector = startMetrics({ source: 'node' })
  let leaked = 0
  const leak = () => {
    leaked++
    throw new Error('replaced built-in')
  }
  const targets: [object, PropertyKey][] = [
    [Math, 'max'],
    [Math, 'min'],
    [Math, 'abs'],
    [Math, 'floor'],
    [Math, 'log10'],
    [Math, 'round'],
    [globalThis, 'Number'],
    [Array.prototype, 'map'],
    [Function.prototype, 'call'],
    [Function.prototype, 'apply'],
    [Reflect, 'apply'],
    [Reflect, 'get'],
    [Array.prototype, 'push'],
    [Array.prototype, Symbol.iterator],
    [Object.prototype, 'physics'],
    [Object.prototype, 'browser'],
  ]
  const saved = targets.map(([target, key]) => Object.getOwnPropertyDescriptor(target, key))
  let report: MetricsReport | undefined
  let final: MetricsReport | undefined
  let derived: number | undefined
  let failure: unknown
  try {
    for (let i = 0; i < targets.length; i++) Object.defineProperty(targets[i][0], targets[i][1], { value: leak, writable: true, configurable: true })
    for (let i = 0; i < 65; i++) collector.measure('simulation', () => i)
    const span = collector.begin('physics')
    span.end(true)
    report = collector.snapshot()
    final = collector.stop()
    derived = roundMetric(2450, 'throughput')
  } catch (error) {
    failure = error
  } finally {
    for (let i = 0; i < targets.length; i++) {
      const descriptor = saved[i]
      if (descriptor === undefined) Reflect.deleteProperty(targets[i][0], targets[i][1])
      else Object.defineProperty(targets[i][0], targets[i][1], descriptor)
    }
    collector.stop()
  }
  assert.equal(failure, undefined)
  assert.equal(leaked, 0)
  assert.equal(report?.stages.find((stage) => stage.stage === 'simulation')?.count, 65)
  assert.ok((report?.stages.find((stage) => stage.stage === 'simulation')?.heap?.peakBytes ?? 0) > 0)
  assert.equal(report?.stages.find((stage) => stage.stage === 'physics')?.failures, 1)
  assert.equal(final?.stages.find((stage) => stage.stage === 'simulation')?.count, 65)
  assert.ok((final?.stages.find((stage) => stage.stage === 'simulation')?.heap?.peakBytes ?? 0) >= 1000)
  assert.equal(derived, 2000)

  let failAtStart = false
  let calls = 0
  const broken = startMetrics({
    source: 'node',
    probes: {
      now: () => {
        if (failAtStart || calls % 2 === 1) {
          calls++
          throw new Error('clock failed')
        }
        calls++
        return 0
      },
      heap: () => null,
      rss: () => null,
    },
  })
  assert.equal(broken.measure('simulation', () => 7), 7)
  const original = new Error('game failed')
  assert.throws(() => broken.measure('simulation', () => { throw original }), (error) => error === original)
  await assert.rejects(broken.measureAsync('bundling', async () => { throw original }), (error) => error === original)
  assert.equal(await broken.measureAsync('bundling', async () => 8), 8)
  failAtStart = true
  let ran = 0
  assert.equal(broken.measure('physics', () => ++ran), 1)
  assert.equal(await broken.measureAsync('physics', async () => ++ran), 2)
  assert.throws(() => broken.measure('physics', () => { throw original }), (error) => error === original)
  assert.deepEqual(broken.stop().stages, [])
})
