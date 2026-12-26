import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Session, defineGame } from '../src/index.ts'

test('a ray that misses a cylinder misses it however far the ray reaches', () => {
  const session = new Session(defineGame({
    entities: { cylinder: { shape: 'cylinder', w: 2, h: 2, d: 2, collider: 'cylinder', rigidbody: 'static' } },
    start(_w, ctx) {
      for (const maxDistance of [10, 1e16, 1e20]) {
        assert.equal(ctx.raycast({ x: 0.9, y: 3, z: 0.9 }, { x: 0, y: -1, z: 0 }, { maxDistance }), null)
        const hit = ctx.raycast({ x: 0, y: 3, z: 0 }, { x: 0, y: -1, z: 0 }, { maxDistance })
        assert.equal(hit?.distance, 2)
      }
    },
    update() {},
  }))
  session.start()
})

test('rays hit very large and very small curved shapes at the same relative distance as ordinary ones', () => {
  for (const collider of ['sphere', 'capsule', 'cylinder'] as const) {
    for (const scale of [1e-200, 1e-100, 1e-10, 1, 1e100, 1e160]) {
      const session = new Session(defineGame({
        entities: { target: { shape: 'box', w: scale, h: scale, d: scale, collider, rigidbody: 'static' } },
        start(_w, ctx) {
          const hit = ctx.raycast({ x: 2 * scale, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }, { maxDistance: 8 * scale })
          assert.ok(hit !== null, `${collider} at scale ${scale}`)
          assert.ok(Math.abs(hit.distance / scale - 1.5) < 1e-12, `${collider} at scale ${scale}: ${hit.distance}`)
          assert.equal(hit.normal.x, 1)
        },
        update() {},
      }))
      session.start()
    }
  }
})

test('long rays and orthographic picking keep the point and normal of a distant hit', () => {
  for (const collider of ['box', 'sphere', 'capsule', 'cylinder'] as const) {
    const session = new Session(defineGame({
      entities: {
        target: { shape: 'box', w: 1, h: 1, d: 1, z: 0, collider, rigidbody: 'static' },
        behind: { shape: 'box', w: 1, h: 1, d: 1, z: 20000, collider, rigidbody: 'static', visible: false },
      },
      start(w, ctx) {
        for (const maxDistance of [1000, 10001, 1e8, 1e16, 1e100, 1e308]) {
          const picked = ctx.pick({ x: 0, y: 0 }, { maxDistance })
          assert.equal(picked?.entity, 'target', `${collider}, pick ${maxDistance}`)
          assert.ok(picked !== null)
          assert.ok(Math.abs(picked.distance + 0.5) < 1e-9, `${collider}, pick ${maxDistance}: ${picked.distance}`)
          assert.ok(Math.abs(picked.point.z - 0.5) < 1e-9)
          assert.ok(Math.abs(picked.normal.z - 1) < 1e-9)

          const hit = ctx.raycast({ x: 0, y: 0, z: maxDistance }, { x: 0, y: 0, z: -1 }, { maxDistance })
          assert.equal(hit?.entity, 'target', `${collider}, ray ${maxDistance}`)
          assert.ok(hit !== null)
          assert.ok(Math.abs(hit.point.z - 0.5) < 1e-9, `${collider}, ray ${maxDistance}: ${hit.point.z}`)
          assert.ok(Math.abs(hit.normal.z - 1) < 1e-9)
        }
        w.behind.visible = true
        assert.equal(ctx.pick({ x: 0, y: 0 }, { maxDistance: 30000 })?.entity, 'behind')
        assert.equal(ctx.pick({ x: 0, y: 0 }, { maxDistance: 20000 })?.entity, 'behind')
        assert.equal(ctx.pick({ x: 0, y: 0 }, { maxDistance: 19999 })?.entity, 'target')
        assert.equal(ctx.raycast({ x: 0, y: 0, z: 30000 }, { x: 0, y: 0, z: -1 }, { maxDistance: 9000 }), null)
        w.behind.visible = false
      },
      update() {},
    }))
    session.start()
  }
})
