import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Session, defineGame, modelInfoOf, parseGlb, simulate } from '../src/index.ts'
import { UsageError } from '../src/errors.ts'
import { readAccessor } from '../src/glb-data.ts'
import { checkAssets, runGame } from '../src/load.ts'
import { Session as NodeSession, simulate as nodeSimulate } from '../src/node.ts'
import { ROOT } from '../src/package.ts'

const TMP = join(ROOT, 'test', '.tmp')
mkdirSync(TMP, { recursive: true })
const made: string[] = []
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })))

function tempDir(files: Record<string, string | Uint8Array>): string {
  const dir = mkdtempSync(join(TMP, 'glb-'))
  made.push(dir)
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content)
  return dir
}

function fakeGlb(jsonObj: Record<string, unknown>, bin = new Uint8Array(0)): Uint8Array {
  const jsonBytes = Buffer.from(JSON.stringify(jsonObj), 'utf8')
  const jPad = (4 - (jsonBytes.length % 4)) % 4
  const jBuf = Buffer.concat([jsonBytes, Buffer.alloc(jPad, 0x20)])
  const bPad = bin.byteLength > 0 ? (4 - (bin.byteLength % 4)) % 4 : 0
  const bBuf = bin.byteLength > 0 ? Buffer.concat([Buffer.from(bin), Buffer.alloc(bPad, 0)]) : Buffer.alloc(0)
  const total = 12 + 8 + jBuf.length + (bBuf.length > 0 ? 8 + bBuf.length : 0)
  const head = Buffer.alloc(12)
  head.writeUInt32LE(0x46546c67, 0)
  head.writeUInt32LE(2, 4)
  head.writeUInt32LE(total, 8)
  const jHead = Buffer.alloc(8)
  jHead.writeUInt32LE(jBuf.length, 0)
  jHead.writeUInt32LE(0x4e4f534a, 4)
  if (bBuf.length === 0) return Buffer.concat([head, jHead, jBuf])
  const bHead = Buffer.alloc(8)
  bHead.writeUInt32LE(bBuf.length, 0)
  bHead.writeUInt32LE(0x004e4942, 4)
  return Buffer.concat([head, jHead, jBuf, bHead, bBuf])
}

test('parseGlb reads self-contained GLB animations and local bounds', () => {
  const heroBytes = readFileSync(join(ROOT, 'games', 'skyhop', 'hero.glb'))
  const parsed = parseGlb('hero.glb', heroBytes)
  assert.deepEqual(parsed.info.animations.map((a) => a.name), ['idle', 'run', 'jump'])
  assert.ok(Math.abs((parsed.info.animations.find((a) => a.name === 'run')?.duration ?? 0) - 0.5) < 1e-4)
  assert.ok(parsed.info.bounds.size.y > 0.5)
})

test('GLB validation rejects external buffer URIs, external image URIs, and invalid binaries', () => {
  const extBuf = fakeGlb({ asset: { version: '2.0' }, buffers: [{ uri: 'https://example.com/a.bin', byteLength: 12 }] })
  assert.throws(() => parseGlb('ext.glb', extBuf), /external buffer URI/)
  const extImg = fakeGlb({ asset: { version: '2.0' }, images: [{ uri: 'https://example.com/tex.png' }] })
  assert.throws(() => parseGlb('extimg.glb', extImg), /external image URI/)
  const dir = tempDir({ 'bad.glb': new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) })
  assert.throws(() => checkAssets(dir), /doesn't start like a GLB/)
})

