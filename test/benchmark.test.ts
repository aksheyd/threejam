import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, watch, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, test } from 'node:test'
import { benchmark } from '../src/benchmark.ts'
import { BrowserError } from '../src/errors.ts'
import { metrics, parseMetrics, startMetrics } from '../src/metrics.ts'
import { ROOT } from '../src/package.ts'
import { buildPage } from '../src/serve.ts'
import { runGame } from '../src/load.ts'
import { CHROME as chrome } from './chrome.ts'
import { CLI, spawnCli } from './children.ts'

type Result = Awaited<ReturnType<typeof benchmark>>

const made: string[] = []
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'tjb-'))
  made.push(dir)
  const temp = join(dir, 'temp')
  mkdirSync(temp)
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp }
  delete env.THREEJAM_METRICS
  delete env.COMPLETE
  const run = (args: string[], extra: Record<string, string> = {}) =>
    spawnSync(process.execPath, [CLI, 'benchmark', ...args, '--format', 'json'], { cwd: dir, encoding: 'utf8', env: { ...env, ...extra }, timeout: 60000 })
  const leftovers = () => readdirSync(temp).filter((name) => name.startsWith('threejam-benchmark-'))
  return { dir, temp, env, run, leftovers }
}

function allowed(min: number, max: number): Set<number> {
  const values = new Set([0])
  for (let exponent = Math.log10(min); exponent <= Math.log10(max); exponent++) {
    for (const multiplier of [1, 1.5, 2, 3, 4, 5, 6, 8]) {
      const value = Number(`${multiplier}e${exponent}`)
      if (value >= min && value <= max) values.add(value)
    }
  }
  return values
}

const times = allowed(0.001, 100000000)
const memory = allowed(1000, 100000000000)

function checkResult(result: Result, shots: boolean, ticks: number, parallel: number): void {
  assert.deepEqual(Object.keys(result), ['version', 'ticks', 'games'])
  assert.equal(result.version, 1)
  assert.equal(result.ticks, ticks)
  assert.deepEqual(result.games.map((game) => game.game), ['2d', '3d'])
  for (const game of result.games) {
    assert.deepEqual(Object.keys(game), ['game', 'startupMs', 'bundlingMs', 'physicsMs', 'ticksPerSecond', 'browserStartupMs', 'renderingMs', 'screenshotMs', 'heapBytes', 'rssBytes', 'parallel'])
    assert.deepEqual(Object.keys(game.parallel), ['runs', 'totalMs', 'ticksPerSecond'])
    assert.equal(game.parallel.runs, parallel)
    for (const value of [game.startupMs, game.bundlingMs, game.physicsMs, game.parallel.totalMs]) assert.ok(value > 0 && times.has(value))
    for (const value of [game.ticksPerSecond, game.parallel.ticksPerSecond]) assert.ok(value > 0 && times.has(value))
    for (const value of [game.heapBytes, game.rssBytes]) assert.ok(value !== null && value > 0 && memory.has(value))
    for (const value of [game.browserStartupMs, game.renderingMs, game.screenshotMs]) {
      if (shots) assert.ok(value !== null && value > 0 && times.has(value))
      else assert.equal(value, null)
    }
  }
}

test('benchmark measures both games in every phase and saves a private result', { skip: !chrome && 'needs Chrome' }, () => {
  const f = fixture()
  const out = join(f.dir, 'benchmark.json')
  writeFileSync(out, 'earlier result')
  chmodSync(out, 0o666)
  const shared = join(f.dir, 'metrics.json')
  const run = f.run(['--ticks', '3', '--parallel', '2', '--out', out], { THREEJAM_METRICS: shared })
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.equal(run.stderr, '')
  const result: Result = JSON.parse(run.stdout)
  checkResult(result, true, 3, 2)
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), result)
  const report = parseMetrics(JSON.parse(readFileSync(shared, 'utf8')))
  assert.ok(report !== undefined)
  const stages = report.stages
  const count = (source: string, stage: string) => stages.find((entry) => entry.source === source && entry.stage === stage)?.count
  assert.deepEqual([count('sandbox', 'simulation'), count('browser', 'simulation'), count('browser', 'screenshots')], [18, 20, 4])
  assert.ok(stages.every((stage) => stage.failures === 0))
  if (process.platform !== 'win32') assert.equal(statSync(out).mode & 0o777, 0o600)
  assert.equal(run.stdout.includes(f.dir), false)
  assert.equal(run.stdout.includes(realpathSync(f.dir)), false)
  assert.equal(run.stdout.includes('threejam-benchmark-'), false)
  assert.deepEqual(f.leftovers(), [])
  assert.deepEqual(readdirSync(f.dir).sort(), ['benchmark.json', 'metrics.json', 'temp'])
})

