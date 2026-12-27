// npm run test:performance -- --base DIR compares this checkout with another one on the same machine.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { accessSync, appendFileSync, constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { replaceFile } from '../src/output.ts'
import { MODES, StateError, isMain, parseSample, parseWorkload, record, type Mode, type Request, type Sample, type Workload } from './performance-worker.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WORKER = join(ROOT, 'scripts', 'performance-worker.ts')
const BASELINE_NAME = 'scripts/performance-baseline.json'
const BASELINE = join(ROOT, ...BASELINE_NAME.split('/'))
const TIMEOUT_MS = 180_000

type Version = 'base' | 'candidate'

interface BaselineEntry {
  readonly workload: Workload
  readonly expectedHash: string | null
  readonly referenceMs: number | null
}

interface AcceptedSlowdown {
  readonly id: string
  readonly workloads: readonly string[]
  readonly maxSlowdownPercent: number
  readonly reason: string
}

interface Comparison {
  readonly baseMs: number
  readonly candidateMs: number
  readonly change: number | null
  readonly slowerPairs: number
  readonly pairs: number
  readonly regressed: boolean
}

interface Round {
  readonly base: Sample[]
  readonly candidate: Sample[]
  comparison?: Comparison
}

type Status = 'passed' | 'recorded' | 'warning' | 'skipped' | 'failed'

export interface Result {
  readonly workload: Workload
  status: Status
  readonly rounds: Round[]
  readonly messages: string[]
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  const high = sorted[middle]
  const low = sorted[middle - 1]
  if (high === undefined) throw new Error('cannot take the median of no measurements')
  return sorted.length % 2 === 1 || low === undefined ? high : (low + high) / 2
}

function slowerPairs(base: readonly number[], candidate: readonly number[]): number {
  return base.filter((value, i) => (candidate[i] ?? value) > value).length
}

export function compare(mode: Mode, base: readonly number[], candidate: readonly number[]): Comparison {
  if (base.length === 0 || base.length !== candidate.length) throw new Error('a comparison needs the same number of base and candidate measurements')
  const baseMs = median(base)
  const candidateMs = median(candidate)
  const difference = candidateMs - baseMs
  const change = baseMs > 0 ? difference / baseMs : null
  const slower = slowerPairs(base, candidate)
  const limits = MODES[mode]
  return {
    baseMs,
    candidateMs,
    change,
    slowerPairs: slower,
    pairs: base.length,
    regressed: change !== null && change > limits.relative && difference >= limits.absoluteMs && slower >= Math.ceil(base.length * 0.8),
  }
}

function metricsComparison(mode: Mode, round: Round): Comparison {
  const base = round.base.map((sample) => sample.ms)
  const candidate = round.candidate.map((sample) => sample.ms)
  const baseMs = median(base)
  const candidateMs = median(candidate)
  const disabled = median(round.base.map((sample) => sample.kind === 'metrics' ? sample.disabledMs : 0))
  const increase = candidateMs - baseMs
  const limits = MODES[mode]
  return {
    baseMs,
    candidateMs,
    change: null,
    slowerPairs: slowerPairs(base, candidate),
    pairs: base.length,
    regressed: increase >= limits.absoluteMs && increase > disabled * limits.relative,
  }
}

class BaseError extends Error {}

function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim()
}

function percent(change: number): string {
  return `${change >= 0 ? '+' : ''}${(change * 100).toFixed(1)}%`
}

function description(comparison: Comparison): string {
  const times = `${comparison.baseMs.toFixed(2)} ms to ${comparison.candidateMs.toFixed(2)} ms`
  return comparison.change === null ? times : `${percent(comparison.change)} (${times})`
}

