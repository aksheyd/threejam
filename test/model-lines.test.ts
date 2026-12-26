import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { CHROME, withGamePage } from './chrome.ts'
import { folder } from './games.ts'
import { GlbBuilder } from './models.ts'

test('GLB points and lines use their own objects, and nodes share the geometry of one mesh', { skip: !CHROME && 'needs Chrome' }, async () => {
  const b = new GlbBuilder()
  const position = b.floats([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 'VEC3')
  const morph = b.floats([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 'VEC3')
  b.json.materials = [{ pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 0.5] }, alphaMode: 'BLEND' }]
  b.json.meshes = [{ primitives: [0, 1, 2, 3, 4].map((mode) => ({ attributes: { POSITION: position }, mode, material: 0, targets: [{ POSITION: morph }] })) }]
  b.json.nodes = [{ mesh: 0, weights: [0.25] }, { mesh: 0, weights: [0.75] }]
  b.json.scenes = [{ nodes: [0, 1] }]
  const dir = folder({
    'game.ts': `import { defineGame } from 'threejam'
export default defineGame({
  entities: { a: { model: 'a.glb', color: '#ffffff', opacity: 0.5 }, b: { model: 'a.glb', color: '#00ff00' } },
  update() {},
})
`,
    'view.ts': `import type { ViewFrame } from 'threejam'
export function draw({ THREE, models }: ViewFrame): void {
  const out: Record<string, unknown> = {}
  const geometries: unknown[] = []
  for (const [name, root] of models) {
    const list: unknown[] = []
    root.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh || obj instanceof THREE.Line || obj instanceof THREE.Points)) return
      const material = obj.material as InstanceType<typeof THREE.LineBasicMaterial>
      let geometry = geometries.indexOf(obj.geometry)
      if (geometry < 0) geometry = geometries.push(obj.geometry) - 1
      list.push({ type: obj.type, material: material.type, color: material.color.getHexString(), opacity: material.opacity, geometry, weights: obj.morphTargetInfluences })
    })
    out[name] = list
  }
  document.body.dataset.primitives = JSON.stringify(out)
  // Changing one copy's morph weights leaves every other copy as it was.
  const objects: InstanceType<typeof THREE.Mesh | typeof THREE.Line | typeof THREE.Points>[] = []
  for (const root of models.values()) root.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.Line || obj instanceof THREE.Points) objects.push(obj)
  })
  const shared: number[] = []
  for (const [i, obj] of objects.entries()) {
    const weights = obj.morphTargetInfluences
    if (weights === undefined) continue
    const before = objects.map((other) => other.morphTargetInfluences?.[0])
    weights[0] = 9
    if (objects.some((other, j) => j !== i && other.morphTargetInfluences?.[0] !== before[j])) shared.push(i)
    weights[0] = before[i] ?? 0
  }
  document.body.dataset.shared = JSON.stringify(shared)
}
`,
  })
  writeFileSync(join(dir, 'a.glb'), b.build())
  await withGamePage(dir, async (tab) => {
    const result = await tab.evaluate(() => {
      window.engine.pause()
      window.engine.reset()
      window.engine.advanceTo(1)
      return JSON.parse(document.body.dataset.primitives ?? '{}') as Record<string, { type: string; material: string; color: string; opacity: number; geometry: number; weights: number[] }[]>
    })
    const types = ['Points', 'LineSegments', 'LineLoop', 'Line', 'Mesh']
    const materials = ['PointsMaterial', 'LineBasicMaterial', 'LineBasicMaterial', 'LineBasicMaterial', 'MeshStandardMaterial']
    for (const name of ['a', 'b']) {
      assert.equal(result[name].length, 10)
      for (const [i, item] of result[name].entries()) {
        assert.equal(item.type, types[i % 5])
        assert.equal(item.material, materials[i % 5])
        assert.equal(item.geometry, result.a[i % 5].geometry)
        assert.deepEqual(item.weights, [i < 5 ? 0.25 : 0.75])
        assert.equal(item.color, name === 'a' ? 'ff0000' : '000000')
        assert.equal(item.opacity, name === 'a' ? 0.25 : 0.5)
      }
    }
    assert.equal(new Set(result.a.map((item) => item.geometry)).size, 5)
    assert.equal(await tab.evaluate(() => document.body.dataset.shared), '[]')
  })
})
