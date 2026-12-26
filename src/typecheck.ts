// Checks the types of games and drivers with the TypeScript compiler.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { callSignal } from './cancellation.ts'
import { real, within } from './confine.ts'
import { BuildError } from './errors.ts'
import { ENGINE, NAME, ROOT, TYPES, manifestsAbove } from './package.ts'
import { LimitError, isRecord, spawnTied } from './sandbox-process.ts'
import { shownPath } from './load-errors.ts'
import { DEFAULT_TIMEOUT, endBy } from './bundling.ts'

// The settings check uses, which threejam new also writes into a new project's tsconfig.json.
export const COMPILER_OPTIONS = {
  strict: true,
  target: 'es2023',
  module: 'nodenext',
  moduleResolution: 'nodenext',
  allowImportingTsExtensions: true,
  erasableSyntaxOnly: true,
  verbatimModuleSyntax: true,
  skipLibCheck: true,
  noEmit: true,
} as const

export async function typecheck({ file, dom, timeout = DEFAULT_TIMEOUT }: { file: string; dom: boolean; timeout?: number }): Promise<string[]> {
  const folder = dirname(file)
  const three = packageFolder('@types/three', ROOT)
  const compilerOptions = {
    ...COMPILER_OPTIONS,
    // TypeScript reads a .ts file as CommonJS unless the nearest package.json says "type": "module", but the engine bundles every game as an ES module.
    ...(isModuleScope(folder) ? {} : { module: 'preserve', moduleResolution: 'bundler' }),
    lib: dom ? ['es2023', 'dom', 'dom.iterable'] : ['es2023'],
    types: [],
    // The engine that's running, as in sim and the page, so a game checks without the package installed beside it, and Three.js's types as that engine has them, which describe the THREE a view receives.
    paths: { [NAME]: [TYPES], ...(three === undefined ? {} : { three: [join(three, 'index.d.ts')] }) },
  }
  const result = await runTsc({ compilerOptions, file, timeout })
  const errors: string[] = []
  const read: string[] = []
  const other: string[] = []
  const game = real(folder)
  let keep = false
  for (const line of result.stdout.split(/\r?\n/)) {
    // A file name can hold a carriage return or a Unicode line separator, which . doesn't match.
    const match = /^([\s\S]+?)\((\d+),\d+\): error TS\d+: ([\s\S]*)$/.exec(line)
    const general = /^error TS\d+: ([\s\S]*)$/.exec(line)
    if (match) {
      const path = resolve(ROOT, match[1])
      keep = within(game, real(path))
      if (keep) errors.push(`${shownPath(path)}:${match[2]}: ${hinted(match[3])}`)
    } else if (general) {
      keep = false
      errors.push(`the TypeScript check failed: ${general[1]}`)
    } else if (keep && line.startsWith('  ')) {
      errors[errors.length - 1] += ` ${line.trim()}`
    } else if (isAbsolute(line)) {
      read.push(resolve(line))
    } else if (line.trim()) {
      other.push(line)
    }
  }
  // A type error can quote what a file holds, so a game that imports past its folder, the engine's files, and the declarations check needs fails the check instead of leaking the file's text. The real path is what counts, so a link out of the folder doesn't exempt it.
  const roots = [game, real(ENGINE)]
  const declarations = declarationFolders()
  const exempt = (path: string) => roots.some((root) => within(root, path)) || (/\.d\.[cm]?ts$/.test(path) && declarations.some((root) => within(root, path)))
  const stray = read.map(real).find((path) => !exempt(path))
  if (stray !== undefined) throw new BuildError(`${shownPath(stray)} is outside the folder; an import must come from the game's folder or ThreeJam's own files`)
  if (result.status !== 0 && !/error TS\d+/.test(result.stdout)) {
    errors.push(`the TypeScript check failed: ${`${other.join('\n')}${result.stderr}`.trim() || `exit ${result.status}`}`)
  }
  return errors
}

