import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseGlb } from '../src/glb.ts'
import { GlbBuilder } from './models.ts'

test('model parsing reads each shared accessor once for bounds and animation times', () => {
  const b = new GlbBuilder()
  const position = b.floats([0, 0, 0, 1, 2, 3, -1, 0, 0], 'VEC3')
  const time = b.accessors.push({ componentType: 5126, count: 5, type: 'SCALAR' }) - 1
  const output = b.floats(Array(15).fill(0), 'VEC3')
  b.json.meshes = [{ primitives: [{ attributes: { POSITION: position } }] }]
  b.json.nodes = [{ mesh: 0 }, { mesh: 0, translation: [10, 0, 0] }, { mesh: 0, translation: [0, 10, 0] }]
  b.json.scenes = [{ nodes: [0, 1, 2] }]
  b.json.animations = [0, 1, 2].map((i) => ({
    name: `a${i}`,
    samplers: [{ input: time, output }],
    channels: [{ sampler: 0, target: { node: i, path: 'translation' } }],
  }))
  const bytes = b.build()
  const Original = Float64Array
  let reads = 0
  const counted = new Proxy(Original, {
    construct(target, args: unknown[], newTarget) {
      if (args[0] === 9 || args[0] === 5) reads++
      return Reflect.construct(target, args, newTarget)
    },
  })
  globalThis.Float64Array = counted
  try {
    const info = parseGlb('shared.glb', bytes).info
    assert.deepEqual(info.bounds.min, { x: -1, y: 0, z: 0 })
    assert.deepEqual(info.bounds.max, { x: 11, y: 12, z: 3 })
    assert.deepEqual(info.animations.map((a) => a.duration), [0, 0, 0])
  } finally {
    globalThis.Float64Array = Original
  }
  assert.equal(reads, 2)
})
