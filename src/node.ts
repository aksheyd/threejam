// The engine's Node entry: games run here read their GLB models from their folder, as `threejam sim` does.
import { existsSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as engine from './engine.ts'
import { UsageError, show } from './errors.ts'
import { folderFiles } from './folder.ts'
import { defineGame as defineGameBase, isGroup, type Entities, type Game } from './types.ts'

export * from './index.ts'

const FOLDER = Symbol.for('threejam.folder')
const FOLDERS = new WeakMap<object, string>()

interface CallSite {
  getFileName(): string | null | undefined
}

// The folder of the file that called defineGame, from the first stack frame outside this module.
function callerFolder(skip: (...args: never[]) => unknown): string | undefined {
  const prepare = Error.prepareStackTrace
  const limit = Error.stackTraceLimit
  const holder: { stack?: unknown } = {}
  try {
    Error.prepareStackTrace = (_, sites) => sites
    if (limit < 1) Error.stackTraceLimit = 1
    Error.captureStackTrace(holder, skip)
    const sites = holder.stack
    if (!Array.isArray(sites) || sites.length === 0) return undefined
    const file = (sites[0] as CallSite).getFileName()
    if (typeof file !== 'string' || file === '') return undefined
    if (file.startsWith('file:')) return dirname(fileURLToPath(file))
    if (file.startsWith('node:') || file.startsWith('<')) return undefined
    return dirname(resolve(file))
  } catch {
    return undefined
  } finally {
    try {
      Error.prepareStackTrace = prepare
      Error.stackTraceLimit = limit
    } catch {
      // A read-only Error object keeps what it has.
    }
  }
}

export function defineGame<E extends Entities>(game: Game<E>): Game<E> {
  const folder = callerFolder(defineGame)
  if (folder !== undefined && typeof game === 'object' && game !== null) {
    // An enumerable symbol survives { ...game }.
    if (Object.isExtensible(game)) Object.defineProperty(game, FOLDER, { value: folder, enumerable: true, configurable: true })
    FOLDERS.set(game, folder)
    for (const fn of [game.start, game.update]) if (typeof fn === 'function' && !FOLDERS.has(fn)) FOLDERS.set(fn, folder)
  }
  return defineGameBase(game)
}

function folderOf(game: Game): string | undefined {
  if (typeof game !== 'object' || game === null) return undefined
  const marked = (game as { readonly [FOLDER]?: unknown })[FOLDER]
  if (typeof marked === 'string') return marked
  const known = FOLDERS.get(game)
  if (known !== undefined) return known
  for (const fn of [game.update, game.start]) {
    const of = typeof fn === 'function' ? FOLDERS.get(fn) : undefined
    if (of !== undefined) return of
  }
  return undefined
}

function usable(folder: string | undefined): string | undefined {
  if (folder === undefined) return undefined
  return existsSync(folder) && statSync(folder).isDirectory() ? folder : undefined
}

// Whether a game's physics may read a model's bounds.
function needsModels(game: Game): boolean {
  const check = (init: unknown): boolean => {
    if (typeof init !== 'object' || init === null) return false
    const e = init as Record<string, unknown>
    if (!('model' in e)) return false
    if (!('rigidbody' in e) && !('collider' in e)) return false
    return e.colliderSize === undefined || e.colliderSize === null
  }
  for (const value of Object.values(game.entities)) {
    if (!isGroup(value)) {
      if (check(value)) return true
    } else if ('members' in value) {
      if (value.members.some(check)) return true
    } else if (value.rows.some((row) => row.some(check))) return true
  }
  return false
}

function hasModels(game: Game): boolean {
  const visit = (init: unknown): boolean => {
    if (typeof init !== 'object' || init === null) return false
    const e = init as Record<string, unknown>
    if ('model' in e) return true
    const parts = e.parts
    if (Array.isArray(parts)) return parts.some(visit)
    if (typeof parts === 'object' && parts !== null) return Object.values(parts).some(visit)
    return false
  }
  for (const value of Object.values(game.entities)) {
    if (!isGroup(value)) {
      if (visit(value)) return true
    } else if ('members' in value) {
      if (value.members.some(visit)) return true
    } else if (value.rows.some((row) => row.some(visit))) return true
  }
  return false
}

const MISSING = "this game's physics reads its GLB models, and no folder was found for them; pass { models } or { folder }, or call defineGame from the game's file"

function withFolder<E extends Entities, O extends engine.SessionOptions>(game: Game<E>, options: O): O & { readonly [engine.MODELS_MISSING]?: string } {
  let folder: string | undefined
  if (options.folder !== undefined) {
    if (typeof options.folder !== 'string' || usable(resolve(options.folder)) === undefined) throw new UsageError(`folder ${show(options.folder)} isn't a folder`)
    folder = resolve(options.folder)
  } else {
    folder = usable(folderOf(game as Game))
  }
  if (folder !== undefined) {
    if (options.models !== undefined && options.assets !== undefined) return options
    const files = folderFiles(folder)
    if (options.models === undefined) files.check()
    return {
      ...options,
      assets: options.assets ?? files.assets,
      models: options.models ?? files.models(),
    }
  }
  if (options.models !== undefined) return options
  if (needsModels(game as Game)) throw new UsageError(MISSING)
  if (hasModels(game as Game)) return { ...options, [engine.MODELS_MISSING]: MISSING }
  return options
}

export class Session<E extends Entities = Entities> extends engine.Session<E> {
  constructor(game: Game<E>, options: engine.SessionOptions = {}) {
    super(game, withFolder(game, options))
  }
}

export function simulate<E extends Entities>(game: Game<E>, options: engine.SimOptions<E>): engine.SimResult<E> {
  return engine.simulate(game, withFolder(game, options))
}
