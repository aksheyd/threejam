import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { CHROME, withGamePage } from './chrome.ts'
import { folder } from './games.ts'
import { GlbBuilder } from './models.ts'

test('skinned points and lines follow the bones of their own model instance', { skip: !CHROME && 'needs Chrome' }, async () => {
  const b = new GlbBuilder()
  b.json.materials = [{ pbrMetallicRoughness: { baseColorFactor: [1, 1, 0, 1] }, extensions: { KHR_materials_unlit: {} } }]
  const position = b.floats([-0.4, 0, 0, 0.4, 0, 0], 'VEC3')
  const joints = b.bytes([0, 0, 0, 0, 0, 0, 0, 0], 5121, 'VEC4')
  const weights = b.floats([1, 0, 0, 0, 1, 0, 0, 0], 'VEC4')
  const morph = b.floats([0, 0.2, 0, 0, 0.2, 0], 'VEC3')
  const attributes = { POSITION: position, JOINTS_0: joints, WEIGHTS_0: weights }
  b.json.meshes = [{ primitives: [0, 1, 2, 3].map((mode) => ({ attributes, mode, material: 0, targets: [{ POSITION: morph }] })), weights: [1] }]
  b.json.nodes = [{}, { mesh: 0, skin: 0, translation: [10, 10, 10] }]
  b.json.skins = [{ joints: [0] }]
  b.json.scenes = [{ nodes: [0, 1] }]
  b.json.animations = [{ name: 'move', samplers: [{ input: b.floats([0, 1], 'SCALAR'), output: b.floats([0, 0, 0, 0.5, 0, 0], 'VEC3') }], channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }] }]
  const dir = folder({
    'game.ts': `import { defineGame } from 'threejam'
export default defineGame({
  entities: {
    a: { model: 'a.glb', x: -1, animation: 'move', animTime: 0, animSpeed: 0 },
    b: { model: 'a.glb', x: 1, animation: 'move', animTime: 0.5, animSpeed: 0, angle: 0.5 },
  },
  update(w, ctx) {
    if (ctx.tick === 2) w.a.model = 'b.glb'
  },
})
`,
    'view.ts': `import type { ViewFrame } from 'threejam'
let disposed = 0
export function draw({ THREE, models }: ViewFrame): void {
  const out: Record<string, unknown> = {}
  for (const [name, root] of models) {
    const list: unknown[] = []
    root.traverse((obj) => {
      if (!(obj instanceof THREE.Line || obj instanceof THREE.Points)) return
      const geometry = obj.geometry as InstanceType<typeof THREE.BufferGeometry>
      if (geometry.userData.watched !== true) {
        geometry.userData.watched = true
        geometry.addEventListener('dispose', () => { disposed++ })
      }
      list.push({ type: obj.type, positions: Array.from(geometry.getAttribute('position').array, (v) => Number(v.toFixed(3))) })
    })
    out[name] = list
  }
  out.disposed = disposed
  document.body.dataset.primitives = JSON.stringify(out)
}
`,
  })
  writeFileSync(join(dir, 'a.glb'), b.build())
  writeFileSync(join(dir, 'b.glb'), b.build())
  await withGamePage(dir, async (tab) => {
    const result = await tab.evaluate(() => {
      window.engine.pause()
      window.engine.reset()
      window.engine.advanceTo(1)
      const first = JSON.parse(document.body.dataset.primitives ?? '{}') as unknown
      const canvas = document.querySelector('canvas')
      if (!canvas) throw new Error('the page has no canvas to read')
      const copy = document.createElement('canvas')
      copy.width = canvas.width
      copy.height = canvas.height
      const context = copy.getContext('2d')
      if (!context) throw new Error('the page has no 2d canvas')
      context.drawImage(canvas, 0, 0)
      const pixels = context.getImageData(0, 0, copy.width, copy.height).data
      let yellow = 0
      for (let i = 0; i < pixels.length; i += 4) if (pixels[i] > 150 && pixels[i + 1] > 150 && pixels[i + 2] < 100) yellow++
      window.engine.advanceTo(2)
      return { first, yellow, last: JSON.parse(document.body.dataset.primitives ?? '{}') as unknown }
    })
    const expected = (shift: number) => ['Points', 'LineSegments', 'LineLoop', 'Line'].map((type) => ({
      type,
      positions: [-0.4 + shift, 0.2, 0, 0.4 + shift, 0.2, 0].map((v) => Number(v.toFixed(3))),
    }))
    assert.deepEqual(result.first, { a: expected(0), b: expected(0.25), disposed: 0 })
    assert.ok(result.yellow > 40, `drew ${result.yellow} yellow pixels`)
    assert.deepEqual(result.last, { a: expected(0), b: expected(0.25), disposed: 4 })
  })
})
