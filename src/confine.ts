// The import rule shared by the Node sandbox bundle (load.ts) and the browser page bundle (serve.ts): what a file may import depends on which entry reached it, told apart by where the importer sits, not on where the imported file sits.
//
//   game    -> its own folder and the public 'threejam' import
//   driver  -> its own folder, the game's folder, and the public 'threejam' import
//   engine  -> ThreeJam's files and their dependencies (three for the page)
//
// A game or driver folder inside the engine folder is refused, so a game placed in src/ or lib/ gets no engine trust, and nesting one folder in another never widens a set, since the most specific root wins.
import { realpathSync } from 'node:fs'
import { basename, isAbsolute, relative, sep } from 'node:path'
import type * as esbuild from 'esbuild'
import { BuildError, quote } from './errors.ts'
import { ENGINE, NAME, engineFile } from './package.ts'

export type Role = 'engine' | 'game' | 'driver'

export interface Roots {
  readonly engine: string
  readonly game: string
  readonly driver: string | undefined
}

export interface ConfineOptions {
  readonly roots: Roots
  // Absolute paths of the files the entry is allowed to pull in directly: the game.ts and a view.ts.
  readonly seeds: readonly string[]
  // The --driver file, which must be in the driver's folder.
  readonly driver?: string
  // The game and view files as they are when a watched page builds again.
  readonly refresh?: () => readonly string[]
}

const RESOLVING = Symbol('threejam.resolving')

// The path the OS itself gives a file, with links resolved and, on a case-insensitive volume (macOS's and Windows' default), each name spelled as it is on disk, so two spellings of one file come out the same; an unresolvable path is compared as it is.
export function real(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    return path
  }
}

// Whether path is root or inside it. Both are real paths, so they compare exactly: folding case by hand could call two folders one, since lowercasing 'İ' adds a character, and path.relative folds case on Windows. A path real() couldn't resolve may still hold a .., which can climb out of root, so it's never inside.
export function within(root: string, path: string): boolean {
  if (path.split(/[\\/]/).includes('..')) return false
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
}

// Realpaths the engine, the game's folder, and a driver's, and refuses a game or driver that sits inside the engine, which would otherwise borrow the engine's trust.
export function confineRoots({ engine, game, driver }: { engine?: string; game: string; driver: string | undefined }): Roots {
  const roots: Roots = { engine: real(engine ?? ENGINE), game: real(game), driver: driver === undefined ? undefined : real(driver) }
  if (within(roots.engine, roots.game)) throw new BuildError("the game's folder can't be inside ThreeJam's own files")
  if (roots.driver !== undefined && within(roots.engine, roots.driver)) throw new BuildError("a --driver file can't be inside ThreeJam's own files")
  return roots
}

// Which entry a file belongs to, by where it sits. The engine is checked first and the game before the driver, so a file in an overlap takes the narrower role and nesting can't widen a set.
export function roleOf(path: string, roots: Roots): Role | undefined {
  if (within(roots.engine, path)) return 'engine'
  if (within(roots.game, path)) return 'game'
  if (roots.driver !== undefined && within(roots.driver, path)) return 'driver'
  return undefined
}

// The role to judge an import by. The generated entries sit in no folder, and the engine's dependencies sit in node_modules; any other importer has no role and may import nothing.
export function importerRole(importer: string, roots: Roots, namespace = 'file'): Role | undefined {
  if (namespace === 'threejam') return importer === 'entry' || importer === 'page' ? 'engine' : undefined
  if (namespace !== 'file' || !isAbsolute(importer)) return undefined
  const path = real(importer)
  return roleOf(path, roots) ?? (path.split(sep).includes('node_modules') ? 'engine' : undefined)
}

export function allows(role: Role, target: string, roots: Roots): boolean {
  switch (role) {
    case 'engine':
      // ThreeJam's own files and their dependencies, which come from a node_modules folder, like three for the page.
      return within(roots.engine, target) || target.split(sep).includes('node_modules')
    case 'game':
      return !within(roots.engine, target) && within(roots.game, target)
    case 'driver':
      return !within(roots.engine, target) && (within(roots.game, target) || (roots.driver !== undefined && within(roots.driver, target)))
    default: {
      const _exhaustive: never = role
      return _exhaustive
    }
  }
}

