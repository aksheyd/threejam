import { readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import * as esbuild from 'esbuild'
import { isModelFile, mediaType } from './assets.ts'
import { refuseStoppedWrite } from './cancellation.ts'
import { real } from './confine.ts'
import { reasonOf } from './fs-errors.ts'
import { engineFile } from './package.ts'
import { BuildError, IoError, UsageError, quote, show } from './errors.ts'
import { gameFiles } from './load.ts'
import { metrics } from './metrics.ts'
import { makeFolder, saveFile } from './output.ts'
import { bundlePageWith, formatMessage, html, pageBuild } from './serve.ts'

export interface Exported {
  readonly file: string
  readonly bytes: number
}

// Checked before anything runs, as shot checks its -o.
export function exportPath(out: string): string {
  if (!/\.html?$/i.test(out)) throw new UsageError(`-o ${quote(out)} should be an .html file, like pong.html`)
  return out
}

// A script the page loads from the network, like the widget a game jam requires on every entry, which a page served over https can load only over https too.
export function scriptAddress(value: string): string {
  const url = URL.parse(value)
  if (url?.protocol !== 'https:') throw new UsageError(`--script ${quote(value)} should be the https:// address of a script, like https://jam.pieter.com/2026/widget.js`)
  return url.href
}

// One HTML file that plays the game from disk: the page code, Three.js, the game, its view, and its images and sounds as data URLs, and nothing it loads from the network but the scripts it's given.
export async function exportGame({ dir, out, seed, scripts = [], timeout }: { dir: string; out: string; seed?: number; scripts?: readonly string[]; timeout?: number }): Promise<Exported> {
  exportPath(out)
  const sources = scripts.map(scriptAddress)
  const files = gameFiles(dir)
  let unread: IoError | undefined
  const address = (name: string): string => {
    try {
      return dataUrl(join(files.folder, name))
    } catch (error) {
      if (error instanceof IoError) unread ??= error
      throw error
    }
  }
  const collector = metrics.collector
  let withoutModels = !files.assets.some(isModelFile)
  let sawModel = false
  const bundle = async () => {
    const build = () => {
      const page = pageBuild({ files, address: (name) => {
        if (isModelFile(name)) sawModel = true
        return address(name)
      } })
      return bundlePageWith({
        ...page,
        minify: true,
        write: false,
        define: { THREEJAM_INCLUDE_METRICS: 'false', THREEJAM_EXPORT: 'true' },
        plugins: [...page.plugins, withoutDevelopment(withoutModels)],
      }, timeout)
    }
    let result = await build()
    // A model saved while the page was being bundled still needs the model renderer.
    if (withoutModels && sawModel && !(result instanceof Error)) {
      withoutModels = false
      result = await build()
    }
    if (unread !== undefined) throw unread
    if (result instanceof Error) throw new BuildError(result.errors.map(formatMessage).join('; '))
    return result
  }
  const built = collector === undefined ? await bundle() : await collector.measureAsync('bundling', bundle)
  const page = html({ title: basename(files.folder), config: { mode: 'export', seed }, script: { kind: 'inline', code: built.outputFiles[0].text }, scripts: sources })
  refuseStoppedWrite()
  makeFolder(dirname(resolve(out)))
  saveFile(out, page)
  return { file: out, bytes: Buffer.byteLength(page) }
}

// The import rule still resolves every import first, so a game can't import the metrics module.
const withoutDevelopment = (withoutModels: boolean): esbuild.Plugin => ({
  name: 'threejam-export',
  setup(build) {
    const stubs = new Map<string, string>([
      [real(engineFile('metrics')), "export const metrics = { collector: undefined }\nexport function startMetrics() { throw new Error('exported games have no performance metrics') }\n"],
      [real(engineFile(join('browser', 'playtest'))), 'export class Recorder {}\n'],
    ])
    if (withoutModels) {
      stubs.set(real(engineFile(join('browser', 'models'))), `import * as THREE from 'three'
export async function loadModels() { return new Map() }
export function cloneModel() { throw new Error('the page has no models') }
export function isModelObject(obj) { return obj instanceof THREE.Mesh || obj instanceof THREE.Line || obj instanceof THREE.Points }
export function disposePrimitiveSkin() {}
export function updatePrimitiveSkins() {}
`)
    }
    build.onLoad({ filter: /(?:metrics|playtest|models)\.(?:ts|js)$/, namespace: 'file' }, (args) => {
      const contents = stubs.get(real(args.path))
      return contents === undefined ? undefined : { contents, loader: 'js', resolveDir: dirname(args.path) }
    })
  },
})

function dataUrl(path: string): string {
  const type = mediaType(path)
  if (type === undefined) throw new UsageError(`${path} isn't an image or sound file`)
  try {
    return `data:${type};base64,${readFileSync(path).toString('base64')}`
  } catch (error) {
    throw new IoError(`couldn't read ${show(basename(path))} in the game's folder: ${reasonOf(error)}`)
  }
}