test('benchmark skips screenshots and adds its measurements to the metrics file when asked', () => {
  const f = fixture()
  const shared = join(f.dir, 'metrics.json')
  const run = f.run(['--ticks', '2', '--parallel', '1', '--skip-shot'], { THREEJAM_METRICS: shared, CHROME_PATH: join(f.dir, 'no-chrome') })
  assert.equal(run.status, 0, run.stdout + run.stderr)
  checkResult(JSON.parse(run.stdout), false, 2, 1)
  const report = parseMetrics(JSON.parse(readFileSync(shared, 'utf8')))
  assert.deepEqual(report?.stages.map((stage) => [`${stage.source}:${stage.stage}`, stage.count]), [
    ['node:bundling', 4],
    ['sandbox:startup', 12],
    ['sandbox:simulation', 8],
    ['sandbox:physics', 8],
  ])
  assert.deepEqual(readdirSync(f.dir).sort(), ['metrics.json', 'temp'])
  assert.deepEqual(f.leftovers(), [])
})

test('benchmark refuses invalid options and keeps an earlier result when a run fails', () => {
  const f = fixture()
  const out = join(f.dir, 'benchmark.json')
  writeFileSync(out, 'earlier result')
  const invalid: [string[], string, string][] = [
    [['--ticks', '0'], 'USAGE', '--ticks'],
    [['--ticks', '100001'], 'USAGE', '--ticks'],
    [['--ticks', '1e2'], 'USAGE', '--ticks'],
    [['--parallel', '0'], 'USAGE', '--parallel'],
    [['--parallel', '17'], 'USAGE', '--parallel'],
    [['--timeout', '0'], 'USAGE', '--timeout'],
    [['--out', join(f.dir, 'result.txt')], 'USAGE', '--out'],
    [['--out', join(f.dir, 'missing', 'result.json')], 'IO_ERROR', "folder doesn't exist"],
    [['--ticks', '100000', '--parallel', '1', '--skip-shot', '--timeout', '0.000001', '--out', out], 'TIMEOUT', 'time limit'],
    [['--ticks', '1', '--parallel', '1', '--out', out], 'BROWSER_ERROR', 'no Chrome'],
  ]
  for (const [args, code, message] of invalid) {
    const run = f.run(args, { CHROME_PATH: join(f.dir, 'no-chrome') })
    assert.equal(run.status, 1, `${args.join(' ')}: ${run.stdout}${run.stderr}`)
    const error: { code: string; message: string } = JSON.parse(run.stdout)
    assert.equal(error.code, code, error.message)
    assert.ok(error.message.includes(message), error.message)
    assert.equal(readFileSync(out, 'utf8'), 'earlier result')
    assert.deepEqual(f.leftovers(), [])
  }
  const alias = join(f.dir, 'alias')
  symlinkSync(f.dir, alias, 'junction')
  const samePaths = [out, join(alias, 'benchmark.json')]
  if (process.platform === 'darwin' || process.platform === 'win32') samePaths.push(join(alias, 'BENCHMARK.JSON'))
  for (const shared of samePaths) {
    const same = f.run(['--ticks', '1', '--parallel', '1', '--skip-shot', '--out', out], { THREEJAM_METRICS: shared })
    assert.equal(same.status, 1, same.stdout + same.stderr)
    assert.match(same.stdout, /--out and THREEJAM_METRICS must name different files/)
  }
})

test('a failed benchmark restores the collector that was already running', async () => {
  const f = fixture()
  const previous = process.env.CHROME_PATH
  process.env.CHROME_PATH = join(f.dir, 'no-chrome')
  const outer = startMetrics({ source: 'node' })
  try {
    await assert.rejects(benchmark({ ticks: 1, parallel: 1 }), BrowserError)
    assert.equal(metrics.collector, outer)
    assert.ok(outer.snapshot().stages.some((stage) => stage.source === 'sandbox' && stage.stage === 'simulation'))
  } finally {
    if (previous === undefined) delete process.env.CHROME_PATH
    else process.env.CHROME_PATH = previous
    outer.stop()
    metrics.collector?.stop()
  }
})