function reason(path: string, target: string, role: Role): string {
  const may =
    role === 'game'
      ? "a game may import only its own folder and 'threejam'"
      : role === 'driver'
        ? "a driver may import only its folder, the game's folder, and 'threejam'"
        : "ThreeJam's files import only each other and their dependencies"
  const where = target === path ? '' : `, which is ${target.replaceAll(sep, '/')}`
  return `can't bundle ${quote(path)}${where}: ${may}${threeHint(path, role)}`
}

// Said whether or not three resolves from the game's folder, since outside a project it usually doesn't.
function threeHint(path: string, role: Role): string {
  return role === 'game' && /^three(\/|$)/.test(path) ? "; use the THREE that init and draw receive in view.ts, and import type from 'three' for its types" : ''
}

// The esbuild plugin that enforces the rule on every import. Register it last, after any plugin that serves a virtual module (like the page's assets), and handle the entry point in the caller; this plugin maps the threejam package to the engine and confines everything else.
export function confinePlugin({ roots, seeds, driver, refresh }: ConfineOptions): esbuild.Plugin {
  const collect = (seeds: readonly string[]): Set<string> => {
    const found = new Set<string>()
    const entries: Array<[string, string]> = seeds.map((seed) => [seed, roots.game])
    if (driver !== undefined && roots.driver !== undefined) entries.push([driver, roots.driver])
    for (const [seed, root] of entries) {
      const resolved = real(seed)
      // A game.ts, view.ts, or --driver that is a link out of its folder would otherwise smuggle the whole target tree in as the game or driver.
      if (!within(root, resolved)) {
        throw new BuildError(`can't bundle ${quote(shown(seed))}, which is ${resolved.replaceAll(sep, '/')}: a game.ts, view.ts, or --driver must be a file in its own folder, not a link elsewhere`)
      }
      found.add(resolved)
    }
    return found
  }
  let seedFiles = collect(seeds)
  return {
    name: 'threejam-confine',
    setup(build) {
      if (refresh !== undefined) {
        build.onStart(() => {
          try {
            seedFiles = collect(refresh())
          } catch (error) {
            seedFiles = new Set()
            return { errors: [{ text: error instanceof Error ? error.message : String(error) }] }
          }
          return undefined
        })
      }
      build.onResolve({ filter: /.*/ }, async (args) => {
        if (args.pluginData === RESOLVING) return undefined
        if (args.kind === 'entry-point') return undefined
        if (args.path === NAME) return { path: engineFile('index') }
        const found = await build.resolve(args.path, { kind: args.kind, importer: args.importer, namespace: args.namespace, resolveDir: args.resolveDir, pluginData: RESOLVING })
        const role = importerRole(args.importer, roots, args.namespace)
        if (role === undefined) return { errors: [{ text: `can't bundle ${quote(args.path)}: its importer ${quote(args.importer)} isn't part of the game, its driver, or ThreeJam` }] }
        if (found.errors.length > 0) return { errors: found.errors.map((error) => ({ ...error, text: `${error.text}${threeHint(args.path, role)}` })) }
        const target = real(found.path)
        // Only the generated entry, which belongs to no folder, pulls in the game, view, and driver files directly.
        if (role === 'engine' && seedFiles.has(target)) return { path: found.path }
        // The metrics hold the real clock, which game code must not read.
        if (role !== 'engine' && INTERNAL_METRICS.test(basename(target)) && within(roots.engine, target)) {
          return { errors: [{ text: `can't bundle ${quote(args.path)}: only ThreeJam's engine imports its internal performance metrics` }] }
        }
        if (found.namespace !== 'file' || found.external || !allows(role, target, roots)) return { errors: [{ text: reason(args.path, target, role) }] }
        return { path: found.path }
      })
    },
  }
}

const INTERNAL_METRICS = /^(?:metrics(?:-output)?|benchmark)\.(?:ts|js)$/

function shown(file: string): string {
  const rest = relative(process.cwd(), file)
  return (isAbsolute(rest) ? file : rest).replaceAll(sep, '/')
}
