// Internal switch for the CLI: THREEJAM_METRICS names a file that gets the metrics report when the process exits.
import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { constants } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { mediaType } from './assets.ts'
import { UsageError } from './errors.ts'
import { startMetrics } from './metrics.ts'
import { replaceFile } from './output.ts'

let metricsPath: string | undefined
let conflict: string | undefined

// The directory entry that replacing a file changes: its folder with links resolved, and its own name.
export function destination(path: string): string {
  const absolute = resolve(path)
  let folder = dirname(absolute)
  const missing: string[] = []
  for (;;) {
    try {
      folder = realpathSync.native(folder)
      break
    } catch {
      const parent = dirname(folder)
      if (parent === folder) {
        folder = dirname(absolute)
        missing.length = 0
        break
      }
      missing.unshift(basename(folder))
      folder = parent
    }
  }
  const full = join(folder, ...missing, basename(absolute))
  return process.platform === 'darwin' || process.platform === 'win32' ? full.toLowerCase() : full
}

function followed(path: string): string {
  let target = resolve(path)
  try {
    for (let links = 0; links < 40 && lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink(); links++) {
      target = resolve(realpathSync(dirname(target)), readlinkSync(target))
    }
  } catch {
    // The command reports a link it can't follow.
  }
  return target
}

// Refuses a metrics file that would replace a file of the game or an output of the command, and keeps that file when the process exits.
export function protectFromMetrics(files: readonly (string | undefined)[]): void {
  if (metricsPath === undefined) return
  const metrics = destination(metricsPath)
  for (const file of files) {
    if (file === undefined || file === '') continue
    if (destination(file) === metrics || destination(followed(file)) === metrics) {
      const message = `THREEJAM_METRICS ${metricsPath.replaceAll(sep, '/')} names a file this command reads or writes; name another file for the metrics report`
      conflict ??= message
      throw new UsageError(message)
    }
  }
}

export function skipMetrics(message: string): void {
  conflict ??= message
}

const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/i

function withinFolder(folder: string, file: string): boolean {
  let root = resolve(folder)
  try {
    root = realpathSync.native(root)
  } catch {
    // A folder that doesn't exist yet is compared as it was named.
  }
  if (process.platform === 'darwin' || process.platform === 'win32') root = root.toLowerCase()
  const rest = relative(root, destination(file))
  return rest !== '' && rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest)
}

function existingMetricsFile(): boolean {
  if (metricsPath === undefined) return false
  try {
    return lstatSync(metricsPath, { throwIfNoEntry: false }) !== undefined
  } catch {
    return false
  }
}

export function gameFilesForMetrics(dir: string, command: string): string[] {
  if (metricsPath === undefined) return []
  const folder = resolve(dir)
  const name = basename(metricsPath)
  const files = [join(folder, 'game.ts'), join(folder, 'view.ts')]
  if (command === 'new') files.push(join(folder, 'game.test.ts'), join(folder, 'package.json'), join(folder, 'tsconfig.json'))
  if ((SOURCE.test(name) || mediaType(name) !== undefined || name === 'package.json' || name === 'tsconfig.json') && existingMetricsFile() && withinFolder(folder, metricsPath)) {
    files.push(metricsPath)
  }
  return files
}

// A driver and the modules it can import from its own folder.
export function driverFilesForMetrics(driver: string | undefined): string[] {
  if (metricsPath === undefined || driver === undefined || driver === '') return []
  const files = [driver]
  if (SOURCE.test(basename(metricsPath)) && existingMetricsFile() && withinFolder(dirname(resolve(driver)), metricsPath)) files.push(metricsPath)
  return files
}