test('engine advances model animations deterministically, loops or clamps, and validates clip names', () => {
  const heroBytes = readFileSync(join(ROOT, 'games', 'skyhop', 'hero.glb'))
  const models = { 'hero.glb': modelInfoOf('hero.glb', heroBytes) }
  const game = defineGame({
    entities: {
      hero: { model: 'hero.glb', animation: 'run', animSpeed: 1, animLoop: true },
      once: { model: 'hero.glb', animation: 'jump', animSpeed: 2, animLoop: false },
    },
    update() {},
  })
  const { world } = simulate(game, { ticks: 45, assets: ['hero.glb'], models })
  const { world: withoutModels } = simulate(game, { ticks: 45 })
  assert.equal(world.hero.animTime, withoutModels.hero.animTime)
  assert.equal(world.once.animTime, withoutModels.once.animTime)
  assert.ok(Math.abs(world.hero.animTime - 0.75) < 1e-4, `run animTime=${world.hero.animTime}`)
  assert.ok(Math.abs(world.once.animTime - 1.5) < 1e-4, `jump animTime=${world.once.animTime}`)

  assert.throws(
    () => new Session(defineGame({ entities: { bad: { model: 'hero.glb', animation: 'fly' } }, update() {} }), { assets: ['hero.glb'], models }),
    /no animation "fly" in model "hero.glb"/,
  )

  const manual = simulate(
    defineGame({
      entities: { hero: { model: 'hero.glb', animation: 'run' } },
      update({ hero }, ctx) {
        if (ctx.tick === 1) {
          hero.animTime = 0.35
          hero.animation = 'jump'
        }
      },
    }),
    { ticks: 2, assets: ['hero.glb'], models },
  ).world.hero
  assert.ok(Math.abs(manual.animTime - (0.35 + 1 / 60)) < 1e-6, `explicit animTime=${manual.animTime}`)
})

// A GLB with one triangle mesh whose accessor data is given.
function meshGlb(json: Record<string, unknown>, bin: Uint8Array): Uint8Array {
  return fakeGlb({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], ...json }, new Uint8Array(bin))
}

function f32(values: readonly number[]): Uint8Array {
  return new Uint8Array(new Float32Array(values).buffer)
}

test('a default model collider is centered on the model bounds and moved by colliderOffset', () => {
  const heroBytes = readFileSync(join(ROOT, 'games', 'skyhop', 'hero.glb'))
  const info = modelInfoOf('hero.glb', heroBytes)
  const models = { 'hero.glb': info }
  const mid = { x: (info.bounds.min.x + info.bounds.max.x) / 2, y: (info.bounds.min.y + info.bounds.max.y) / 2, z: (info.bounds.min.z + info.bounds.max.z) / 2 }
  const game = defineGame({
    entities: {
      hero: { model: 'hero.glb', x: 0, y: 0, z: 0, rigidbody: 'static', collider: 'box', w: 2, h: 2, d: 2 },
      nudged: { model: 'hero.glb', x: 5, y: 0, z: 0, rigidbody: 'static', collider: 'box', colliderOffset: { x: 0.1, y: 0.2, z: 0 } },
      out: { x: 0, y: 0, z: 0, data: '' },
    },
    update(w, ctx) {
      const top = ctx.raycast({ x: 0, y: 5, z: 0 }, { x: 0, y: -1, z: 0 }, { filter: (n) => n === 'hero' })
      const nudge = ctx.raycast({ x: 5.1 + mid.x, y: 5, z: mid.z }, { x: 0, y: -1, z: 0 }, { filter: (n) => n === 'nudged' })
      w.out.data = JSON.stringify([top?.point.y, nudge?.point.y])
    },
  })
  const [top, nudge] = JSON.parse(simulate(game, { ticks: 1, assets: ['hero.glb'], models }).world.out.data) as [number, number]
  assert.ok(Math.abs(top - 2 * info.bounds.max.y) < 1e-9, `top ${top}`)
  assert.ok(Math.abs(nudge - (0.2 + info.bounds.max.y)) < 1e-9, `nudge ${nudge}`)
})

test("simulate without models reads the folder of the file that called defineGame, as sim does", async () => {
  for (const name of ['ragdoll', 'skyhop']) {
    const dir = join(ROOT, 'games', name)
    const game = Reflect.get(await import(pathToFileURL(join(dir, 'game.ts')).href), 'default') as Parameters<typeof nodeSimulate>[0]
    const cli = (await runGame(dir, { ticks: 120 })).snapshots[0].entities
    assert.deepEqual(nodeSimulate(game, { ticks: 120 }).snapshots[0].entities, cli, name)
  }
})

