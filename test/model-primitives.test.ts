import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { CHROME, withGamePage } from './chrome.ts'
import { folder } from './games.ts'
import { GlbBuilder } from './models.ts'

function model(mode: number, indexed: boolean): Uint8Array {
  const b = new GlbBuilder()
  const points = mode === 6 ? [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0] : [-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0]
  const position = b.floats(indexed ? [9, 9, 9, ...points] : points, 'VEC3')
  const indices = indexed ? b.bytes([1, 2, 3, 4], 5121, 'SCALAR') : undefined
  b.json.meshes = [{ primitives: [{ attributes: { POSITION: position }, mode, ...(indices === undefined ? {} : { indices }) }] }]
  b.json.nodes = [{ mesh: 0 }]
  b.json.scenes = [{ nodes: [0] }]
  return b.build()
}

test('GLB triangle strips and fans draw two triangles facing the same way', { skip: !CHROME && 'needs Chrome' }, async () => {
  const dir = folder({
    'game.ts': `import { defineGame } from 'threejam'
export default defineGame({
  entities: { a: { model: 'a.glb' }, b: { model: 'b.glb' }, c: { model: 'c.glb' }, d: { model: 'd.glb' } },
  update() {},
})
`,
    'view.ts': `import type { ViewFrame } from 'threejam'
export function draw({ THREE, models }: ViewFrame): void {
  const out: Record<string, unknown> = {}
  for (const [name, root] of models) {
    root.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return
      const geometry = obj.geometry as InstanceType<typeof THREE.BufferGeometry>
      const index = geometry.getIndex()
      const normal = geometry.getAttribute('normal')
      out[name] = {
        indices: index === null ? [] : Array.from(index.array),
        normals: Array.from({ length: normal.count }, (_, i) => normal.getZ(i)),
      }
    })
  }
  document.body.dataset.geometry = JSON.stringify(out)
}
`,
  })
  writeFileSync(join(dir, 'a.glb'), model(5, false))
  writeFileSync(join(dir, 'b.glb'), model(5, true))
  writeFileSync(join(dir, 'c.glb'), model(6, false))
  writeFileSync(join(dir, 'd.glb'), model(6, true))
  await withGamePage(dir, async (tab) => {
    const result = await tab.evaluate(() => {
      window.engine.pause()
      window.engine.reset()
      window.engine.advanceTo(1)
      return JSON.parse(document.body.dataset.geometry ?? '{}') as Record<string, { indices: number[]; normals: number[] }>
    })
    assert.deepEqual(result.a.indices, [0, 1, 2, 2, 1, 3])
    assert.deepEqual(result.b.indices, [1, 2, 3, 3, 2, 4])
    assert.deepEqual(result.c.indices, [0, 1, 2, 0, 2, 3])
    assert.deepEqual(result.d.indices, [1, 2, 3, 1, 3, 4])
    for (const name of ['a', 'c']) assert.deepEqual(result[name].normals, [1, 1, 1, 1], name)
    for (const name of ['b', 'd']) assert.deepEqual(result[name].normals.slice(1), [1, 1, 1, 1], name)
  })
})