export async function measureWorkload(result: Result, comparing: boolean, run: (version: Version) => Promise<Sample>): Promise<void> {
  const mode = MODES[result.workload.mode]
  const measureRound = async (): Promise<Round> => {
    const round: Round = { base: [], candidate: [] }
    result.rounds.push(round)
    for (let i = 0; i < mode.pairs; i++) {
      const order: readonly Version[] = !comparing ? ['candidate'] : i % 2 === 0 ? ['base', 'candidate'] : ['candidate', 'base']
      for (const version of order) round[version].push(await run(version))
    }
    if (comparing) {
      round.comparison = mode.metrics ? metricsComparison(result.workload.mode, round) : compare(result.workload.mode, round.base.map((sample) => sample.ms), round.candidate.map((sample) => sample.ms))
    }
    return round
  }

  const first = await measureRound()
  if (first.comparison?.regressed !== true) return
  const initial = description(first.comparison)
  if (mode.warningOnly) {
    result.status = 'warning'
    result.messages.push(`metrics overhead increased: ${initial}`)
    return
  }
  console.log(`${result.workload.name}: ${initial}; measuring again to confirm`)
  const second = await measureRound()
  if (second.comparison?.regressed === true) {
    result.status = 'failed'
    result.messages.push(`confirmed regression: ${description(second.comparison)}`)
  } else {
    result.messages.push(`initial slowdown of ${initial} was not confirmed`)
  }
}

function readAccepted(path: string): AcceptedSlowdown[] {
  const data = record(JSON.parse(readFileSync(path, 'utf8')), path)
  const entries = data.acceptedSlowdowns ?? []
  if (!Array.isArray(entries)) throw new Error(`${path}: acceptedSlowdowns must be an array`)
  const ids = new Set<string>()
  return entries.map((value: unknown) => {
    const entry = record(value, `${path}: accepted slowdown`)
    const { id, workloads, maxSlowdownPercent, reason } = entry
    if (typeof id !== 'string' || id.trim() === '' || ids.has(id)) throw new Error(`${path}: each accepted slowdown needs a unique id`)
    if (!Array.isArray(workloads) || workloads.length === 0 || !workloads.every((name): name is string => typeof name === 'string')) throw new Error(`${path}: accepted slowdown ${id} needs a list of workloads`)
    if (typeof maxSlowdownPercent !== 'number' || !Number.isFinite(maxSlowdownPercent) || maxSlowdownPercent <= 0) throw new Error(`${path}: accepted slowdown ${id} needs a positive maxSlowdownPercent`)
    if (typeof reason !== 'string' || reason.trim() === '') throw new Error(`${path}: accepted slowdown ${id} needs a reason`)
    ids.add(id)
    return { id, workloads, maxSlowdownPercent, reason }
  })
}

function readBaseline(): BaselineEntry[] {
  const data = record(JSON.parse(readFileSync(BASELINE, 'utf8')), BASELINE_NAME)
  if (!Array.isArray(data.workloads) || data.workloads.length === 0) throw new Error(`${BASELINE_NAME} has no workloads`)
  const names = new Set<string>()
  return data.workloads.map((value: unknown) => {
    const workload = parseWorkload(value)
    const entry = record(value, BASELINE_NAME)
    if (names.has(workload.name)) throw new Error(`${BASELINE_NAME} repeats workload ${workload.name}`)
    names.add(workload.name)
    const { expectedHash, referenceMs } = entry
    if (expectedHash !== null && (typeof expectedHash !== 'string' || !/^[0-9a-f]{64}$/.test(expectedHash))) throw new Error(`${BASELINE_NAME} has an invalid expectedHash for ${workload.name}`)
    if (referenceMs !== null && (typeof referenceMs !== 'number' || !Number.isFinite(referenceMs))) throw new Error(`${BASELINE_NAME} has an invalid referenceMs for ${workload.name}`)
    return { workload, expectedHash, referenceMs }
  })
}

