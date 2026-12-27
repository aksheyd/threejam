import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { compare, measureWorkload, type Result } from '../scripts/performance.ts'
import { record, type Workload } from '../scripts/performance-worker.ts'
import { ROOT } from '../src/package.ts'

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'tjp-')))
after(() => rmSync(temp, { recursive: true, force: true }))

const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const C = 'c'.repeat(64)

const simulation: Workload = { name: 'tiny', mode: 'simulation', game: 'scripts/performance/tiny', driver: null, ticks: 3, repeats: 1, seed: 0 }
const sandbox: Workload = { ...simulation, name: 'sandbox-tiny', mode: 'sandbox' }
const metrics: Workload = { ...simulation, name: 'metrics-tiny', mode: 'metrics' }

let count = 0

function fixture(stub = false) {
  const dir = join(temp, `fixture-${count++}`)
  mkdirSync(join(dir, 'scripts', 'performance', 'tiny'), { recursive: true })
  mkdirSync(join(dir, 'tmp'))
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n')
  symlinkSync(join(ROOT, 'src'), join(dir, 'src'), process.platform === 'win32' ? 'junction' : 'dir')
  cpSync(join(ROOT, 'scripts', 'performance.ts'), join(dir, 'scripts', 'performance.ts'))
  cpSync(join(ROOT, 'scripts', 'performance-worker.ts'), join(dir, 'scripts', 'performance-worker.ts'))
  writeFileSync(join(dir, 'scripts', 'performance', 'tiny', 'game.ts'), `import { defineGame } from 'threejam'
export default defineGame({ entities: { box: { x: 0, w: 1, h: 1 } }, update(world) { world.box.x += 0.1 } })
`)
  const workloads = [simulation, stub ? sandbox : { ...sandbox, repeats: 2 }, ...(stub ? [metrics] : [])].map((workload) => ({ ...workload, expectedHash: stub ? A : null, referenceMs: null }))
  writeFileSync(join(dir, 'scripts', 'performance-baseline.json'), JSON.stringify({ workloads }))

  const base = join(dir, 'base')
  mkdirSync(join(base, 'src'), { recursive: true })
  writeFileSync(join(base, 'src', 'node.ts'), '')

  if (stub) {
    // Keep the shared module that the controller imports, and replace only the worker's entry behavior.
    const worker = join(dir, 'scripts', 'performance-worker.ts')
    const source = readFileSync(worker, 'utf8')
    const marker = 'if (isMain(import.meta.url)) {'
    assert.ok(source.includes(marker))
    writeFileSync(worker, source.slice(0, source.indexOf(marker)) + `
import { readFileSync as read } from 'node:fs'
if (isMain(import.meta.url)) {
  const request = JSON.parse(process.argv[2] ?? '')
  const config = JSON.parse(read(new URL('./stub.json', import.meta.url), 'utf8'))
  const isBase = request.checkout === config.base
  const hash = isBase ? config.baseHash : config.candidateHash === 'random' ? String(process.pid).padStart(64, '0') : config.candidateHash
  if (config.crash && !isBase) process.exit(2)
  if (config.baseCrash && isBase) process.exit(3)
  process.send?.({ kind: 'time', ms: isBase ? 100 : config.candidateMs ?? 100, hash }, () => process.exit(0))
}
`)
  }

  const configure = (baseHash: string, candidateHash: string, crash = false, extra: { baseCrash?: boolean; candidateMs?: number } = {}): void => {
    writeFileSync(join(dir, 'scripts', 'stub.json'), JSON.stringify({ base, baseHash, candidateHash, crash, ...extra }))
  }

  const run = (args: string[]) => {
    const out = join(dir, 'result.json')
    rmSync(out, { force: true })
    const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: join(dir, 'tmp'), TEMP: join(dir, 'tmp'), TMP: join(dir, 'tmp') }
    delete env.GITHUB_STEP_SUMMARY
    const result = spawnSync(process.execPath, [join(dir, 'scripts', 'performance.ts'), '--out', out, ...args], { cwd: dir, encoding: 'utf8', env, timeout: 60_000 })
    const output = result.stdout + result.stderr
    assert.deepEqual(readdirSync(join(dir, 'tmp')), [], output)
    let results: Record<string, unknown>[] = []
    try {
      const report = record(JSON.parse(readFileSync(out, 'utf8')), 'report')
      if (Array.isArray(report.results)) results = report.results.map((value: unknown) => record(value, 'result'))
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
    return { status: result.status, output, results }
  }
  return { dir, base, run, configure }
}

