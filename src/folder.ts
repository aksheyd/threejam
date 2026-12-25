// The image, sound, and model files in a game's folder.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isImageFile, isModelFile, isSoundFile } from './assets.ts'
import { modelInfoOf, type ModelInfo, type Models } from './glb.ts'

// Sorted, since folders list their files in a different order on each OS.
export function assetsIn(folder: string): string[] {
  const files = readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isFile() && (isImageFile(entry.name) || isSoundFile(entry.name) || isModelFile(entry.name)))
  return files.map((entry) => entry.name).sort()
}

// Parses GLB metadata for every model file in the game's folder; invalid files are skipped here so checkAssets reports them clearly.
export function modelsIn(folder: string, assets: readonly string[]): Models {
  const out: Record<string, ModelInfo> = {}
  for (const name of assets) {
    if (!isModelFile(name)) continue
    try {
      const bytes = readFileSync(join(folder, name))
      out[name] = modelInfoOf(name, bytes)
    } catch {
      // Invalid or unreadable GLB files are reported by checkAssets.
    }
  }
  return Object.freeze(out)
}

interface Cached {
  readonly stamp: string
  readonly assets: readonly string[]
  models: Models | undefined
}

const CACHE_FOLDERS = 64
const cache = new Map<string, Cached>()

// The folder's assets, and its models on demand, parsed again only when a file changes.
export function folderFiles(folder: string): { readonly assets: readonly string[]; readonly models: () => Models } {
  const assets = assetsIn(folder)
  const stamp = assets
    .map((name) => {
      const stat = statSync(join(folder, name), { throwIfNoEntry: false })
      return stat === undefined ? `${name}:-` : `${name}:${stat.mtimeMs}:${stat.size}`
    })
    .join('\n')
  let hit = cache.get(folder)
  if (hit === undefined || hit.stamp !== stamp) {
    hit = { stamp, assets: Object.freeze(assets), models: undefined }
    cache.delete(folder)
    cache.set(folder, hit)
    if (cache.size > CACHE_FOLDERS) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
  }
  const entry = hit
  return { assets: entry.assets, models: () => (entry.models ??= modelsIn(folder, entry.assets)) }
}
