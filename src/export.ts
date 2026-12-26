import { readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import * as esbuild from 'esbuild'
import { mediaType } from './assets.ts'
import { refuseStoppedWrite } from './cancellation.ts'
import { real } from './confine.ts'
import { reasonOf } from './fs-errors.ts'
import { engineFile } from './package.ts'
import { BuildError, IoError, UsageError, quote, show } from './errors.ts'
import { bundleWithin, gameFiles, timeLimit } from './load.ts'
import { metrics } from './metrics.ts'
import { makeFolder, saveFile } from './output.ts'
import { formatMessage, html, pageBuild } from './serve.ts'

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
  const bundle = async () => {
    const page = pageBuild({ files, address })
    const build = esbuild.build({
      ...page,
      minify: true,
      write: false,
      define: { THREEJAM_INCLUDE_METRICS: 'false' },
      plugins: [...page.plugins, withoutMetrics],
    }).catch((failure: esbuild.BuildFailure) => failure)
    const result = await bundleWithin(build, timeLimit(timeout))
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
const withoutMetrics: esbuild.Plugin = {
  name: 'threejam-without-metrics',
  setup(build) {
    const target = real(engineFile('metrics'))
    build.onLoad({ filter: /metrics\.(?:ts|js)$/, namespace: 'file' }, (args) => {
      if (real(args.path) !== target) return undefined
      return {
        contents: "export const metrics = { collector: undefined }\nexport function startMetrics() { throw new Error('exported games have no performance metrics') }\n",
        loader: 'js',
      }
    })
  },
}

function dataUrl(path: string): string {
  const type = mediaType(path)
  if (type === undefined) throw new UsageError(`${path} isn't an image or sound file`)
  try {
    return `data:${type};base64,${readFileSync(path).toString('base64')}`
  } catch (error) {
    throw new IoError(`couldn't read ${show(basename(path))} in the game's folder: ${reasonOf(error)}`)
  }
}
