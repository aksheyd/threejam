import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseGlb } from '../src/glb.ts'
import { GlbBuilder } from './models.ts'

test('a model without declared position bounds takes its bounds from its positions', () => {
  const b = new GlbBuilder()
  const quad = b.quad(2)
  const attributes = quad.attributes
  assert.ok(typeof attributes === 'object' && attributes !== null)
  const position: unknown = Reflect.get(attributes, 'POSITION')
  assert.ok(typeof position === 'number')
  delete b.accessors[position].min
  delete b.accessors[position].max
  b.json.meshes = [{ primitives: [quad] }]
  b.json.nodes = [{ mesh: 0, translation: [3, 0, 0] }]
  b.json.scenes = [{ nodes: [0] }]
  assert.deepEqual(parseGlb('quad.glb', b.build()).info.bounds, {
    min: { x: 2, y: -1, z: 0 },
    max: { x: 4, y: 1, z: 0 },
    size: { x: 2, y: 2, z: 0 },
  })
})

test('an animation whose times are sparse lasts until its last time', () => {
  const b = new GlbBuilder()
  const indices = b.view(new Uint8Array([1]))
  const values = b.view(new Uint8Array(new Float32Array([2]).buffer))
  b.accessors.push({
    componentType: 5126,
    count: 2,
    type: 'SCALAR',
    sparse: { count: 1, indices: { bufferView: indices, componentType: 5121 }, values: { bufferView: values } },
  })
  const output = b.floats([0, 0, 0, 1, 0, 0], 'VEC3')
  b.json.nodes = [{}]
  b.json.scenes = [{ nodes: [0] }]
  b.json.animations = [{ name: 'move', samplers: [{ input: 0, output }], channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }] }]
  assert.deepEqual(parseGlb('move.glb', b.build()).info.animations, [{ name: 'move', duration: 2 }])
})

test('a model whose nodes form a cycle or share a child is refused', () => {
  const b = new GlbBuilder()
  b.json.nodes = [{ children: [1] }, { children: [0] }]
  assert.throws(() => parseGlb('cycle.glb', b.build()), /node 0 is part of a cycle/)
  b.json.nodes = [{ children: [2] }, { children: [2] }, {}]
  assert.throws(() => parseGlb('shared.glb', b.build()), /node 2 has more than one parent/)
  b.json.nodes = [{ children: [1] }, { children: [2] }, {}]
  assert.doesNotThrow(() => parseGlb('tree.glb', b.build()))
})

test('animations with missing or mismatched keyframe data are refused before the page loads them', () => {
  const make = (times: number[], values: number[], inputType = 'SCALAR', outputType = 'VEC3', path = 'translation', interpolation = 'LINEAR') => {
    const b = new GlbBuilder()
    const input = b.floats(times, inputType)
    const output = b.floats(values, outputType)
    b.json.nodes = [{}]
    b.json.scenes = [{ nodes: [0] }]
    b.json.animations = [{ name: 'move', samplers: [{ input, output, interpolation }], channels: [{ sampler: 0, target: { node: 0, path } }] }]
    return () => parseGlb('move.glb', b.build())
  }
  for (const interpolation of ['LINEAR', 'STEP']) {
    assert.doesNotThrow(make([0, 1], [0, 0, 0, 1, 0, 0], 'SCALAR', 'VEC3', 'translation', interpolation))
    assert.throws(make([], [], 'SCALAR', 'VEC3', 'translation', interpolation), /times must be one or more SCALAR values/)
    assert.throws(make([0, 1], [0, 0, 0], 'SCALAR', 'VEC3', 'translation', interpolation), /3 output values; its keyframes need 6/)
    assert.throws(make([0, 1], [0, 0, 1, 1], 'SCALAR', 'VEC2', 'translation', interpolation), /4 output values; its keyframes need 6/)
    assert.throws(make([0, 0, 1, 1], [0, 0, 0, 1, 0, 0], 'VEC2', 'VEC3', 'translation', interpolation), /times must be one or more SCALAR values/)
  }
  assert.doesNotThrow(make([0], [0, 0, 0, 1], 'SCALAR', 'VEC4', 'rotation'))
  assert.throws(make([0], [0, 0, 0], 'SCALAR', 'VEC3', 'rotation'), /3 output values; its keyframes need 4/)
  assert.doesNotThrow(make([0], [0, 0, 0, 1, 0, 0, 0, 0, 0], 'SCALAR', 'VEC3', 'scale', 'CUBICSPLINE'))
  assert.throws(make([], [], 'SCALAR', 'VEC3', 'scale', 'CUBICSPLINE'), /times must be one or more SCALAR values/)
  // The page ignores channels for paths it doesn't animate.
  assert.doesNotThrow(make([], [], 'SCALAR', 'VEC3', 'pointer'))
})
