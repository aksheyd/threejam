import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Session, defineGame, look, ray, worldToScreen } from '../src/index.ts'

for (const lens of ['perspective', 'orthographic'] as const) {
  test(`picking with the ${lens} camera measures distance along the camera's ray`, () => {
    const session = new Session(defineGame({
      entities: {
        camera: { lens, x: 1, y: 2, z: 3 },
        front: { shape: 'box', x: 1, y: 2, z: 1, collider: 'box' },
        behind: { shape: 'box', x: 1, y: 2, z: 5, collider: 'box' },
        visual: { shape: 'sphere', x: 2, y: 2, z: 0, w: 0.2, h: 0.2, d: 0.2 },
      },
      start(w, ctx) {
        const check = (point: { x: number; y: number }, expected: string | null, options: { maxDistance?: number; camera?: string; includeNonColliders?: boolean } = {}) => {
          const hit = ctx.pick(point, options)
          assert.equal(hit?.entity ?? null, expected)
          if (hit === null) return
          const r = ray(w.camera, point)
          for (const axis of ['x', 'y', 'z'] as const) {
            assert.ok(Math.abs(r.origin[axis] + hit.distance * r.direction[axis] - hit.point[axis]) < 1e-9, `${axis}: ${JSON.stringify(hit)}`)
          }
          assert.ok(Object.isFrozen(hit))
        }
        check({ x: 0, y: 0 }, lens === 'orthographic' ? 'behind' : 'front')
        check({ x: 0, y: 0 }, lens === 'orthographic' ? 'behind' : 'front', { maxDistance: 4, camera: 'camera' })
        check({ x: 0, y: 0 }, null, { maxDistance: 1 })
        w.behind.visible = false
        check({ x: 0, y: 0 }, 'front')
        assert.equal(ctx.pick({ x: 0, y: 0 })?.distance, 1.5)
        assert.equal(ctx.pick({ x: 0, y: 0 }, { maxDistance: 4 })?.distance, 1.5)
        const p = worldToScreen(w.camera, w.visual)
        assert.ok(p)
        check({ x: p.x, y: p.y }, 'visual', { includeNonColliders: true })

        // Turn the whole scene a quarter turn, so the camera looks along -x.
        w.front.x = -1
        w.front.z = 3
        w.behind.x = 3
        w.behind.z = 3
        w.behind.visible = true
        look(w.camera, { x: 0, y: 2, z: 3 })
        check({ x: 0, y: 0 }, lens === 'orthographic' ? 'behind' : 'front')
        const hit = ctx.pick({ x: 0, y: 0 }, { maxDistance: 5 })
        assert.ok(hit)
        assert.ok(Math.abs(hit.distance - (lens === 'orthographic' ? -2.5 : 1.5)) < 1e-9)
      },
      update() {},
    }))
    session.start()
  })
}