test('an explicit folder or models wins over discovery, and a game that needs models with no folder fails', async () => {
  const dir = tempDir({})
  copyFileSync(join(ROOT, 'games', 'skyhop', 'hero.glb'), join(dir, 'hero.glb'))
  const info = modelInfoOf('hero.glb', readFileSync(join(dir, 'hero.glb')))
  const bare = { entities: { hero: { model: 'hero.glb', rigidbody: 'dynamic' as const, collider: 'box' as const } }, update() {} }
  assert.throws(() => new NodeSession(bare), (e: unknown) => e instanceof UsageError && /no folder was found/.test(e.message))
  const probe = (models?: { readonly [name: string]: typeof info }) =>
    nodeSimulate(
      {
        entities: { hero: { model: 'hero.glb', rigidbody: 'static' as const, collider: 'box' as const }, out: { x: 0, y: 0, z: 0, top: 0 } },
        update(w, ctx) {
          w.out.top = ctx.raycast({ x: 0, y: 5, z: 0 }, { x: 0, y: -1, z: 0 }, { filter: (n) => n === 'hero' })?.point.y ?? -1
        },
      },
      { ticks: 1, folder: dir, ...(models === undefined ? {} : { models }) },
    ).world.out.top
  assert.ok(Math.abs(probe() - info.bounds.max.y) < 1e-9, `folder top ${probe()}`)
  const other = { ...info, bounds: { min: { x: -1, y: -1, z: -1 }, max: { x: 1, y: 1, z: 1 }, size: { x: 2, y: 2, z: 2 } } }
  assert.ok(Math.abs(probe({ 'hero.glb': other }) - 1) < 1e-9, `models top ${probe({ 'hero.glb': other })}`)
  const cli = (await runGame(join(ROOT, 'games', 'ragdoll'), { ticks: 1 })).snapshots[0].entities
  const ragdoll = Reflect.get(await import(pathToFileURL(join(ROOT, 'games', 'ragdoll', 'game.ts')).href), 'default') as Parameters<typeof nodeSimulate>[0]
  const explicit = nodeSimulate(ragdoll, { ticks: 1, models: { 'hero.glb': other }, assets: ['hero.glb'] }).snapshots[0].entities
  assert.notDeepEqual(explicit, cli)
  // A model without a default collider is fine until a pick reads its bounds.
  const shown = defineGame({
    entities: { hero: { model: 'hero.glb' } },
    update(_, ctx) {
      ctx.pick({ x: 0, y: 0 }, { includeNonColliders: true })
    },
  })
  assert.throws(() => nodeSimulate(shown, { ticks: 1 }), /no folder was found/)
  assert.throws(() => new NodeSession(bare, { folder: join(dir, 'nowhere') }), /isn't a folder/)
})

test('sparse accessors decode, quantized bounds scale, skinned bounds follow joints, and CUBICSPLINE counts are checked', () => {
  // Three vertices; the third is stored sparse.
  const bin = new Uint8Array(48)
  bin.set(f32([0, 0, 0, 1, 0, 0]), 0)
  bin.set(new Uint8Array([2, 0, 0, 0]), 24)
  bin.set(f32([0, 1, 0]), 28)
  const sparse = meshGlb(
    {
      buffers: [{ byteLength: bin.byteLength }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 24 },
        { buffer: 0, byteOffset: 24, byteLength: 1 },
        { buffer: 0, byteOffset: 28, byteLength: 12 },
      ],
      accessors: [
        { componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0], sparse: { count: 1, indices: { bufferView: 1, componentType: 5121 }, values: { bufferView: 2 } } },
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{ mesh: 0 }],
    },
    bin,
  )
  const parsed = parseGlb('s.glb', sparse)
  assert.deepEqual(parsed.info.bounds.max, { x: 1, y: 1, z: 0 })
  assert.deepEqual(Array.from(readAccessor(parsed.json, new DataView(new Uint8Array(parsed.bin).buffer), 0) ?? []), [0, 0, 0, 0, 0, 0, 0, 1, 0])

  const qbin = new Uint8Array(new Uint16Array([0, 0, 0, 65535, 32768, 0, 0, 65535, 0]).buffer)
  const quant = meshGlb(
    {
      extensionsUsed: ['KHR_mesh_quantization'],
      extensionsRequired: ['KHR_mesh_quantization'],
      buffers: [{ byteLength: qbin.byteLength }],
      bufferViews: [{ buffer: 0, byteLength: qbin.byteLength }],
      accessors: [{ bufferView: 0, componentType: 5123, normalized: true, count: 3, type: 'VEC3', min: [0, 0, 0], max: [65535, 65535, 0] }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{ mesh: 0 }],
    },
    qbin,
  )
  assert.deepEqual(parseGlb('q.glb', quant).info.bounds.max, { x: 1, y: 1, z: 0 })

  // A skinned mesh whose node is moved far away but whose joint stays put.
  const sbin = new Uint8Array(36 + 12 + 48)
  sbin.set(f32([0, 0, 0, 1, 0, 0, 0, 1, 0]), 0)
  sbin.set(new Uint8Array(12), 36)
  sbin.set(f32([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]), 48)
  const skinned = meshGlb(
    {
      scene: 0,
      scenes: [{ nodes: [0, 1] }],
      buffers: [{ byteLength: sbin.byteLength }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 36 },
        { buffer: 0, byteOffset: 36, byteLength: 12 },
        { buffer: 0, byteOffset: 48, byteLength: 48 },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
        { bufferView: 1, componentType: 5121, count: 3, type: 'VEC4' },
        { bufferView: 2, componentType: 5126, count: 3, type: 'VEC4' },
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, JOINTS_0: 1, WEIGHTS_0: 2 } }] }],
      nodes: [{ mesh: 0, skin: 0, translation: [10, 10, 10] }, { translation: [0, 2, 0] }],
      skins: [{ joints: [1] }],
    },
    sbin,
  )
  assert.deepEqual(parseGlb('k.glb', skinned).info.bounds.min, { x: 0, y: 2, z: 0 })

  const cbin = f32([0, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1])
  const cubic = meshGlb(
    {
      buffers: [{ byteLength: cbin.byteLength }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 8 },
        { buffer: 0, byteOffset: 8, byteLength: 36 },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [1] },
        { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3' },
      ],
      nodes: [{}],
      animations: [{ samplers: [{ input: 0, output: 1, interpolation: 'CUBICSPLINE' }], channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }] }],
    },
    cbin,
  )
  assert.throws(() => parseGlb('c.glb', cubic), /CUBICSPLINE/)
})