function writeBaseline(entries: readonly BaselineEntry[], results: readonly Result[]): void {
  const updated = entries.map((entry) => {
    const result = results.find((item) => item.workload.name === entry.workload.name)
    const samples = result?.rounds.flatMap((round) => round.candidate) ?? []
    const first = samples[0]
    if (result === undefined || result.status !== 'recorded' || samples.length !== MODES[entry.workload.mode].pairs || first === undefined) throw new Error(`cannot record ${BASELINE_NAME}: ${entry.workload.name} did not finish`)
    return { workload: entry.workload, expectedHash: first.hash, referenceMs: median(samples.map((sample) => sample.ms)) }
  })
  const environment = { node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model ?? 'unknown' }
  const accepted = readAccepted(BASELINE)
  const lines = updated.map(({ workload, expectedHash, referenceMs }) => `    ${JSON.stringify({ ...workload, expectedHash, referenceMs })}`)
  const text = [
    '{',
    `  "description": ${JSON.stringify('Fixed performance workloads. expectedHash is the required final state of the candidate. referenceMs is an informational median recorded in the environment below; for metrics workloads it is the overhead of collecting metrics. CI measures the base checkout live. Update with npm run test:performance -- --record.')},`,
    `  "environment": ${JSON.stringify(environment)},`,
    '  "workloads": [',
    lines.join(',\n'),
    accepted.length === 0 ? '  ]' : '  ],',
    ...(accepted.length === 0 ? [] : ['  "acceptedSlowdowns": [', accepted.map((entry) => `    ${JSON.stringify(entry)}`).join(',\n'), '  ]']),
    '}',
    '',
  ].join('\n')
  replaceFile(BASELINE, text)
}

function checkout(dir: string): string {
  const path = resolve(dir)
  if (!existsSync(join(path, 'src', 'node.ts')) || !statSync(path).isDirectory()) throw new Error(`${dir.replaceAll('\\', '/')} is not a ThreeJam checkout with src/node.ts`)
  return realpathSync(path)
}

const HELP = `Usage: npm run test:performance -- [options]

Compares this checkout's performance with a base checkout, or measures this checkout alone when no base is given.

  --base DIR             Checkout to compare against, with its dependencies installed
  --out FILE             Write exact measurements to a JSON file
  --only NAMES           Run only these workloads, separated by commas
  --record               Update scripts/performance-baseline.json with this checkout's states and timings
  --allow-state-changes  Warn instead of failing when this checkout's state differs from the baseline
  --release              Warn instead of failing when the base cannot run a workload, after checking this checkout
  --help                 Show this help
`

