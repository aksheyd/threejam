import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseGlb } from '../src/glb.ts'
import { CHROME, withGamePage } from './chrome.ts'
import { folder } from './games.ts'
import { GlbBuilder } from './models.ts'

test('models on the HUD show their own colors and regain their lighting in the world', { skip: !CHROME && 'needs Chrome' }, async () => {
  const b = new GlbBuilder()
  b.json.materials = [{ pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 1], metallicFactor: 1 } }]
  const joints = b.bytes(Array(24).fill(0), 5121, 'VEC4')
  const weights = b.floats(Array.from({ length: 6 }, () => [1, 0, 0, 0]).flat(), 'VEC4')
  b.json.meshes = [{ primitives: [b.quad(1, 0, { JOINTS_0: joints, WEIGHTS_0: weights })] }]
  b.json.nodes = [{ translation: [0, 0.25, 0] }, { mesh: 0, skin: 0 }]
  b.json.skins = [{ joints: [0] }]
  b.json.scenes = [{ nodes: [0, 1] }]
  const dir = folder({
    'game.ts': `import { defineGame } from 'threejam'
export default defineGame({
  entities: {
    a: { model: 'a.glb', x: -1, hud: true },
    b: { model: 'a.glb', x: 1 },
    dark: { light: 'ambient', power: 0 },
  },
  update(w, ctx) {
    if (ctx.tick === 1) { w.a.color = '#ffffff'; w.a.opacity = 0.5 }
    if (ctx.tick === 2) { w.a.color = '#00ff00'; w.a.opacity = 1 }
    if (ctx.tick === 3) { w.a.color = '#ffffff'; w.a.hud = false }
    if (ctx.tick === 4) { w.a.hud = true; w.a.color = '#ff0000' }
    if (ctx.tick === 5) w.a.model = 'b.glb'
  },
})
`,
    'view.ts': `import type { ViewFrame } from 'threejam'
const seen = new Set<unknown>()
const disposed = new Set<unknown>()
export function draw({ THREE, models }: ViewFrame): void {
  const out: Record<string, unknown> = {}
  for (const [name, root] of models) root.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh) || Array.isArray(obj.material)) return
    const m = obj.material as InstanceType<typeof THREE.MeshBasicMaterial>
    if (!seen.has(m)) {
      seen.add(m)
      m.addEventListener('dispose', () => disposed.add(m))
    }
    out[name] = { type: m.type, color: m.color.getHexString(), opacity: m.opacity, transparent: m.transparent }
  })
  out.disposed = disposed.size
  document.body.dataset.hud = JSON.stringify(out)
}
`,
  })
  writeFileSync(join(dir, 'a.glb'), b.build())
  writeFileSync(join(dir, 'b.glb'), b.build())
  await withGamePage(dir, async (tab) => {
    const frames = await tab.evaluate(() => {
      window.engine.pause()
      window.engine.reset()
      const canvas = document.querySelector('canvas')
      const context = document.createElement('canvas').getContext('2d')
      if (!canvas || !context) throw new Error('the page has no canvas to read')
      const at = (x: number, y: number) => {
        context.clearRect(0, 0, 1, 1)
        context.drawImage(canvas, Math.floor((x + 2) / 4 * canvas.width), Math.floor((1.5 - y) / 3 * canvas.height), 1, 1, 0, 0, 1, 1)
        return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)]
      }
      const out = []
      for (let tick = 0; tick <= 5; tick++) {
        if (tick > 0) window.engine.advanceTo(tick)
        out.push({ ...(JSON.parse(document.body.dataset.hud ?? '{}') as Record<string, unknown>), left: at(-1, 0.25), right: at(1, 0.25) })
      }
      return out
    }) as {
      a: { type: string; color: string; opacity: number; transparent: boolean }
      b: { type: string; color: string; opacity: number; transparent: boolean }
      disposed: number
      left: number[]
      right: number[]
    }[]
    assert.deepEqual(frames[0].left, [255, 0, 0])
    assert.deepEqual(frames[0].a, { type: 'MeshBasicMaterial', color: 'ff0000', opacity: 1, transparent: false })
    assert.deepEqual(frames[1].a, { type: 'MeshBasicMaterial', color: 'ff0000', opacity: 0.5, transparent: true })
    assert.ok(frames[1].left[0] > 0 && frames[1].left[0] < 255)
    assert.deepEqual(frames[2].left, [0, 0, 0])
    assert.deepEqual(frames[3].a, { type: 'MeshStandardMaterial', color: 'ff0000', opacity: 1, transparent: false })
    assert.deepEqual(frames[3].left, [0, 0, 0])
    assert.deepEqual(frames[4].left, [255, 0, 0])
    assert.deepEqual(frames[5].left, [255, 0, 0])
    assert.equal(frames[5].disposed, 2)
    for (const frame of frames) {
      assert.deepEqual(frame.b, { type: 'MeshStandardMaterial', color: 'ff0000', opacity: 1, transparent: false })
      assert.deepEqual(frame.right, [0, 0, 0])
    }
  })
})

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
