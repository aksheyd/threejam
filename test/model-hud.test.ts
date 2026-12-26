import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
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
