import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseGlb } from '../src/glb.ts'
import { CHROME, withGamePage } from './chrome.ts'
import { folder } from './games.ts'
import { GlbBuilder } from './models.ts'

function morphed(nodeWeights?: number[]): Uint8Array {
  const b = new GlbBuilder()
  const quad = b.quad(1)
  const delta = b.floats(Array.from({ length: 6 }, () => [1, 2, 0]).flat(), 'VEC3')
  b.json.meshes = [{ primitives: [{ ...quad, targets: [{ POSITION: delta }] }], weights: [1] }]
  b.json.nodes = [{ mesh: 0, ...(nodeWeights === undefined ? {} : { weights: nodeWeights }) }]
  b.json.scenes = [{ nodes: [0] }]
  return b.build()
}

test('model bounds include the initial morph weights of the mesh or its node', () => {
  assert.deepEqual(parseGlb('a.glb', morphed()).info.bounds.min, { x: 0.5, y: 1.5, z: 0 })
  assert.deepEqual(parseGlb('a.glb', morphed()).info.bounds.max, { x: 1.5, y: 2.5, z: 0 })
  assert.deepEqual(parseGlb('a.glb', morphed([0])).info.bounds.min, { x: -0.5, y: -0.5, z: 0 })
  assert.deepEqual(parseGlb('a.glb', morphed([-1])).info.bounds.max, { x: -0.5, y: -1.5, z: 0 })
})

test('switching an entity to another model disposes the previous instance materials', { skip: !CHROME && 'needs Chrome' }, async () => {
  const dir = folder({
    'game.ts': `import { defineGame } from 'threejam'
export default defineGame({
  entities: { model: { model: 'a.glb' } },
  update(w, ctx) {
    w.model.model = ctx.tick % 2 === 1 ? 'b.glb' : 'a.glb'
  },
})
`,
    'view.ts': `import type { ViewFrame } from 'threejam'
const seen = new Set<unknown>()
let disposed = 0
export function draw({ THREE, models }: ViewFrame): void {
  models.get('model')?.traverse((obj) => {
    if (obj instanceof THREE.Mesh && !Array.isArray(obj.material) && !seen.has(obj.material)) {
      seen.add(obj.material)
      obj.material.addEventListener('dispose', () => { disposed++ })
    }
  })
  document.body.dataset.materials = JSON.stringify({ seen: seen.size, disposed })
}
`,
  })
  writeFileSync(join(dir, 'a.glb'), morphed())
  writeFileSync(join(dir, 'b.glb'), morphed([0]))
  await withGamePage(dir, async (tab) => {
    const result = await tab.evaluate(() => {
      window.engine.pause()
      window.engine.reset()
      for (let tick = 1; tick <= 3; tick++) window.engine.advanceTo(tick)
      return JSON.parse(document.body.dataset.materials ?? '{}') as unknown
    })
    assert.deepEqual(result, { seen: 4, disposed: 3 })
  })
})
