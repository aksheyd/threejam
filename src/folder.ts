// The image, sound, and model files in a game's folder.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isImageFile, isModelFile, isSoundFile } from './assets.ts'
import { GameError, IoError, show } from './errors.ts'
import { glbProblem, modelInfoOf, type ModelInfo, type Models } from './glb.ts'

// Sorted, since folders list their files in a different order on each OS.
export function assetsIn(folder: string): string[] {
  const files = readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isFile() && (isImageFile(entry.name) || isSoundFile(entry.name) || isModelFile(entry.name)))
  return files.map((entry) => entry.name).sort()
}

// Parses GLB metadata for every model file in the game's folder; with strict, a broken model fails as check reports it.
export function modelsIn(folder: string, assets: readonly string[], strict = false): Models {
  const out: Record<string, ModelInfo> = {}
  const problems: string[] = []
  for (const name of assets) {
    if (!isModelFile(name)) continue
    if (strict) {
      let bytes: Buffer
      try {
        bytes = readFileSync(join(folder, name))
      } catch (error) {
        throw new IoError(`couldn't read model ${show(name)} in the game's folder: ${error instanceof Error ? error.message : String(error)}`)
      }
      try {
        out[name] = modelInfoOf(name, bytes)
      } catch (error) {
        problems.push(error instanceof Error ? error.message : String(error))
      }
      continue
    }
    try {
      const bytes = readFileSync(join(folder, name))
      out[name] = modelInfoOf(name, bytes)
    } catch {
      // Invalid or unreadable GLB files are reported by checkAssets.
    }
  }
  if (problems.length > 0) throw new GameError(problems.join('; '))
  return Object.freeze(out)
}

interface Cached {
  readonly stamp: string
  readonly assets: readonly string[]
  models: Models | undefined
  checked: boolean
}

// Fails on a GLB in the folder that sim would refuse.
function checkModels(folder: string, assets: readonly string[]): void {
  const problems: string[] = []
  for (const name of assets) {
    if (!isModelFile(name)) continue
    let bytes: Buffer
    try {
      bytes = readFileSync(join(folder, name))
    } catch (error) {
      throw new IoError(`couldn't read model ${show(name)} in the game's folder: ${error instanceof Error ? error.message : String(error)}`)
    }
    const problem = glbProblem(name, bytes)
    if (problem !== undefined) problems.push(problem)
  }
  if (problems.length > 0) throw new GameError(problems.join('; '))
}

const CACHE_FOLDERS = 64
const cache = new Map<string, Cached>()

// The folder's assets, and its models on demand, parsed again only when a file changes.
export function folderFiles(folder: string): { readonly assets: readonly string[]; readonly models: () => Models; readonly check: () => void } {
  const assets = assetsIn(folder)
  const stamp = assets
    .map((name) => {
      const stat = statSync(join(folder, name), { throwIfNoEntry: false })
      return stat === undefined ? `${name}:-` : `${name}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}:${stat.size}`
    })
    .join('\n')
  let hit = cache.get(folder)
  if (hit === undefined || hit.stamp !== stamp) {
    hit = { stamp, assets: Object.freeze(assets), models: undefined, checked: false }
    cache.delete(folder)
    cache.set(folder, hit)
    if (cache.size > CACHE_FOLDERS) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
  }
  const entry = hit
  return {
    assets: entry.assets,
    models: () => (entry.models ??= modelsIn(folder, entry.assets)),
    check: () => {
      if (entry.checked) return
      checkModels(folder, entry.assets)
      entry.checked = true
    },
  }
}