test('a game spread into a variant keeps the folder of the file that defined it', async () => {
  const dir = join(ROOT, 'games', 'skyhop')
  const game = Reflect.get(await import(pathToFileURL(join(dir, 'game.ts')).href), 'default') as Parameters<typeof nodeSimulate>[0]
  const spread = { ...game }
  assert.deepEqual(nodeSimulate(spread, { ticks: 60 }).snapshots[0].entities, nodeSimulate(game, { ticks: 60 }).snapshots[0].entities)
  const variant = { ...game, entities: { ...game.entities } }
  assert.deepEqual(nodeSimulate(variant, { ticks: 60 }).snapshots[0].entities, (await runGame(dir, { ticks: 60 })).snapshots[0].entities)
})

test('a broken GLB in the folder fails Node simulate as it fails sim', async () => {
  const hero = readFileSync(join(ROOT, 'games', 'skyhop', 'hero.glb'))
  const dir = tempDir({ 'hero.glb': hero.subarray(0, hero.byteLength - 20) })
  const game = defineGame({ entities: { hero: { model: 'hero.glb', rigidbody: 'dynamic' as const, collider: 'box' as const } }, update() {} })
  assert.throws(() => checkAssets(dir), /truncated/)
  assert.throws(() => nodeSimulate(game, { ticks: 1, folder: dir }), /truncated/)
  assert.throws(() => new NodeSession(game, { folder: dir }), /truncated/)
  writeFileSync(join(dir, 'game.ts'), "import { defineGame } from 'threejam'\nexport default defineGame({ entities: {}, update() {} })\n")
  await assert.rejects(runGame(dir, { ticks: 1 }), /truncated/)
})