function table(results: readonly Result[], comparing: boolean): string {
  const lines = comparing
    ? ['| Workload | Base (ms) | Candidate (ms) | Change | Result |', '| --- | ---: | ---: | ---: | --- |']
    : ['| Workload | Median (ms) | Result |', '| --- | ---: | --- |']
  for (const result of results) {
    const round = result.rounds[result.rounds.length - 1]
    const comparison = round?.comparison
    if (comparing) {
      lines.push(`| ${result.workload.name} | ${comparison === undefined ? '' : comparison.baseMs.toFixed(2)} | ${comparison === undefined ? '' : comparison.candidateMs.toFixed(2)} | ${comparison?.change == null ? '' : percent(comparison.change)} | ${result.status} |`)
    } else {
      const times = round?.candidate.map((sample) => sample.ms) ?? []
      lines.push(`| ${result.workload.name} | ${times.length === 0 ? '' : median(times).toFixed(2)} | ${result.status} |`)
    }
  }
  const messages = results.flatMap((result) => result.messages.map((message) => `- ${result.workload.name}: ${message}`))
  return [...lines, ...(messages.length === 0 ? [] : ['', ...messages])].join('\n') + '\n'
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      base: { type: 'string' },
      out: { type: 'string' },
      only: { type: 'string' },
      record: { type: 'boolean', default: false },
      'allow-state-changes': { type: 'boolean', default: false },
      release: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: false,
  })
  if (values.help) {
    console.log(HELP)
    return
  }
  if (values.record && (values.base !== undefined || values.only !== undefined || values['allow-state-changes'])) throw new Error('--record measures every workload of this checkout and cannot be combined with --base, --only, or --allow-state-changes')
  if (values.release && values.base === undefined) throw new Error('--release needs --base')
  const candidate = checkout(ROOT)
  let base: string | undefined
  let unavailableBase: string | undefined
  if (values.base !== undefined) {
    try {
      base = checkout(values.base)
    } catch (error) {
      const path = resolve(values.base)
      if (!values.release || !existsSync(path) || !statSync(path).isDirectory()) throw error
      unavailableBase = messageOf(error)
    }
  }
  const baseline = readBaseline()
  const accepted = readAccepted(BASELINE)
  for (const entry of accepted) {
    for (const name of entry.workloads) {
      const item = baseline.find((candidateEntry) => candidateEntry.workload.name === name)
      if (item === undefined) throw new Error(`${BASELINE_NAME}: accepted slowdown ${entry.id} names unknown workload ${name}`)
      if (MODES[item.workload.mode].warningOnly) throw new Error(`${BASELINE_NAME}: accepted slowdown ${entry.id} names ${name}, which only produces warnings`)
    }
  }
  let newAccepted: AcceptedSlowdown[] = []
  if (base !== undefined && accepted.length > 0) {
    const basePath = join(base, ...BASELINE_NAME.split('/'))
    let previous: AcceptedSlowdown[] = []
    if (existsSync(basePath)) {
      try {
        previous = readAccepted(basePath)
      } catch (error) {
        if (!values.release) throw error
        console.log(`warning: could not read the base's accepted slowdowns: ${messageOf(error)}`)
      }
    }
    const old = new Set(previous.map((entry) => entry.id))
    newAccepted = accepted.filter((entry) => !old.has(entry.id))
  }
  let selected = baseline
  if (values.only !== undefined) {
    const names = values.only.split(',')
    for (const name of names) {
      if (!baseline.some((entry) => entry.workload.name === name)) throw new Error(`unknown workload ${JSON.stringify(name)}; choose from ${baseline.map((entry) => entry.workload.name).join(', ')}`)
    }
    selected = baseline.filter((entry) => names.includes(entry.workload.name))
  }

  let out: string | undefined
  if (values.out !== undefined) {
    out = resolve(values.out)
    if (extname(out).toLowerCase() !== '.json') throw new Error('--out must name a .json file')
    const name = basename(out)
    if (name === 'package.json' || name === 'package-lock.json' || name.startsWith('tsconfig')) throw new Error(`--out cannot replace ${name}`)
    if (out === BASELINE || (existsSync(out) && existsSync(BASELINE) && realpathSync(out) === realpathSync(BASELINE))) throw new Error(`--out cannot replace ${BASELINE_NAME}; use --record`)
    if (!existsSync(dirname(out)) || !statSync(dirname(out)).isDirectory()) throw new Error(`the folder for ${values.out.replaceAll('\\', '/')} does not exist`)
    if (existsSync(out) && !statSync(out).isFile()) throw new Error(`${values.out.replaceAll('\\', '/')} is not a file`)
    accessSync(dirname(out), constants.W_OK)
  }

  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'threejam-performance-')))
  const started = performance.now()
  const results: Result[] = []
  let active: ChildProcess | undefined
  let interrupted: NodeJS.Signals | undefined

  const kill = (child: ChildProcess): void => {
    if (child.pid === undefined) return
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      return
    }
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') throw error
    }
  }

  const interrupt = (signal: NodeJS.Signals): void => {
    interrupted ??= signal
    if (active !== undefined) kill(active)
  }
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  process.on('SIGHUP', interrupt)

  const env: NodeJS.ProcessEnv = { ...process.env, TZ: 'UTC' }
  delete env.THREEJAM_METRICS

  try {
    writeFileSync(join(temp, 'package.json'), '{"type":"module"}\n')
    mkdirSync(join(temp, 'games'))
    const copies = new Map<string, string>()

    const prepare = (entry: Workload): string => {
      let dir = copies.get(entry.game)
      if (dir === undefined) {
        dir = join(temp, 'games', String(copies.size))
        cpSync(join(candidate, entry.game), dir, { recursive: true, verbatimSymlinks: true })
        if (entry.game === 'scripts/performance/ragdoll') copyFileSync(join(candidate, 'games', 'ragdoll', 'hero.glb'), join(dir, 'hero.glb'))
        copies.set(entry.game, dir)
      }
      return dir
    }

    const execute = (request: Request): Promise<Sample> => new Promise((done, fail) => {
      if (interrupted !== undefined) {
        fail(new Error(`interrupted by ${interrupted}`))
        return
      }
      const child = spawn(process.execPath, [WORKER, JSON.stringify(request)], {
        cwd: temp,
        env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
      })
      active = child
      let log = ''
      let reply: unknown
      let timedOut = false
      let settled = false
      const collect = (chunk: Buffer): void => {
        log = (log + chunk.toString('utf8')).slice(-8000)
      }
      child.stdout?.on('data', collect)
      child.stderr?.on('data', collect)
      child.on('message', (message: unknown) => {
        reply = message
      })
      const timer = setTimeout(() => {
        timedOut = true
        kill(child)
      }, TIMEOUT_MS)
      const finish = (error: Error | undefined, sample?: Sample): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        active = undefined
        if (error !== undefined) fail(error)
        else if (sample !== undefined) done(sample)
        else fail(new Error('the performance worker returned no result'))
      }
      child.once('error', (error) => finish(error))
      child.once('close', (code, signal) => {
        try {
          if (interrupted !== undefined) throw new Error(`interrupted by ${interrupted}`)
          if (timedOut) throw new Error(`timed out after ${TIMEOUT_MS / 1000} seconds`)
          if (reply === undefined) throw new Error(`the worker ${signal === null ? `exited with code ${String(code)}` : `ended with ${signal}`}${log.trim() === '' ? '' : `: ${log.trim()}`}`)
          const sample = parseSample(reply)
          if (code !== 0) throw new Error(`the worker exited with code ${String(code)}`)
          finish(undefined, sample)
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)))
        }
      })
    })

    // The same game, driver, ticks, and seed must end in the same state in process and in the sandbox.
    const states = new Map<string, Map<Version, string>>()
    const versions: readonly Version[] = base === undefined ? ['candidate'] : ['base', 'candidate']

    for (const { workload: entry, expectedHash } of selected) {
      const result: Result = { workload: entry, status: base === undefined ? 'recorded' : 'passed', rounds: [], messages: [] }
      results.push(result)
      const mode = MODES[entry.mode]
      let stop = false
      try {
        if (mode.metrics && base !== undefined && !existsSync(join(base, 'src', 'metrics.ts'))) {
          result.status = 'skipped'
          result.messages.push('skipped because the base checkout has no performance metrics')
        } else {
          const dir = prepare(entry)
          const key = JSON.stringify([entry.game, entry.driver, entry.ticks, entry.seed])
          let baseLoaded = false
          let candidateRuns = 0
          const run = async (version: Version): Promise<Sample> => {
            try {
              const sample = await runVersion(version)
              if (version === 'base') baseLoaded = true
              else candidateRuns++
              return sample
            } catch (error) {
              if (version === 'base' && !baseLoaded && values.release && interrupted === undefined) throw new BaseError(messageOf(error), { cause: error })
              throw error
            }
          }
          const runVersion = async (version: Version): Promise<Sample> => {
            const engine = version === 'base' && base !== undefined ? base : candidate
            let sample: Sample
            try {
              sample = await execute({ checkout: engine, dir, workload: entry })
            } catch (error) {
              if (error instanceof StateError) throw new StateError(`${version}: ${messageOf(error)}`)
              throw new Error(`${version}: ${messageOf(error)}`, { cause: error })
            }
            let known = states.get(key)
            if (known === undefined) {
              known = new Map()
              states.set(key, known)
            }
            const previous = known.get(version)
            if (previous !== undefined && previous !== sample.hash) throw new StateError(`${version} ended in different states across repeated runs`)
            known.set(version, sample.hash)

            if (version === 'candidate' && !values.record) {
              let message: string | undefined
              if (sample.hash !== expectedHash) {
                message = `the candidate's final state hash ${sample.hash} does not match ${expectedHash ?? 'the missing hash'} in ${BASELINE_NAME}; if this change is intentional, update the baseline with npm run test:performance -- --record`
                if (!values['allow-state-changes']) throw new StateError(message)
              } else {
                const b = known.get('base')
                if (b !== undefined && b !== sample.hash) message = `the base ended in a different state; the candidate matches ${BASELINE_NAME}`
              }
              if (message !== undefined) {
                if (!result.messages.includes(message)) result.messages.push(message)
                if (result.status !== 'failed') result.status = 'warning'
              }
            }
            return sample
          }

          try {
            if (unavailableBase !== undefined) throw new BaseError(unavailableBase)
            for (const version of versions) await run(version)
            await measureWorkload(result, base !== undefined, run)
          } catch (error) {
            if (!(error instanceof BaseError)) throw error
            // The previous release may not support a workload; still verify that this release runs it correctly.
            result.rounds.length = 0
            result.messages.push(`could not compare with the previous release: ${messageOf(error)}`)
            while (candidateRuns < 2) {
              await runVersion('candidate')
              candidateRuns++
            }
            result.status = 'warning'
          }

          if (result.status === 'failed') {
            const comparisons = result.rounds.flatMap((round) => round.comparison === undefined ? [] : [round.comparison])
            // Several accepted changes can accumulate between two releases.
            const allowances = newAccepted.filter((item) => item.workloads.includes(entry.name))
            const limit = allowances.reduce((factor, item) => factor * (1 + item.maxSlowdownPercent / 100), 1) - 1
            if (allowances.length > 0 && comparisons.length > 0 && comparisons.every((comparison) => comparison.change !== null && comparison.change <= limit + Number.EPSILON)) {
              result.status = 'warning'
              for (const allowance of allowances) result.messages.push(`accepted slowdown ${allowance.id}: ${allowance.reason}`)
            } else {
              result.messages.push(`if this slowdown is intentional, add an entry to acceptedSlowdowns in ${BASELINE_NAME}; see CONTRIBUTING.md`)
            }
          }
        }
      } catch (error) {
        result.status = mode.warningOnly && !values.record && !(error instanceof StateError) && interrupted === undefined ? 'warning' : 'failed'
        result.messages.push(messageOf(error))
        // A crash or a state mismatch stops the check; confirmed regressions let the remaining workloads report too.
        stop = result.status === 'failed'
      }

      const last = result.rounds[result.rounds.length - 1]
      if (last?.comparison !== undefined) {
        const change = last.comparison.change === null ? '' : `${percent(last.comparison.change)}, `
        console.log(`${entry.name}: ${last.comparison.baseMs.toFixed(2)} ms -> ${last.comparison.candidateMs.toFixed(2)} ms, ${change}${result.status}`)
      } else if (last !== undefined && last.candidate.length > 0) {
        console.log(`${entry.name}: ${median(last.candidate.map((sample) => sample.ms)).toFixed(2)} ms, ${result.status}`)
      } else {
        console.log(`${entry.name}: ${result.status}`)
      }
      for (const message of result.messages) console.log(`  ${message}`)
      if (interrupted !== undefined || stop) break
    }

    const failed = interrupted !== undefined || results.some((result) => result.status === 'failed')
    if (values.record) {
      if (failed) {
        const incomplete = baseline.filter((entry) => !results.some((result) => result.workload.name === entry.workload.name && result.status === 'recorded'))
        console.error(`Error: recording failed because ${incomplete.map((entry) => entry.workload.name).join(', ') || 'the run'} did not finish; ${BASELINE_NAME} was left unchanged`)
      } else {
        writeBaseline(baseline, results)
        console.log(`Recorded ${BASELINE_NAME}`)
      }
    }
    const report = {
      version: 1,
      status: failed ? 'failed' : values.base === undefined ? 'recorded' : 'passed',
      environment: { node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model ?? 'unknown' },
      durationMs: performance.now() - started,
      results,
    }
    if (out !== undefined) replaceFile(out, `${JSON.stringify(report, null, 2)}\n`)
    const summary = table(results, values.base !== undefined)
    console.log(`\n${summary}`)
    const github = process.env.GITHUB_STEP_SUMMARY
    if (github !== undefined && github !== '') appendFileSync(github, `## Performance\n\n${summary}`)
    if (failed) process.exitCode = 1
  } finally {
    if (active !== undefined) kill(active)
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
    process.off('SIGHUP', interrupt)
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

if (isMain(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(`Error: ${messageOf(error)}`)
    process.exitCode = 1
  })
}