test('benchmark removes its temporary folder before saving and preserves the original error', () => {
  const f = fixture()
  const out = join(f.dir, 'benchmark.json')
  const log = join(f.dir, 'cleanup.json')
  const preload = join(f.dir, 'preload.mjs')
  writeFileSync(preload, `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const remove = fs.rmSync
const rename = fs.renameSync
fs.rmSync = function (path, options) {
  if (String(path).includes('threejam-benchmark-')) {
    if (process.env.FAIL_CLEANUP === '1') throw Object.assign(new Error('cleanup failed'), { code: 'EBUSY' })
  }
  return remove.call(this, path, options)
}
fs.renameSync = function (from, to) {
  if (String(to) === ${JSON.stringify(out)}) fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ cleaned: fs.readdirSync(${JSON.stringify(f.temp)}).length === 0 }))
  return rename.call(this, from, to)
}
syncBuiltinESMExports()
`)
  const env = { ...f.env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` }
  const run = (args: string[], extra: Record<string, string> = {}) =>
    spawnSync(process.execPath, [CLI, 'benchmark', '--ticks', '1', '--parallel', '1', '--out', out, '--format', 'json', ...args], { cwd: f.dir, encoding: 'utf8', env: { ...env, ...extra }, timeout: 60000 })

  const saved = run(['--skip-shot'])
  assert.equal(saved.status, 0, saved.stdout + saved.stderr)
  assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')), { cleaned: true })

  writeFileSync(out, 'earlier result')
  const cleanup = run(['--skip-shot'], { FAIL_CLEANUP: '1' })
  assert.equal(cleanup.status, 1, cleanup.stdout + cleanup.stderr)
  assert.match(cleanup.stdout, /IO_ERROR/)
  assert.equal(readFileSync(out, 'utf8'), 'earlier result')

  const failed = run([], { FAIL_CLEANUP: '1', CHROME_PATH: join(f.dir, 'no-chrome') })
  assert.equal(failed.status, 1, failed.stdout + failed.stderr)
  assert.match(failed.stdout, /BROWSER_ERROR/)
  assert.equal(readFileSync(out, 'utf8'), 'earlier result')
})

test('signals stop a benchmark and remove its temporary folder', { skip: process.platform === 'win32' && 'Windows ends a process without the same signals' }, async (t) => {
  for (const [signal, shared] of [['SIGTERM', false], ['SIGINT', true]] as const) {
    const f = fixture()
    const out = join(f.dir, 'benchmark.json')
    const env = { ...f.env, ...(shared ? { THREEJAM_METRICS: join(f.dir, 'metrics.json') } : {}) }
    const child = spawnCli(['benchmark', '--ticks', '100000', '--parallel', '1', '--skip-shot', '--out', out], t.signal, f.dir, env)
    const exited = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => child.once('close', (code, ended) => resolve([code, ended])))
    try {
      await new Promise<void>((resolve, reject) => {
        const watcher = watch(f.temp, () => {
          if (f.leftovers().length > 0) {
            watcher.close()
            resolve()
          }
        })
        child.once('close', () => {
          watcher.close()
          reject(new Error('benchmark ended before the signal'))
        })
        if (f.leftovers().length > 0) {
          watcher.close()
          resolve()
        }
      })
      child.kill(signal)
      assert.deepEqual(await exited, [null, signal])
      assert.deepEqual(f.leftovers(), [])
      assert.equal(readdirSync(f.dir).includes('benchmark.json'), false)
      if (shared) assert.ok(parseMetrics(JSON.parse(readFileSync(join(f.dir, 'metrics.json'), 'utf8'))))
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
  }
})

test('games cannot import the benchmark module in simulations or pages', async () => {
  const f = fixture()
  // macOS keeps its temporary folders behind a symbolic link; make the same case on every system.
  const actual = join(f.dir, 'deep', 'actual')
  mkdirSync(actual, { recursive: true })
  const linked = join(f.dir, 'linked')
  symlinkSync(actual, linked, 'junction')
  const internal = relative(realpathSync(linked), realpathSync(join(ROOT, 'src', 'benchmark.ts'))).replaceAll('\\', '/')
  writeFileSync(join(linked, 'game.ts'), `import { benchmark } from '${internal}'\nimport { defineGame } from 'threejam'\nexport default defineGame({ entities: {}, update() { void benchmark } })\n`)
  await assert.rejects(runGame(linked, { ticks: 1 }), /only ThreeJam's engine imports its internal performance metrics/)
  await assert.rejects(buildPage({ dir: linked, config: { mode: 'shot' } }), /only ThreeJam's engine imports its internal performance metrics/)
})
