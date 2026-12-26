import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { exportGame } from '../src/export.ts'
import { buildPage, serve } from '../src/serve.ts'
import { openPage } from '../src/shot.ts'
import { CHROME, testChrome, type TestChrome } from './chrome.ts'
import { folder } from './games.ts'
import { GlbBuilder } from './models.ts'

let shared: Promise<TestChrome> | undefined
after(async () => {
  await (await shared?.catch(() => undefined))?.close()
})

function chrome(): Promise<TestChrome> {
  shared ??= testChrome()
  return shared
}

test('an exported page runs a game whose strings hold HTML script markers', { skip: !CHROME && 'needs Chrome' }, async () => {
  const dir = folder({
    'game.ts': `import { defineGame } from 'threejam'

export default defineGame({
  entities: { note: { value: '<!--<script>héllo</script>' } },
  update() {},
})
`,
  })
  const out = resolve(dir, 'out.html')
  await exportGame({ dir, out })
  const tab = await (await chrome()).browser.newPage()
  try {
    await tab.evaluateOnNewDocument(() => {
      document.addEventListener('DOMContentLoaded', () => {
        document.documentElement.dataset.ready = String(window.engine !== undefined && window.advanceTime !== undefined)
      })
    })
    await openPage(tab, pathToFileURL(out).href)
    await tab.waitForFunction('window.engine !== undefined', { timeout: 10_000 })
    const state = await tab.evaluate(() => window.engine.state())
    assert.equal(state[0].value, '<!--<script>héllo</script>')
    assert.equal(await tab.evaluate(() => document.documentElement.dataset.ready), 'true')
  } finally {
    await tab.close()
  }
})

test('models draw vertex colors and keep their material transparency as the entity fades', { skip: !CHROME && 'needs Chrome' }, async () => {
  const b = new GlbBuilder()
  const colored = b.quad(1, 0)
  const plain = b.quad(1, 0)
  const glass = b.quad(1, 1)
  const attributes = colored.attributes
  assert.ok(typeof attributes === 'object' && attributes !== null)
  Reflect.set(attributes, 'COLOR_0', b.floats([1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0], 'VEC3'))
  b.json.materials = [
    { pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1] }, extensions: { KHR_materials_unlit: {} } },
    { pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 0.5] }, alphaMode: 'BLEND', extensions: { KHR_materials_unlit: {} } },
  ]
  b.json.meshes = [{ primitives: [colored, plain, glass] }]
  b.json.nodes = [{ mesh: 0 }]
  b.json.scenes = [{ nodes: [0] }]
  const dir = folder({
    'game.ts': `import { defineGame } from 'threejam'

export default defineGame({
  entities: { model: { model: 'quad.glb' } },
  update(w, ctx) {
    w.model.opacity = ctx.tick === 1 ? 0.8 : 1
  },
})
`,
    'view.ts': `import type { ViewFrame } from 'threejam'

export function draw({ THREE, models }: ViewFrame): void {
  const found: unknown[] = []
  models.get('model')?.traverse((obj) => {
    if (obj instanceof THREE.Mesh && obj.material instanceof THREE.MeshBasicMaterial) {
      found.push({ colors: obj.material.vertexColors, opacity: obj.material.opacity, transparent: obj.material.transparent })
    }
  })
  document.body.dataset.materials = JSON.stringify(found)
}
`,
  })
  writeFileSync(join(dir, 'quad.glb'), b.build())
  const page = await buildPage({ dir, config: { mode: 'shot' } })
  const server = await serve({ page })
  const tab = await (await chrome()).browser.newPage()
  try {
    await openPage(tab, server.url)
    await tab.waitForFunction('window.engine !== undefined', { timeout: 10_000 })
    const read = async (tick: number): Promise<unknown> => {
      const text = await tab.evaluate((tick) => {
        window.engine.pause()
        if (tick === 0) window.engine.reset()
        else window.engine.advanceTo(tick)
        return document.body.dataset.materials ?? ''
      }, tick)
      return JSON.parse(text)
    }
    const materials = (opacity: number) => [
      { colors: true, opacity, transparent: opacity < 1 },
      { colors: false, opacity, transparent: opacity < 1 },
      { colors: false, opacity: 0.5 * opacity, transparent: true },
    ]
    assert.deepEqual(await read(0), materials(1))
    assert.deepEqual(await read(1), materials(0.8))
    assert.deepEqual(await read(2), materials(1))
  } finally {
    await tab.close()
    await server.close()
    await page.dispose()
  }
})