// The folders whose declaration files check may read outside the game's and the engine's: TypeScript's libs, and ThreeJam's own type packages (@types/three and the type packages it needs), as this ThreeJam finds them. The code packages those types name, like fflate, and any other node_modules, even one above the game or beside ThreeJam, are outside.
function declarationFolders(): string[] {
  const folders: string[] = []
  const typescript = packageFolder('typescript', ROOT)
  if (typescript !== undefined) {
    folders.push(join(typescript, 'lib'))
    // TypeScript 7 keeps its libs beside its compiler, in the package built for this platform.
    const native = packageFolder(`@typescript/typescript-${process.platform}-${process.arch}`, typescript)
    if (native !== undefined) folders.push(join(native, 'lib'))
  }
  const visit = (name: string, from: string): void => {
    const found = packageFolder(name, from)
    if (found === undefined || folders.includes(found)) return
    folders.push(found)
    for (const dependency of dependenciesOf(found)) if (dependency.startsWith('@types/')) visit(dependency, found)
  }
  for (const name of dependenciesOf(ROOT)) if (name.startsWith('@types/')) visit(name, ROOT)
  return folders.map(real)
}

// Where Node finds a package from a folder: in the nearest node_modules above it that has one.
function packageFolder(name: string, from: string): string | undefined {
  for (let folder = from; ; folder = dirname(folder)) {
    const found = join(folder, 'node_modules', name)
    if (basename(folder) !== 'node_modules' && existsSync(join(found, 'package.json'))) return found
    if (dirname(folder) === folder) return undefined
  }
}

function dependenciesOf(folder: string): string[] {
  const parsed: unknown = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'))
  return isRecord(parsed) && isRecord(parsed.dependencies) ? Object.keys(parsed.dependencies) : []
}

