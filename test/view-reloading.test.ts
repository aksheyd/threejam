import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { BUNDLE_FLOOR, setBundleFloor } from '../src/load.ts'
import { buildPage } from '../src/serve.ts'
import { folder } from './games.ts'

async function until(what: string, check: () => boolean): Promise<void> {
  for (const deadline = Date.now() + 10_000; !check(); await new Promise((wait) => setTimeout(wait, 30))) {
    if (Date.now() > deadline) throw new Error(`gave up waiting for ${what}`)
  }
}

test('a watched page adds and removes view.ts as the file is created and deleted', async () => {
  const dir = resolve(folder({ 'game.ts': `import { defineGame } from 'threejam'\nexport default defineGame({ entities: {}, update() {} })\n` }))
  const outside = resolve(folder({ 'view.ts': `console.log('outside-view-marker')\n` }))
  const errors: string[][] = []
  const page = await buildPage({ dir, config: { mode: 'run', seed: 0, token: 'test' }, onRebuild: (found) => errors.push(found) })
  const text = () => new TextDecoder().decode(page.bundle)
  try {
    assert.equal(text().includes('added-view-marker'), false)
    writeFileSync(join(dir, 'view.ts'), `export function init(): void { console.log('added-view-marker') }\n`)
    await until('the added view', () => text().includes('added-view-marker'))

    rmSync(join(dir, 'view.ts'))
    await until('the removed view', () => !text().includes('added-view-marker'))

    if (process.platform !== 'win32') {
      symlinkSync(join(outside, 'view.ts'), join(dir, 'view.ts'))
      await until('the refused view', () => errors.some((found) => found.length > 0))
      assert.equal(text().includes('outside-view-marker'), false)
      assert.match(errors.flat().join('\n'), /must be a file in its own folder/)
    }
  } finally {
    await page.dispose()
  }
})

test('a watched rebuild that waits on a FIFO times out, and a later save reloads the page', { skip: process.platform === 'win32' && 'FIFOs are for macOS and Linux' }, async () => {
  const source = (extra: string) => `${extra}\nimport { defineGame } from 'threejam'\nexport default defineGame({ entities: {}, update() {} })\n`
  const dir = resolve(folder({ 'game.ts': source('') }))
  setBundleFloor(1)
  const errors: string[][] = []
  try {
    const page = await buildPage({ dir, config: { mode: 'run', seed: 0, token: 'test' }, timeout: 1, onRebuild: (found) => errors.push(found) })
    try {
      assert.equal(spawnSync('mkfifo', [join(dir, 'stall.ts')]).status, 0)
      writeFileSync(join(dir, 'game.ts'), source("import './stall.ts'"))
      await until('the rebuild to time out', () => errors.some((found) => found.some((error) => error.includes('time limit'))))
      assert.match(page.index, /time limit/)
      setBundleFloor(BUNDLE_FLOOR)
      rmSync(join(dir, 'stall.ts'))
      writeFileSync(join(dir, 'game.ts'), source("console.log('recovered-marker')"))
      await until('the fixed game', () => new TextDecoder().decode(page.bundle).includes('recovered-marker'))
      assert.doesNotMatch(page.index, /time limit/)
    } finally {
      await page.dispose()
    }
  } finally {
    setBundleFloor(BUNDLE_FLOOR)
  }
})
