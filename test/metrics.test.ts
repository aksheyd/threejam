import assert from 'node:assert/strict'
import { ChildProcess, spawnSync } from 'node:child_process'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { afterEach, test } from 'node:test'
import pong from '../games/pong/game.ts'
import ragdoll from '../games/ragdoll/game.ts'
import { RunError } from '../src/errors.ts'
import { exportGame } from '../src/export.ts'
import { runGame, runSeeds } from '../src/load.ts'
import { replaceFile, saveFile } from '../src/output.ts'
import { ROOT } from '../src/package.ts'
import { buildPage, bundlePage, type PageOptions } from '../src/serve.ts'
import { shoot } from '../src/shot.ts'
import { CLI, mcp, spawnCli } from './children.ts'
import { CHROME as chrome } from './chrome.ts'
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

test('sandboxed runs, seeds, and page bundles report metrics without changing results or exposing the clock', async () => {
  const tmp = join(ROOT, 'test', '.tmp')
  mkdirSync(tmp, { recursive: true })
  const dir = mkdtempSync(join(tmp, 'metrics-'))
  try {
    const pongDir = join(ROOT, 'games', 'pong')
    const plain = await runGame(pongDir, { ticks: 12, seed: 2 })
    const collector = startMetrics()
    const measured = await runGame(pongDir, { ticks: 12, seed: 2 })
    assert.deepEqual(measured, plain)
    await runSeeds(pongDir, { ticks: 3 }, [1, 2], (run) => run)
    await bundlePage(pongDir)
    await exportGame({ dir: pongDir, out: join(dir, 'pong.html'), seed: 1 })

    writeFileSync(join(dir, 'game.ts'), [
      "import { defineGame } from 'threejam'",
      'export default defineGame({',
      '  entities: { score: { value: 0 } },',
      '  update(world) {',
      "    if (Reflect.has(globalThis, 'threejamMetrics')) world.score.value = 99",
      "    throw new Error('stopped')",
      '  },',
      '})',
    ].join('\n'))
    await assert.rejects(runGame(dir, { ticks: 1 }), /stopped/)

    const report = collector.stop()
    const find = (source: string, stage: string) => report.stages.find((entry) => entry.source === source && entry.stage === stage)
    assert.equal(find('node', 'bundling')?.count, 5)
    assert.equal(find('sandbox', 'simulation')?.count, 12 + 3 + 3 + 1)
    assert.equal(find('sandbox', 'simulation')?.failures, 1)
    assert.equal(find('sandbox', 'physics')?.count, 18)
    assert.ok((find('sandbox', 'startup')?.count ?? 0) >= 4)
    assert.ok((find('sandbox', 'simulation')?.heap?.peakBytes ?? 0) > 0)
    assert.ok((find('sandbox', 'simulation')?.rss?.peakBytes ?? 0) > 0)

    const internal = relative(realpathSync(dir), realpathSync(join(ROOT, 'src', 'metrics.ts'))).replaceAll('\\', '/')
    writeFileSync(join(dir, 'game.ts'), `import { startMetrics } from '${internal}'\nimport { defineGame } from 'threejam'\nexport default defineGame({ entities: {}, update() { startMetrics() } })\n`)
    await assert.rejects(runGame(dir, { ticks: 1 }), /only ThreeJam's engine imports its internal performance metrics/)
    await assert.rejects(bundlePage(dir), /only ThreeJam's engine imports its internal performance metrics/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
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

test('exported games leave out metrics while shot and run pages keep them', async () => {
  const tmp = join(ROOT, 'test', '.tmp')
  mkdirSync(tmp, { recursive: true })
  const dir = mkdtempSync(join(tmp, 'metrics-export-'))
  try {
    const pongDir = join(ROOT, 'games', 'pong')
    const out = join(dir, 'pong.html')
    const check = () => {
      const html = readFileSync(out, 'utf8')
      for (const marker of ['peakBytes', 'deltaBytes', 'lastBytes', 'getHeapStatistics', 'THREEJAM_PAGE_METRICS', 'THREEJAM_INCLUDE_METRICS', 'performance metrics']) {
        assert.equal(html.includes(marker), false, marker)
      }
    }
    await exportGame({ dir: pongDir, out, seed: 1 })
    check()
    const collector = startMetrics()
    await exportGame({ dir: pongDir, out, seed: 1 })
    check()
    assert.deepEqual(collector.stop().stages.map((stage) => `${stage.source}:${stage.stage}`), ['node:bundling'])

    for (const config of [{ mode: 'shot' }, { mode: 'run', seed: 0, token: 'token' }] satisfies PageOptions['config'][]) {
      const page = await buildPage({ dir: pongDir, config })
      try {
        const bundle = new TextDecoder().decode(page.bundle)
        assert.ok(bundle.includes('getHeapStatistics'))
        assert.ok(bundle.includes('peakBytes'))
        assert.ok(bundle.includes('THREEJAM_PAGE_METRICS'))
      } finally {
        await page.dispose()
      }
    }

    // A game's own file with the same name is still bundled.
    writeFileSync(join(dir, 'metrics.ts'), "export const own = 'game-owned-metrics-module'\n")
    writeFileSync(join(dir, 'game.ts'), "import { defineGame } from 'threejam'\nimport { own } from './metrics.ts'\nexport default defineGame({ entities: { state: { value: own } }, update() {} })\n")
    await exportGame({ dir, out, seed: 1 })
    assert.ok(readFileSync(out, 'utf8').includes('game-owned-metrics-module'))

    const internal = relative(realpathSync(dir), realpathSync(join(ROOT, 'src', 'metrics.ts'))).replaceAll('\\', '/')
    writeFileSync(join(dir, 'game.ts'), `import { metrics } from '${internal}'\nimport { defineGame } from 'threejam'\nexport default defineGame({ entities: {}, update() { void metrics } })\n`)
    await assert.rejects(exportGame({ dir, out, seed: 1 }), /only ThreeJam's engine imports its internal performance metrics/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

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

test('sandbox metrics retrieval is bounded and keeps only sandbox metrics', async () => {
  const tmp = join(ROOT, 'test', '.tmp')
  mkdirSync(tmp, { recursive: true })
  const dir = mkdtempSync(join(tmp, 'metrics-sandbox-'))
  const write = (body: string) => writeFileSync(join(dir, 'game.ts'), [
    "import { defineGame } from 'threejam'",
    'export default defineGame({',
    '  entities: { score: { value: 0 } },',
    '  update(world) {',
    '    world.score.value++',
    body,
    '  },',
    '})',
  ].join('\n'))
  try {
    write('')
    let collector = startMetrics()
    const plain = await runGame(dir, { ticks: 2, timeout: 2 })
    assert.equal(collector.stop().stages.find((stage) => stage.source === 'sandbox' && stage.stage === 'startup')?.count, 3)

    // Loading the bundle was the first startup call, so the realm's calls continue that count.
    const reads: number[] = []
    let call = 0
    collector = startMetrics({
      source: 'sandbox',
      probes: { now: () => 0, heap: () => { reads.push(call); return 10 }, rss: () => 20 },
      startupRecorded: true,
    })
    for (call = 2; call <= 129; call++) collector.begin('startup').end()
    collector.stop()
    assert.deepEqual(reads, [65, 65, 129, 129])

    write([
      "    Object.defineProperty(Object.prototype, 'toJSON', { configurable: true, value: function (this: object) {",
      "      if (Object.prototype.hasOwnProperty.call(this, 'version') && Object.prototype.hasOwnProperty.call(this, 'stages')) while (true) {}",
      '      return this',
      '    } })',
    ].join('\n'))
    collector = startMetrics()
    assert.deepEqual(await runGame(dir, { ticks: 2, timeout: 2 }), plain)
    assert.equal(collector.stop().stages.find((stage) => stage.source === 'sandbox' && stage.stage === 'simulation')?.count, 2)

    write("    Object.defineProperty(globalThis, 'globalThis', { configurable: true, get() { while (true) {} } })")
    const one = await runGame(dir, { ticks: 1, timeout: 2 })
    collector = startMetrics()
    const started = performance.now()
    assert.deepEqual(await runGame(dir, { ticks: 1, timeout: 2 }), one)
    assert.ok(performance.now() - started < 10000)
    assert.deepEqual(collector.stop().stages.filter((stage) => stage.source === 'sandbox'), [])

    write('')
    collector = startMetrics()
    const inject = (message: unknown) => {
      if (typeof message !== 'object' || message === null || !('process' in message) || !(message.process instanceof ChildProcess)) return
      const child = message.process
      child.once('spawn', () => {
        if (!child.spawnargs.includes(process.execPath)) return
        const stdout = child.stdout
        if (stdout === null) return
        const emit = stdout.emit
        let injected = false
        stdout.emit = function (this: typeof stdout, event: string | symbol, ...args: unknown[]): boolean {
          if (event === 'data' && Buffer.isBuffer(args[0])) {
            const chunk = args[0]
            const newline = chunk.indexOf(10)
            if (!injected && newline !== -1) {
              injected = true
              // Split the reply across events, and add the extra data only after the separator.
              const middle = Math.floor(newline / 2)
              Reflect.apply(emit, this, [event, chunk.subarray(0, middle)])
              Reflect.apply(emit, this, [event, chunk.subarray(middle, newline + 1)])
              Reflect.apply(emit, this, [event, Buffer.alloc(128 * 1024, 32)])
              return Reflect.apply(emit, this, [event, chunk.subarray(newline + 1)])
            }
          }
          return Reflect.apply(emit, this, [event, ...args])
        }
      })
    }
    subscribe('child_process', inject)
    try {
      assert.deepEqual(await runGame(dir, { ticks: 2, timeout: 2 }), plain)
    } finally {
      unsubscribe('child_process', inject)
    }
    assert.deepEqual(collector.stop().stages.filter((stage) => stage.source === 'sandbox'), [])

    const entry = { source: 'sandbox', stage: 'simulation', count: 1, failures: 0, totalMs: 1, minMs: 1, maxMs: 1, heap: null, rss: null }
    collector = startMetrics()
    assert.equal(collector.merge({ version: 1, stages: [entry, { ...entry, source: 'node' }] }, 'sandbox'), false)
    assert.deepEqual(collector.snapshot().stages, [])
    assert.equal(collector.merge({ version: 1, stages: [entry] }, 'sandbox'), true)
    assert.equal(collector.stop().stages[0]?.source, 'sandbox')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the CLI writes metrics to a separate file only when asked and leaves its output unchanged', () => {
  const tmp = join(ROOT, 'test', '.tmp')
  mkdirSync(tmp, { recursive: true })
  const dir = mkdtempSync(join(tmp, 'metrics-cli-'))
  try {
    const file = join(dir, 'metrics.json')
    const env = { ...process.env }
    delete env.THREEJAM_METRICS
    const run = (extra: Record<string, string>, game = 'games/pong') =>
      spawnSync(process.execPath, [CLI, 'sim', game, '--ticks', '5', '--format', 'json'], { cwd: ROOT, encoding: 'utf8', env: { ...env, ...extra } })
    const plain = run({})
    assert.equal(plain.status, 0, plain.stderr)
    assert.equal(existsSync(file), false)
    const measured = run({ THREEJAM_METRICS: file })
    assert.equal(measured.status, 0, measured.stderr)
    assert.equal(measured.stdout, plain.stdout)
    assert.equal(measured.stderr, plain.stderr)
    const report = parseMetrics(JSON.parse(readFileSync(file, 'utf8')))
    assert.deepEqual(report?.stages.map((stage) => `${stage.source}:${stage.stage}`), ['node:bundling', 'sandbox:startup', 'sandbox:simulation', 'sandbox:physics'])
    const allowed = (min: number, max: number) => {
      const values = new Set([0])
      for (let power = min; power <= max; power *= 10) {
        for (const multiplier of [1, 1.5, 2, 3, 4, 5, 6, 8]) {
          const value = Number((multiplier * power).toPrecision(12))
          if (value <= max) values.add(value)
        }
      }
      return values
    }
    const times = allowed(0.001, 100000000)
    const memory = allowed(1000, 100000000000)
    const unexpected: string[] = []
    for (const stage of report?.stages ?? []) {
      for (const key of ['totalMs', 'minMs', 'maxMs'] as const) if (!times.has(stage[key])) unexpected.push(`${stage.source}:${stage.stage}.${key}=${stage[key]}`)
      for (const reading of [stage.heap, stage.rss]) {
        if (reading === null) continue
        for (const key of ['peakBytes', 'deltaBytes', 'lastBytes'] as const) if (!memory.has(Math.abs(reading[key]))) unexpected.push(`${stage.source}:${stage.stage}.${key}=${reading[key]}`)
      }
    }
    assert.deepEqual(unexpected, [])

    rmSync(file)
    const failed = run({ THREEJAM_METRICS: file }, join(dir, 'missing'))
    assert.equal(failed.status, 1)
    assert.deepEqual(parseMetrics(JSON.parse(readFileSync(file, 'utf8'))), { version: 1, stages: [] })

    const unwritable = run({ THREEJAM_METRICS: join(dir, 'missing', 'metrics.json') })
    assert.equal(unwritable.status, 1)
    assert.equal(unwritable.stdout, plain.stdout)
    assert.match(unwritable.stderr, /IO_ERROR: couldn't write performance metrics/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the CLI creates private metrics files and keeps other output permissions', { skip: process.platform === 'win32' && 'Windows does not use POSIX file modes' }, () => {
  const tmp = join(ROOT, 'test', '.tmp')
  mkdirSync(tmp, { recursive: true })
  const dir = mkdtempSync(join(tmp, 'metrics-permissions-'))
  const mask = process.umask(0)
  try {
    const file = join(dir, 'metrics.json')
    const previous = join(dir, 'previous.json')
    const env: NodeJS.ProcessEnv = { ...process.env, THREEJAM_METRICS: file }
    delete env.COMPLETE
    const run = () => {
      const result = spawnSync(process.execPath, [CLI, 'sim', 'games/pong', '--ticks', '1', '--only', 'ball', '--fields', 'x'], { cwd: ROOT, encoding: 'utf8', env })
      assert.equal(result.status, 0, result.stderr)
    }
    const mode = (path: string) => statSync(path).mode & 0o777

    run()
    assert.equal(mode(file), 0o600)

    writeFileSync(file, 'earlier report')
    chmodSync(file, 0o666)
    linkSync(file, previous)
    run()

    const output = join(dir, 'output.txt')
    const replaced = join(dir, 'replaced.txt')
    saveFile(output, 'output')
    replaceFile(replaced, 'replaced')
    assert.deepEqual({
      metrics: mode(file),
      previous: mode(previous),
      previousContent: readFileSync(previous, 'utf8'),
      output: mode(output),
      replaced: mode(replaced),
    }, {
      metrics: 0o600,
      previous: 0o666,
      previousContent: 'earlier report',
      output: 0o666,
      replaced: 0o666,
    })
    assert.ok(parseMetrics(JSON.parse(readFileSync(file, 'utf8')))?.stages.length)
  } finally {
    process.umask(mask)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('help and shell completion leave an existing metrics report unchanged', () => {
  const tmp = join(ROOT, 'test', '.tmp')
  mkdirSync(tmp, { recursive: true })
  const dir = mkdtempSync(join(tmp, 'metrics-help-'))
  try {
    const file = join(dir, 'metrics.json')
    writeFileSync(file, 'earlier report')
    const env: NodeJS.ProcessEnv = { ...process.env, THREEJAM_METRICS: file }
    delete env.COMPLETE
    const calls: [string[], Record<string, string>][] = [
      [[], {}],
      [['--help'], {}],
      [['sim', '--help'], {}],
      [['sim', '-h'], {}],
      [['completions', 'bash'], {}],
      [['--json', 'completions', 'bash'], {}],
      [['--format', 'json', 'threejam', 'completions', 'bash'], {}],
      [['--json'], {}],
      [['--version'], {}],
      [['--llms'], {}],
      [['--llms-full'], {}],
      [['sim', '--schema'], {}],
      [['--', 'sim', ''], { COMPLETE: 'bash' }],
    ]
    for (const [args, extra] of calls) {
      const result = spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8', env: { ...env, ...extra } })
      assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`)
      assert.equal(readFileSync(file, 'utf8'), 'earlier report', args.join(' '))
    }
    for (const [game, status] of [['games/pong', 0], ['games/missing', 1]] as const) {
      writeFileSync(file, 'earlier report')
      const result = spawnSync(process.execPath, [CLI, '--format', 'json', 'sim', game, '--ticks', '1'], { cwd: ROOT, encoding: 'utf8', env })
      assert.equal(result.status, status, result.stderr)
      assert.ok(parseMetrics(JSON.parse(readFileSync(file, 'utf8'))), game)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('signals write the metrics report and end the process as they did before', { skip: process.platform === 'win32' && 'Windows ends a process without the same signals' }, async (t) => {
  const tmp = join(ROOT, 'test', '.tmp')
  mkdirSync(tmp, { recursive: true })
  const dir = mkdtempSync(join(tmp, 'metrics-signal-'))
  try {
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
      const file = join(dir, `${signal}.json`)
      writeFileSync(file, 'earlier report')
      const server = mcp(t.signal, ROOT, { ...process.env, THREEJAM_METRICS: file })
      try {
        await server.ready
        await server.request('tools/call', { name: 'sim', arguments: { dir: join(ROOT, 'games', 'pong'), ticks: 2 } })
        server.kill(signal)
        assert.deepEqual(await server.exited, [null, signal])
        const report = parseMetrics(JSON.parse(readFileSync(file, 'utf8')))
        assert.equal(report?.stages.find((stage) => stage.source === 'sandbox' && stage.stage === 'simulation')?.count, 2, signal)
      } finally {
        server.close()
      }
    }

    // run still stops gently and exits normally.
    const file = join(dir, 'run.json')
    const run = spawnCli(['run', 'games/pong', '--serve-only'], t.signal, ROOT, { ...process.env, THREEJAM_METRICS: file })
    const exited = new Promise<[number | null, NodeJS.Signals | null]>((done) => run.once('exit', (code, signal) => done([code, signal])))
    try {
      await new Promise<void>((done, fail) => {
        let text = ''
        const read = (chunk: Buffer) => {
          text += chunk.toString()
          if (text.includes('127.0.0.1')) done()
        }
        run.stdout.on('data', read)
        run.stderr.on('data', read)
        run.once('exit', () => fail(new Error(`run ended before serving: ${text}`)))
      })
      run.kill('SIGTERM')
      assert.deepEqual(await exited, [0, null])
      assert.ok(parseMetrics(JSON.parse(readFileSync(file, 'utf8'))))
    } finally {
      if (run.exitCode === null && run.signalCode === null) run.kill('SIGKILL')
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('screenshot metrics measure browser startup, simulation, physics, rendering, and capture with identical images', { skip: !chrome && 'needs Chrome' }, async () => {
  const tmp = join(ROOT, 'test', '.tmp')
  mkdirSync(tmp, { recursive: true })
  const dir = mkdtempSync(join(tmp, 'metrics-shot-'))
  try {
    const game = join(dir, 'game')
    mkdirSync(game)
    writeFileSync(join(game, 'game.ts'), [
      "import { defineGame } from 'threejam'",
      'export default defineGame({',
      "  entities: { box: { x: 0, y: 1, z: 0, w: 0.5, h: 0.5, d: 0.5, shape: 'box', rigidbody: 'dynamic', collider: 'box' } },",
      '  update() {},',
      '})',
    ].join('\n'))
    writeFileSync(join(game, 'view.ts'), [
      'export function draw() {',
      "  if (Reflect.has(window, 'THREEJAM_PAGE_METRICS')) throw new Error('the view can read performance metrics')",
      '}',
    ].join('\n'))
    const plain = await shoot({ dir: game, at: [0, 3], out: join(dir, 'plain.png') })
    const collector = startMetrics()
    const measured = await shoot({ dir: game, at: [0, 3], out: join(dir, 'measured.png') })
    const report = collector.stop()
    for (let i = 0; i < plain.length; i++) assert.ok(readFileSync(plain[i]).equals(readFileSync(measured[i])))
    const browser = report.stages.filter((stage) => stage.source === 'browser')
    assert.deepEqual(browser.map((stage) => stage.stage), ['startup', 'simulation', 'physics', 'rendering', 'screenshots'])
    assert.equal(browser.find((stage) => stage.stage === 'simulation')?.count, 3)
    assert.equal(browser.find((stage) => stage.stage === 'rendering')?.count, 3)
    assert.equal(browser.find((stage) => stage.stage === 'screenshots')?.count, 2)
    for (const stage of browser) {
      assert.equal(stage.failures, 0)
      assert.ok((stage.heap?.peakBytes ?? 0) > 0, stage.stage)
    }
    assert.equal(report.stages.find((stage) => stage.source === 'node' && stage.stage === 'startup')?.count, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('metrics count memory samples separately for each source', () => {
  let reads = 0
  const probes = {
    now: () => 0,
    heap: () => {
      reads++
      return 100
    },
    rss: () => null,
  }
  const collector = startMetrics({ source: 'node', probes })
  for (let call = 1; call <= 65; call++) {
    const sampled = call === 1 || call === 65
    assert.equal(collector.samplesNext('screenshots', 'browser'), sampled)
    const before = reads
    const span = collector.begin('screenshots', probes, 'browser')
    assert.equal(span.sampled, sampled)
    span.end()
    assert.equal(reads - before, sampled ? 2 : 0)
  }
  const node = collector.begin('screenshots', probes, 'node')
  assert.equal(node.sampled, true)
  node.end()
  assert.deepEqual(collector.snapshot().stages.map((stage) => [stage.source, stage.count, stage.heap?.lastBytes, stage.rss]), [
    ['node', 1, 100, null],
    ['browser', 65, 100, null],
  ])
  const report = collector.stop()
  assert.deepEqual(report.stages.map((stage) => [stage.source, stage.count, stage.heap?.lastBytes, stage.rss]), [
    ['node', 1, 1000, null],
    ['browser', 65, 1000, null],
  ])
})

test('browser reports contain only stages the page records', () => {
  const entry = { source: 'browser', stage: 'rendering', count: 1, failures: 0, totalMs: 1, minMs: 1, maxMs: 1, heap: null, rss: null }
  const collector = startMetrics()
  assert.equal(collector.merge({ version: 1, stages: [entry, { ...entry, stage: 'screenshots' }] }, 'browser'), false)
  assert.equal(collector.merge({ version: 1, stages: [{ ...entry, source: 'node' }] }, 'browser'), false)
  assert.equal(collector.merge({ version: 1, stages: [{ ...entry, source: 'sandbox' }] }, 'browser'), false)
  assert.deepEqual(collector.snapshot().stages, [])
  assert.equal(collector.merge({ version: 1, stages: [entry] }, 'browser'), true)
  assert.deepEqual(collector.stop().stages.map((stage) => `${stage.source}:${stage.stage}`), ['browser:rendering'])
})

test('a browser game that replaces built-ins still records its metrics', { skip: !chrome && 'needs Chrome' }, async () => {
  const tmp = join(ROOT, 'test', '.tmp')
  mkdirSync(tmp, { recursive: true })
  const dir = mkdtempSync(join(tmp, 'metrics-browser-builtins-'))
  try {
    const game = join(dir, 'game')
    mkdirSync(game)
    writeFileSync(join(game, 'game.ts'), [
      "import { defineGame } from 'threejam'",
      'export default defineGame({',
      '  entities: { score: { value: 0 } },',
      '  start() {',
      '    Math.max = () => { throw new Error("replaced Math.max") }',
      '    Function.prototype.call = () => { throw new Error("replaced Function.prototype.call") }',
      '  },',
      '  update(world) { world.score.value++ },',
      '})',
    ].join('\n'))
    const collector = startMetrics()
    await shoot({ dir: game, at: [3], out: join(dir, 'shot.png') })
    const report = collector.stop()
    const browser = report.stages.filter((stage) => stage.source === 'browser')
    assert.equal(browser.find((stage) => stage.stage === 'simulation')?.count, 3)
    assert.equal(browser.find((stage) => stage.stage === 'simulation')?.failures, 0)
    assert.ok((browser.find((stage) => stage.stage === 'rendering')?.heap?.peakBytes ?? 0) > 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('metrics refuse a merged report whose sums overflow and keep what they had', () => {
  const collector = startMetrics()
  const stage = { source: 'sandbox', stage: 'simulation', count: 1, failures: 0, totalMs: 1e308, minMs: 1, maxMs: 1, heap: null, rss: null } as const
  assert.equal(collector.merge({ version: 1, stages: [stage] }, 'sandbox'), true)
  const before = collector.snapshot()
  const physics = { ...stage, stage: 'physics', totalMs: 1 } as const
  assert.equal(collector.merge({ version: 1, stages: [physics, stage] }, 'sandbox'), false)
  assert.deepEqual(collector.snapshot(), before)
  assert.equal(collector.merge({ version: 1, stages: [{ ...stage, count: Number.MAX_SAFE_INTEGER, totalMs: 0 }] }, 'sandbox'), false)
  assert.deepEqual(collector.snapshot(), before)
  const memory = { ...stage, stage: 'startup', totalMs: 1, heap: { peakBytes: 1, deltaBytes: 1e308, lastBytes: 1 } } as const
  assert.equal(collector.merge({ version: 1, stages: [memory] }, 'sandbox'), true)
  assert.equal(collector.merge({ version: 1, stages: [memory] }, 'sandbox'), false)
  assert.ok(parseMetrics(collector.snapshot()))
})