test('performance comparisons require both a relative and an absolute slowdown in most pairs', () => {
  const same = (value: number): number[] => [value, value, value, value, value]
  assert.equal(compare('simulation', same(100), same(115)).regressed, false)
  assert.equal(compare('simulation', same(100), [116, 116, 116, 116, 90]).regressed, true)
  assert.equal(compare('simulation', same(100), [116, 116, 116, 90, 90]).regressed, false)
  assert.equal(compare('simulation', same(10), same(14)).regressed, false)
  assert.equal(compare('simulation', same(10), same(15)).regressed, true)
  assert.equal(compare('sandbox', same(100), same(129)).regressed, false)
  assert.equal(compare('sandbox', same(100), same(130)).regressed, true)
  assert.equal(compare('sandbox', same(1000), same(1150)).regressed, false)
})

test('performance checks pass, confirm a repeated regression, and dismiss an unconfirmed one', async () => {
  for (const [candidateTimes, status, rounds] of [
    [[100, 100], 'passed', 1],
    [[150, 150], 'failed', 2],
    [[150, 100], 'passed', 2],
  ] as const) {
    const result: Result = { workload: simulation, status: 'passed', rounds: [], messages: [] }
    let calls = 0
    await measureWorkload(result, true, async (version) => {
      const round = Math.floor(calls++ / 10)
      const ms = version === 'base' ? 100 : candidateTimes[round] ?? 100
      return { kind: 'time', ms, hash: A }
    })
    assert.deepEqual({ status: result.status, rounds: result.rounds.length }, { status, rounds })
  }
})

test('performance check compares final states with the recorded baseline and stops on nondeterminism', () => {
  const f = fixture(true)
  f.configure(B, A)
  const allowed = f.run(['--base', f.base])
  assert.equal(allowed.status, 0, allowed.output)
  assert.deepEqual(allowed.results.map((result) => result.status), ['warning', 'warning', 'skipped'])

  f.configure(A, C)
  const changed = f.run(['--base', f.base, '--only', 'tiny'])
  assert.equal(changed.status, 1, changed.output)
  assert.match(changed.output, /tiny: failed/)
  assert.ok(changed.output.includes(`final state hash ${C} does not match ${A} in scripts/performance-baseline.json`), changed.output)
  assert.match(changed.output, /--record/)

  f.configure(A, 'random')
  const unstable = f.run(['--base', f.base, '--only', 'tiny', '--allow-state-changes'])
  assert.equal(unstable.status, 1, unstable.output)
  assert.match(unstable.output, /candidate ended in different states across repeated runs/)

  f.configure(A, A, true)
  const crashed = f.run(['--base', f.base, '--only', 'sandbox-tiny'])
  assert.equal(crashed.status, 1, crashed.output)
  assert.match(crashed.output, /sandbox-tiny: failed/)
})

test('performance check records the same final state in process and in the sandbox', () => {
  const f = fixture()
  const result = f.run(['--record'])
  assert.equal(result.status, 0, result.output)
  const baseline = record(JSON.parse(readFileSync(join(f.dir, 'scripts', 'performance-baseline.json'), 'utf8')), 'baseline')
  assert.ok(Array.isArray(baseline.workloads))
  const workloads = baseline.workloads.map((value: unknown) => record(value, 'workload'))
  assert.deepEqual(workloads.map((workload) => workload.name), ['tiny', 'sandbox-tiny'])
  const hash = workloads[0]?.expectedHash
  assert.equal(typeof hash, 'string')
  assert.equal(workloads[1]?.expectedHash, hash)
  for (const workload of workloads) assert.ok(typeof workload.referenceMs === 'number' && workload.referenceMs >= 0)
})

test('recording rejects a subset of workloads and preserves the baseline when a workload fails', () => {
  const f = fixture(true)
  const path = join(f.dir, 'scripts', 'performance-baseline.json')
  const before = readFileSync(path, 'utf8')
  f.configure(A, B)

  const partial = f.run(['--record', '--only', 'tiny'])
  assert.equal(partial.status, 1, partial.output)
  assert.match(partial.output, /--record measures every workload.*--only/)
  assert.deepEqual(partial.results, [])
  assert.equal(readFileSync(path, 'utf8'), before)

  // Only the metrics workload runs here, and its failure is a warning during comparisons.
  const baseline = record(JSON.parse(before), 'baseline')
  assert.ok(Array.isArray(baseline.workloads))
  const metricsOnly = JSON.stringify({ workloads: baseline.workloads.filter((value: unknown) => record(value, 'workload').mode === 'metrics') })
  writeFileSync(path, metricsOnly)
  f.configure(A, A, true)
  const failed = f.run(['--record'])
  assert.equal(failed.status, 1, failed.output)
  assert.match(failed.output, /recording failed because metrics-tiny did not finish; scripts\/performance-baseline\.json was left unchanged/)
  assert.equal(readFileSync(path, 'utf8'), metricsOnly)
})