// Records conflicts even when the command's arguments are refused before its handler runs.
export function rememberMetricsConflicts(command: string, args: Readonly<Record<string, unknown>>): void {
  if (metricsPath === undefined) return
  const text = (key: string): string | undefined => typeof args[key] === 'string' && args[key] !== '' ? args[key] : undefined
  const dir = text('dir')
  const files: (string | undefined)[] = []
  if (dir !== undefined) files.push(...gameFilesForMetrics(dir, command))
  files.push(...driverFilesForMetrics(text('driver')))
  const out = text('out')
  if (command === 'export') files.push(out ?? (dir === undefined ? undefined : `${basename(resolve(dir))}.html`))
  if (command === 'shot') {
    const shot = out ?? 'frame.png'
    files.push(shot)
    const metrics = destination(metricsPath)
    const stem = shot.replace(/\.png$/i, '')
    // Several screenshots add the tick before the extension.
    const name = basename(metrics)
    const prefix = basename(destination(stem))
    const actual = basename(metricsPath)
    if (dirname(metrics) === dirname(destination(shot)) && name.startsWith(`${prefix}-`) && /-\d+\.png$/i.test(actual)) files.push(metricsPath)
  }
  if (command === 'run') files.push(text('record'))
  if (command === 'benchmark') files.push(out)
  try {
    protectFromMetrics(files)
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
  }
}

// The command line before incur parses it, so a malformed flag doesn't leave the game's files unprotected.
function rememberCommandLine(argv: readonly string[]): void {
  const commands = ['new', 'check', 'sim', 'shot', 'run', 'export', 'benchmark']
  const at = argv.findIndex((word) => commands.includes(word))
  if (at < 0) return
  const command = argv[at]
  const args: Record<string, unknown> = {}
  const words = argv.slice(at + 1)
  for (let i = 0; i < words.length; i++) {
    const word = words[i]
    const equal = /^(--[^=]+)=(.*)$/s.exec(word)
    const flag = equal ? equal[1] : word
    const value = equal ? equal[2] : words[i + 1]
    if (flag === '--driver' || flag === '--out' || flag === '-o' || flag === '--record') {
      args[flag === '-o' ? 'out' : flag.slice(2)] = value
      if (!equal) i++
    } else if (args.dir === undefined && (!word.startsWith('-') || word === '-')) {
      args.dir = word
    }
  }
  rememberMetricsConflicts(command, args)
  // A global flag's value can come before the folder; protect every folder named on the line as well.
  for (const word of words) {
    try {
      if (word !== '' && lstatSync(join(resolve(word), 'game.ts'), { throwIfNoEntry: false }) !== undefined) rememberMetricsConflicts(command, { ...args, dir: word })
    } catch {
      // Other words aren't folders.
    }
  }
}

export function collectMetricsFromEnv(): void {
  const file = process.env.THREEJAM_METRICS
  if (file === undefined || file === '') return
  const path = resolve(file)
  metricsPath = path
  rememberCommandLine(process.argv.slice(2))
  const collector = startMetrics({ source: 'node' })
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
  let written = false
  const write = () => {
    if (written) return
    written = true
    for (const signal of signals) process.off(signal, interrupted)
    try {
      const report = `${JSON.stringify(collector.stop(), null, 2)}\n`
      // Leave the other file as it is; the command may already have reported the conflict.
      if (conflict !== undefined) {
        if (process.exitCode === undefined || process.exitCode === 0) throw new Error(conflict)
        return
      }
      replaceFile(path, report, 0o600)
    } catch (error) {
      const message = conflict ?? `couldn't write performance metrics to ${path.replaceAll(sep, '/')}: ${error instanceof Error ? error.message : String(error)}`
      process.stderr.write(`IO_ERROR: ${message}\n`)
      if (process.exitCode === undefined || process.exitCode === 0) process.exitCode = 1
    }
  }
  const interrupted = (signal: (typeof signals)[number]) => {
    // run, check, and shot clean up first; they then exit normally or raise the signal again.
    if (process.listeners(signal).some((listener) => listener !== interrupted)) return
    write()
    if (process.platform !== 'win32') process.kill(process.pid, signal)
    else process.exit(128 + constants.signals[signal])
  }
  process.once('exit', write)
  // Listen first, before run's listeners, which remove themselves when they are called.
  for (const signal of signals) process.prependListener(signal, interrupted)
}