test('accessors without a bufferView are capped, and accessors need known componentType, count, and type', () => {
  const base = (accessor: Record<string, unknown>) =>
    meshGlb({ accessors: [accessor], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], nodes: [{ mesh: 0 }] }, new Uint8Array(0))
  assert.throws(() => parseGlb('m.glb', base({ componentType: 5126, count: 1 << 26, type: 'MAT4' })), /has no bufferView/)
  const many = Array.from({ length: 300 }, () => ({ componentType: 5126, count: 1 << 20, type: 'VEC4' }))
  assert.throws(() => parseGlb('m.glb', meshGlb({ accessors: many, nodes: [{}] }, new Uint8Array(0))), /accessors with none past/)
  assert.throws(() => parseGlb('m.glb', base({ componentType: '5126', count: 3, type: 'VEC3' })), /unknown componentType or type/)
  assert.throws(() => parseGlb('m.glb', base({ componentType: 5126, count: 3, type: ['VEC3'] })), /unknown componentType or type/)
  assert.doesNotThrow(() => parseGlb('m.glb', base({ componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [0, 0, 0] })))
  assert.throws(() => parseGlb('m.glb', base({ componentType: 5126, count: 3, type: 'constructor' })), /unknown componentType or type/)
  assert.throws(() => parseGlb('m.glb', base({ componentType: 'toString', count: 3, type: 'VEC3' })), /unknown componentType or type/)
  for (const missing of ['componentType', 'count', 'type']) {
    const acc: Record<string, unknown> = { componentType: 5126, count: 3, type: 'VEC3' }
    delete acc[missing]
    assert.throws(() => parseGlb('m.glb', base(acc)), /needs a componentType, a count, and a type/, missing)
  }
})

test('skins, nodes, and indices that name what the file lacks are refused', () => {
  const bin = new Uint8Array(36 + 8 + 64)
  bin.set(f32([0, 0, 0, 1, 0, 0, 0, 1, 0]), 0)
  bin.set(new Uint8Array([0, 1, 2, 0, 0, 1, 3, 0]), 36)
  bin.set(f32([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), 44)
  const model = (change: Record<string, unknown>, prim: Record<string, unknown> = {}) =>
    meshGlb(
      {
        buffers: [{ byteLength: bin.byteLength }],
        bufferViews: [
          { buffer: 0, byteOffset: 0, byteLength: 36 },
          { buffer: 0, byteOffset: 36, byteLength: 4 },
          { buffer: 0, byteOffset: 40, byteLength: 4 },
          { buffer: 0, byteOffset: 44, byteLength: 64 },
        ],
        accessors: [
          { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
          { bufferView: 1, componentType: 5121, count: 3, type: 'SCALAR' },
          { bufferView: 2, componentType: 5121, count: 3, type: 'SCALAR' },
          { bufferView: 3, componentType: 5126, count: 1, type: 'MAT4' },
        ],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, ...prim }] }],
        nodes: [{ mesh: 0, skin: 0, children: [1] }, {}],
        skins: [{ joints: [1], inverseBindMatrices: 3 }],
        ...change,
      },
      bin,
    )
  assert.doesNotThrow(() => parseGlb('m.glb', model({})))
  assert.throws(() => parseGlb('m.glb', model({}, { indices: 2 })), /index 3 past its 3 vertices/)
  assert.throws(() => parseGlb('m.glb', model({ skins: [{ joints: [1, 2], inverseBindMatrices: 3 }] })), /joint that is not a node/)
  assert.throws(() => parseGlb('m.glb', model({ skins: [{ joints: [0, 1], inverseBindMatrices: 3 }] })), /inverseBindMatrices/)
  assert.throws(() => parseGlb('m.glb', model({ skins: [{ joints: [1], inverseBindMatrices: 0 }] })), /inverseBindMatrices/)
  assert.throws(() => parseGlb('m.glb', model({ skins: [{}] })), /needs a list of joints/)
  assert.throws(() => parseGlb('m.glb', model({ nodes: [{ mesh: 0, skin: 4 }] })), /skin it does not have/)
  assert.throws(() => parseGlb('m.glb', model({ nodes: [{ children: [9] }] })), /child that is not a node/)
  assert.throws(() => parseGlb('m.glb', model({ meshes: [{ primitives: [null] }] })), /mesh 0 has an invalid primitive 0/)
  assert.throws(() => parseGlb('m.glb', model({ meshes: [null] })), /mesh 0 needs a list of primitives/)
  assert.throws(() => parseGlb('m.glb', model({ materials: [null] })), /invalid material 0/)
  assert.throws(() => parseGlb('m.glb', model({ textures: [null] })), /invalid texture 0/)
  assert.throws(() => parseGlb('m.glb', model({ samplers: [3] })), /invalid sampler 0/)
  assert.throws(() => parseGlb('m.glb', model({ animations: [{ samplers: [null], channels: [] }] })), /animation 0 has an invalid sampler 0/)
  assert.throws(() => parseGlb('m.glb', model({ animations: [{ samplers: [{}], channels: [null] }] })), /animation 0 has an invalid channel 0/)
})

