import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { Session, defineGame, modelInfoOf, parseGlb, simulate } from '../src/index.ts'
import { checkAssets } from '../src/load.ts'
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
