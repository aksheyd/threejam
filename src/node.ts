// The engine's Node entry: games run here read their GLB models from their folder, as `threejam sim` does.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isModelFile, type AmbiguousAssets } from './assets.ts'
import * as engine from './engine.ts'
import { UsageError, show } from './errors.ts'
import { assetsIn, folderFiles } from './folder.ts'
import { defineGame as defineGameBase, isGroup, type Entities, type Game } from './types.ts'

export * from './index.ts'

const FOLDER = Symbol.for('threejam.folder')
const FOLDERS = new WeakMap<object, string>()
// Callbacks that games in different folders share name no single folder.
const SHARED = new WeakMap<object, Set<string>>()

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
    for (const fn of [game.start, game.update]) {
      if (typeof fn !== 'function') continue
      const known = FOLDERS.get(fn)
      if (known === undefined) FOLDERS.set(fn, folder)
      else if (known !== folder) {
        const folders = SHARED.get(fn) ?? new Set([known])
        folders.add(folder)
        SHARED.set(fn, folders)
      }
    }
  }
  return defineGameBase(game)
}

interface Ambiguous {
  readonly first: string
  readonly folders: readonly string[]
}

function folderOf(game: Game): string | Ambiguous | undefined {
  if (typeof game !== 'object' || game === null) return undefined
  const marked = (game as { readonly [FOLDER]?: unknown })[FOLDER]
  if (typeof marked === 'string') return marked
  const known = FOLDERS.get(game)
  if (known !== undefined) return known
  const folders = new Set<string>()
  for (const fn of [game.update, game.start]) {
    if (typeof fn !== 'function') continue
    const of = FOLDERS.get(fn)
    if (of === undefined) continue
    folders.add(of)
    for (const other of SHARED.get(fn) ?? []) folders.add(other)
  }
  const [first] = folders
  if (first === undefined) return undefined
  return folders.size === 1 ? first : { first, folders: [...folders] }
}

// Folders whose files give the session the same assets and models need no choice between them.
function sameFiles(folders: readonly string[], options: engine.SessionOptions): boolean {
  try {
    const [first, ...rest] = folders
    if (first === undefined || usable(first) === undefined) return false
    const names = assetsIn(first)
    const models = names.filter(isModelFile)
    for (const other of rest) {
      if (usable(other) === undefined) return false
      const there = assetsIn(other)
      if (options.assets === undefined && (names.length !== there.length || names.some((name, i) => name !== there[i]))) return false
      if (options.models === undefined) {
        const otherModels = there.filter(isModelFile)
        if (models.length !== otherModels.length || models.some((name, i) => name !== otherModels[i])) return false
        for (const name of models) {
          if (!readFileSync(join(first, name)).equals(readFileSync(join(other, name)))) return false
        }
      }
    }
    return true
  } catch {
    return false
  }
}

function usable(folder: string | undefined): string | undefined {
  if (folder === undefined) return undefined
  return existsSync(folder) && statSync(folder).isDirectory() ? folder : undefined
}

// Every entity a game declares, in groups and grids too.
function* declared(game: Game): Generator<Record<string, unknown>> {
  for (const value of Object.values(game.entities)) {
    if (!isGroup(value)) {
      if (isRecord(value)) yield value
    } else if ('members' in value) {
      for (const member of value.members) if (isRecord(member)) yield member
    } else {
      for (const row of value.rows) for (const member of row) if (isRecord(member)) yield member
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

// Whether a game's physics may read a model's bounds.
function needsModels(game: Game): boolean {
  for (const e of declared(game)) {
    if ('model' in e && ('rigidbody' in e || 'collider' in e) && (e.colliderSize === undefined || e.colliderSize === null)) return true
  }
  return false
}

function hasModels(game: Game): boolean {
  const visit = (value: unknown): boolean => {
    if (!isRecord(value)) return false
    if ('model' in value) return true
    const parts = value.parts
    if (Array.isArray(parts)) return parts.some(visit)
    return isRecord(parts) && Object.values(parts).some(visit)
  }
  for (const e of declared(game)) if (visit(e)) return true
  return false
}

const MISSING = "this game's physics reads its GLB models, and no folder was found for them; pass { models } or { folder }, or call defineGame from the game's file"

const AMBIGUOUS_FOLDER = "this game's callbacks are used by games in different folders, so its files have no single folder; pass { folder }, or { models } and { assets }"

function withFolder<E extends Entities, O extends engine.SessionOptions>(game: Game<E>, options: O): O & { readonly [engine.MODELS_MISSING]?: string; readonly [engine.FOLDER_AMBIGUOUS]?: AmbiguousAssets } {
  let folder: string | undefined
  if (options.folder !== undefined) {
    if (typeof options.folder !== 'string' || usable(resolve(options.folder)) === undefined) throw new UsageError(`folder ${show(options.folder)} isn't a folder`)
    folder = resolve(options.folder)
  } else {
    const found = folderOf(game as Game)
    if (typeof found === 'object') {
      if (options.models !== undefined && options.assets !== undefined) return options
      if (!sameFiles(found.folders, options)) {
        return {
          ...options,
          [engine.FOLDER_AMBIGUOUS]: {
            ...(options.assets === undefined ? { assets: AMBIGUOUS_FOLDER } : {}),
            ...(options.models === undefined ? { models: AMBIGUOUS_FOLDER } : {}),
          },
        }
      }
      folder = usable(found.first)
    } else folder = usable(found)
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