test('GLB models refuse malformed node transforms and mesh attributes', () => {
  const bin = f32([0, 0, 0, 1, 0, 0, 0, 1, 0])
  const model = (node: Record<string, unknown> = {}, primitive: Record<string, unknown> = {}) =>
    meshGlb(
      {
        buffers: [{ byteLength: bin.byteLength }],
        bufferViews: [{ buffer: 0, byteLength: bin.byteLength }],
        accessors: [
          { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
          { bufferView: 0, componentType: 5126, count: 2, type: 'VEC3' },
          { bufferView: 0, componentType: 5126, count: 3, type: 'VEC2' },
        ],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, ...primitive }] }],
        nodes: [{ mesh: 0, ...node }],
      },
      bin,
    )
  assert.deepEqual(parseGlb('ok.glb', model({ translation: [2, 0, 0] })).info.bounds.min, { x: 2, y: 0, z: 0 })
  for (const [field, value] of [['matrix', [1, 0]], ['translation', [1, '2', 3]], ['rotation', null], ['scale', 2]] as const) {
    assert.throws(() => parseGlb('bad.glb', model({ [field]: value })), new RegExp(`node 0 has an invalid ${field}`))
  }
  assert.throws(() => parseGlb('bad.glb', model({}, { attributes: { POSITION: 0, NORMAL: 2 } })), /NORMAL of type VEC2/)
  assert.throws(() => parseGlb('bad.glb', model({}, { attributes: { POSITION: 0, NORMAL: 1 } })), /2 values for NORMAL and 3 positions/)
  assert.throws(() => parseGlb('bad.glb', model({}, { mode: 7 })), /invalid primitive mode/)
  assert.doesNotThrow(() => parseGlb('ok.glb', model({}, { mode: 5, attributes: { POSITION: 0, TEXCOORD_0: 2 } })))
})