interface Tsc {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

// spawnSync's bound. tsc lists the files it read after its errors, so output cut short couldn't be checked for an import from outside the folder, and none of it is shown.
const MAX_TSC_BYTES = 1024 * 1024

// Ctrl-C, SIGTERM, and the SIGHUP of a closed terminal, which can come twice.
export const STOPS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const

// The folders of the type checks still running, which this process removes if it ends first: as it exits, as an MCP server does when its client closes stdin, or on Ctrl-C, SIGTERM, or the SIGHUP of a closed terminal, which then end it as they would have. After a SIGKILL, each type check's watcher removes its folder, on macOS and Linux.
const checking = new Set<string>()

function removeChecking(): void {
  for (const config of checking) {
    try {
      rmSync(config, { recursive: true, force: true })
    } catch {
      // An end can't wait for a file Windows still holds a moment; the system's temporary folder keeps it.
    }
  }
}

process.on('exit', removeChecking)

function interrupted(signal: NodeJS.Signals): void {
  removeChecking()
  for (const name of STOPS) process.off(name, interrupted)
  endBy(signal)
}

// A listener changes what a signal does for the whole process, and run stops gently on its own, so these listen only while a type check runs.
function startChecking(config: string): void {
  if (checking.size === 0) for (const name of STOPS) process.on(name, interrupted)
  checking.add(config)
}

function stopChecking(config: string): void {
  checking.delete(config)
  if (checking.size === 0) for (const name of STOPS) process.off(name, interrupted)
}

// paths is only a tsconfig.json setting, so each check writes one for its file, where only this user can read it; a type that never terminates is stopped at the time limit.
async function runTsc({ compilerOptions, file, timeout }: { compilerOptions: object; file: string; timeout: number }): Promise<Tsc> {
  // tsc and its watcher, which removes the folder, run in ROOT, where a relative TMPDIR would lead them to another folder.
  const config = mkdtempSync(join(resolve(tmpdir()), 'threejam-check-'))
  startChecking(config)
  try {
    const project = join(config, 'tsconfig.json')
    writeFileSync(project, JSON.stringify({ compilerOptions, files: [file] }), { mode: 0o600, flag: 'wx' })
    return await new Promise((done, fail) => {
      const cancel = callSignal()
      if (cancel?.aborted) {
        fail(new Error('the type check was cancelled'))
        return
      }
      const tsc = spawnTied(process.execPath, [typescriptEntry(), '-p', project, '--pretty', 'false', '--listFiles'], { cwd: ROOT, remove: config })
      const out: Buffer[] = []
      const errors: Buffer[] = []
      let bytes = 0
      let stopped: Error | undefined
      const stop = (error: Error) => {
        stopped ??= error
        tsc.kill('SIGKILL')
      }
      const cancelled = () => stop(new Error('the type check was cancelled'))
      cancel?.addEventListener('abort', cancelled, { once: true })
      tsc.once('exit', () => cancel?.removeEventListener('abort', cancelled))
      tsc.once('close', () => cancel?.removeEventListener('abort', cancelled))
      tsc.once('error', () => cancel?.removeEventListener('abort', cancelled))
      const late = new LimitError('TIMEOUT', `the type check ran past the ${timeout} s time limit; a type in the game may not terminate, or allow more time with --timeout`)
      const timer = setTimeout(() => stop(late), Math.min(Math.ceil(timeout * 1000), 2 ** 31 - 1))
      const collect = (into: Buffer[]) => (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes <= MAX_TSC_BYTES) into.push(chunk)
        else stop(new LimitError('OUTPUT_TOO_LARGE', `the type check printed more than ${MAX_TSC_BYTES / 1024 / 1024} MB, as thousands of type errors do, so it shows none; look for code that repeats one mistake, like a long list of data`))
      }
      tsc.stdout.on('data', collect(out))
      tsc.stderr.on('data', collect(errors))
      tsc.once('error', (error) => {
        clearTimeout(timer)
        fail(new Error(`the TypeScript check couldn't run: ${error.message}`))
      })
      // A stopped check settles as tsc exits: on Windows, the tsc.exe that tsc.js's job object ends can hold the pipes a moment longer, and what's left in them isn't needed.
      tsc.once('exit', () => {
        clearTimeout(timer)
        if (stopped === undefined) return
        tsc.stdout.destroy()
        tsc.stderr.destroy()
        fail(stopped)
      })
      tsc.once('close', (status) => {
        if (stopped !== undefined) fail(stopped)
        else done({ status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(errors).toString('utf8') })
      })
      tsc.stdin.end()
    })
  } finally {
    stopChecking(config)
    rmSync(config, { recursive: true, force: true })
  }
}

function isModuleScope(folder: string): boolean {
  for (const { json } of manifestsAbove(folder)) return json.type === 'module'
  return false
}

// npm's shims in node_modules/.bin are .cmd files on Windows, so this Node runs the script the package names.
function typescriptEntry(): string {
  let manifest: string
  try {
    manifest = fileURLToPath(import.meta.resolve('typescript/package.json'))
  } catch {
    throw new Error(`check needs the typescript package, which ${NAME} depends on; run npm install again`)
  }
  const parsed: unknown = JSON.parse(readFileSync(manifest, 'utf8'))
  const tsc = isRecord(parsed) && isRecord(parsed.bin) ? parsed.bin.tsc : undefined
  if (typeof tsc !== 'string') throw new Error(`${manifest} names no tsc to run`)
  return join(dirname(manifest), tsc)
}

// Game logic sees only the language, so these names fail with the fix attached.
const HINTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/'console'/, 'use ctx.print(...), which sim shows with the tick'],
  [/'(setTimeout|setInterval|performance|requestAnimationFrame)'/, 'count ticks with ctx.tick instead'],
  [/'(document|window|HTMLCanvasElement)'/, 'game logic has no page; draw in view.ts'],
]

function hinted(message: string): string {
  const hint = HINTS.find(([pattern]) => message.startsWith('Cannot find name') && pattern.test(message))
  return hint ? `${message.replace(/ Do you need.*$/, '')} Here, ${hint[1]}.` : message
}