test('a release warns when the previous release cannot run a workload and still checks the candidate', () => {
  const f = fixture(true)
  f.configure(A, A, false, { baseCrash: true })
  const normal = f.run(['--base', f.base, '--only', 'tiny'])
  assert.equal(normal.status, 1, normal.output)

  const release = f.run(['--base', f.base, '--release', '--only', 'tiny,sandbox-tiny'])
  assert.equal(release.status, 0, release.output)
  assert.deepEqual(release.results.map((result) => result.status), ['warning', 'warning'])
  assert.match(release.output, /could not compare with the previous release/)

  f.configure(A, C, false, { baseCrash: true })
  const changed = f.run(['--base', f.base, '--release', '--only', 'tiny'])
  assert.equal(changed.status, 1, changed.output)
  assert.match(changed.output, /final state hash/)

  f.configure(A, A, true, { baseCrash: true })
  const crashed = f.run(['--base', f.base, '--release', '--only', 'tiny'])
  assert.equal(crashed.status, 1, crashed.output)

  f.configure(A, A, false, { candidateMs: 150 })
  const slower = f.run(['--base', f.base, '--release', '--only', 'tiny'])
  assert.equal(slower.status, 1, slower.output)
  assert.match(slower.output, /confirmed regression/)
})

test('an accepted slowdown applies only to its workloads, within its limit, until the base contains it', () => {
  const f = fixture(true)
  const path = join(f.dir, 'scripts', 'performance-baseline.json')
  const baseline = record(JSON.parse(readFileSync(path, 'utf8')), 'baseline')
  const accepted = [{ id: 'extra-checks', workloads: ['tiny'], maxSlowdownPercent: 60, reason: 'Additional checks fix incorrect collisions' }]
  writeFileSync(path, JSON.stringify({ ...baseline, acceptedSlowdowns: accepted }))
  f.configure(A, A, false, { candidateMs: 150 })

  const allowed = f.run(['--base', f.base, '--only', 'tiny,sandbox-tiny'])
  assert.equal(allowed.status, 1, allowed.output)
  assert.deepEqual(allowed.results.map((result) => result.status), ['warning', 'failed'])
  assert.match(allowed.output, /accepted slowdown extra-checks/)

  f.configure(A, A, false, { candidateMs: 200 })
  const exceeded = f.run(['--base', f.base, '--only', 'tiny'])
  assert.equal(exceeded.status, 1, exceeded.output)

  const cumulative = [...accepted, { id: 'more-checks', workloads: ['tiny'], maxSlowdownPercent: 30, reason: 'Additional validation' }]
  writeFileSync(path, JSON.stringify({ ...baseline, acceptedSlowdowns: cumulative }))
  const combined = f.run(['--base', f.base, '--only', 'tiny'])
  assert.equal(combined.status, 0, combined.output)
  assert.match(combined.output, /accepted slowdown more-checks/)

  f.configure(A, A, false, { candidateMs: 150 })
  mkdirSync(join(f.base, 'scripts'))
  writeFileSync(join(f.base, 'scripts', 'performance-baseline.json'), JSON.stringify({ ...baseline, acceptedSlowdowns: cumulative }))
  writeFileSync(path, JSON.stringify({ ...baseline, acceptedSlowdowns: cumulative.map((entry) => ({ ...entry, reason: 'Clarified reason' })) }))
  const later = f.run(['--base', f.base, '--only', 'tiny'])
  assert.equal(later.status, 1, later.output)

  writeFileSync(path, JSON.stringify({ workloads: [{ ...simulation, expectedHash: A, referenceMs: null }], acceptedSlowdowns: accepted }))
  const recorded = f.run(['--record'])
  assert.equal(recorded.status, 0, recorded.output)
  assert.deepEqual(record(JSON.parse(readFileSync(path, 'utf8')), 'baseline').acceptedSlowdowns, accepted)
})