test('a reconstructed game whose callbacks come from different folders needs an explicit folder for its models', async () => {
  const dirs = ['first', 'second'].map((name) => tempDir({ 'hero.glb': readFileSync(join(ROOT, 'games', 'skyhop', 'hero.glb')), ...(name === 'second' ? { 'extra.svg': '<svg/>' } : {}) }))
  const shared = () => {}
  const entities = { hero: { model: 'hero.glb', rigidbody: 'static' as const, collider: 'box' as const } }
  // Each module defines its game with the callback this test hands over.
  const holder = Symbol.for('threejam.test.shared-update')
  Reflect.set(globalThis, holder, shared)
  try {
    const games: Array<Parameters<typeof nodeSimulate>[0]> = []
    for (const dir of dirs) {
      writeFileSync(
        join(dir, 'game.ts'),
        `import { defineGame } from ${JSON.stringify(pathToFileURL(join(ROOT, 'src', 'node.ts')).href)}\nexport default defineGame({ entities: ${JSON.stringify(entities)}, update: Reflect.get(globalThis, Symbol.for('threejam.test.shared-update')) })\n`,
      )
      const game = Reflect.get(await import(pathToFileURL(join(dir, 'game.ts')).href), 'default') as Parameters<typeof nodeSimulate>[0]
      games.push(game)
      if (games.length === 1) assert.doesNotThrow(() => nodeSimulate({ entities, update: shared }, { ticks: 1 }))
    }
    assert.throws(() => nodeSimulate({ entities, update: shared }, { ticks: 1 }), /different folders/)
    for (const game of games) assert.doesNotThrow(() => nodeSimulate(game, { ticks: 1 }))
    assert.doesNotThrow(() => nodeSimulate({ entities, update: shared }, { ticks: 1, folder: dirs[1] }))
    const image = { pic: { w: 1, h: 1, image: 'missing.svg' } }
    assert.throws(() => nodeSimulate({ entities: image, update: shared }, { ticks: 1 }), /different folders/)
    assert.throws(() => nodeSimulate({ entities: image, update: shared }, { ticks: 1, models: {} }), /different folders/)
    assert.throws(() => nodeSimulate({ entities: image, update: shared }, { ticks: 1, folder: dirs[0] }), /missing\.svg/)
    assert.doesNotThrow(() => nodeSimulate({ entities: { a: { x: 0 } }, update: shared }, { ticks: 1, models: {}, assets: [] }))
    const plain = nodeSimulate({
      entities: { a: { x: 0, w: 1, h: 1, image: 'dot' } },
      sprites: { dot: { rows: ['#'] } },
      start(_world, ctx) {
        ctx.play('coin')
      },
      update: shared,
    }, { ticks: 1 })
    assert.equal(plain.sounds.length, 1)
    assert.throws(() => nodeSimulate({ entities: { a: { x: 0 } }, start(_world, ctx) { ctx.play('hit.wav') }, update: shared }, { ticks: 1 }), /different folders/)
    assert.throws(() => nodeSimulate({ entities: { a: { x: 0 } }, start(_world, ctx) { ctx.modelInfo('hero.glb') }, update: shared }, { ticks: 1 }), /different folders/)
    assert.doesNotThrow(() => nodeSimulate({ entities, update: shared }, { ticks: 1, models: { 'hero.glb': modelInfoOf('hero.glb', readFileSync(join(dirs[0], 'hero.glb'))) } }))
    rmSync(join(dirs[1], 'extra.svg'))
    assert.doesNotThrow(() => nodeSimulate({ entities, update: shared }, { ticks: 1 }))
    for (const dir of dirs) rmSync(join(dir, 'hero.glb'))
    assert.doesNotThrow(() => nodeSimulate({ entities: { a: { x: 0 } }, update: shared }, { ticks: 1 }))
    assert.throws(() => nodeSimulate({ entities: image, update: shared }, { ticks: 1 }), /no image "missing\.svg"/)
  } finally {
    Reflect.deleteProperty(globalThis, holder)
  }
})

test('morphed bounds are exact for nodes with different weights on a large mesh', () => {
  const count = 300
  const positions: number[] = []
  const deltas: number[] = []
  for (let i = 0; i < count; i++) {
    positions.push(i % 10, 0, 0)
    deltas.push(i === count - 1 ? 20 : i % 3, i === 150 ? -4 : 0, 0)
  }
  const bin = f32([...positions, ...deltas])
  const weights = [1, -2, 0.5, 3]
  const nodes = weights.map((weight) => ({ mesh: 0, weights: [weight] }))
  const model = meshGlb(
    {
      buffers: [{ byteLength: bin.byteLength }],
      bufferViews: [{ buffer: 0, byteLength: bin.byteLength }],
      accessors: [
        { bufferView: 0, componentType: 5126, count, type: 'VEC3' },
        { bufferView: 0, byteOffset: count * 12, componentType: 5126, count, type: 'VEC3' },
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, targets: [{ POSITION: 1 }] }] }],
      nodes,
      scenes: [{ nodes: nodes.map((_, i) => i) }],
    },
    bin,
  )
  const xs: number[] = []
  const ys: number[] = []
  for (const weight of weights) {
    for (let i = 0; i < count; i++) {
      xs.push(positions[i * 3] + weight * deltas[i * 3])
      ys.push(positions[i * 3 + 1] + weight * deltas[i * 3 + 1])
    }
  }
  const { bounds } = modelInfoOf('morph.glb', model)
  assert.deepEqual(bounds.min, { x: Math.min(...xs), y: Math.min(...ys), z: 0 })
  assert.deepEqual(bounds.max, { x: Math.max(...xs), y: Math.max(...ys), z: 0 })
})
