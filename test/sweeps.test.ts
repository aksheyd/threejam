import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Session, defineGame } from '../src/index.ts'

test('long sweeps and slides hit thin obstacles between sampled positions', () => {
  const session = new Session(defineGame({
    entities: {
      wall: { x: 1.001, y: 0, z: 0, w: 0.05, h: 10, d: 10, shape: 'box', rigidbody: 'static', collider: 'box' },
    },
    start(_w, ctx) {
      const sphere = { shape: 'sphere', x: 0, y: 0, z: 0, radius: 0.05 } as const
      const short = ctx.sweep(sphere, { x: 2, y: 0, z: 0 })
      assert.equal(short?.entity, 'wall')
      for (const x of [100, 1000]) {
        const long = ctx.sweep(sphere, { x, y: 0, z: 0 })
        assert.equal(long?.entity, 'wall')
        assert.ok(Math.abs(long!.distance - short!.distance) < 0.001, `${long!.distance} and ${short!.distance}`)
        const slid = ctx.slide(sphere, { x, y: 0, z: 0 })
        assert.ok(slid.moved.x < 1, `${slid.moved.x}`)
      }
      assert.equal(ctx.sweep({ ...sphere, y: 20 }, { x: 100, y: 0, z: 0 }), null)
      assert.equal(ctx.sweep({ ...sphere, x: 2 }, { x: 100, y: 0, z: 0 }), null)
    },
    update() {},
  }))
  session.start()
})

test('a shape that overlaps an obstacle can move away from it but not further into it', () => {
  const session = new Session(defineGame({
    entities: {
      floor: { x: 0, y: -0.5, z: 0, w: 10, h: 1, d: 10, shape: 'box', rigidbody: 'static', collider: 'box' },
      roof: { x: 0, y: 3, z: 0, w: 10, h: 1, d: 10, shape: 'box', rigidbody: 'static', collider: 'box' },
      player: { x: 0, y: 0.499, z: 0, w: 1, h: 1, d: 1, shape: 'sphere', rigidbody: 'kinematic', collider: 'sphere' },
    },
    start(w, ctx) {
      const sphere = { shape: 'sphere', x: 0, y: 0.499, z: 0, radius: 0.5 } as const
      assert.equal(ctx.sweep(sphere, { x: 0, y: 1, z: 0 }), null)
      assert.equal(ctx.sweep(sphere, { x: 0, y: -1, z: 0 })?.entity, 'floor')
      assert.equal(ctx.sweep(sphere, { x: 0, y: 4, z: 0 })?.entity, 'roof')
      ctx.moveAndSlide(w.player, { x: 0, y: 1, z: 0 })
      assert.ok(Math.abs(w.player.y - 1.499) < 1e-9, `${w.player.y}`)
    },
    update() {},
  }))
  session.start()
})

test('sweeps find grazing contacts of rotated and rounded shapes and miss shapes they pass', () => {
  const session = new Session(defineGame({
    entities: {
      box: { x: 3.01, y: 0, z: 0, w: 0.2, h: 0.2, d: 0.2, yaw: 45, shape: 'box', collider: 'box' },
      capsule: { x: 5.03, y: 3, z: 0, w: 0.1, h: 0.4, d: 0.1, shape: 'cylinder', collider: 'capsule' } as const,
      cylinder: { x: 7.07, y: -3, z: 0, w: 0.1, h: 0.4, d: 0.1, shape: 'cylinder', collider: 'cylinder' } as const,
    } as const,
    start(_w, ctx) {
      for (const [entity, y] of [['box', 0.11], ['capsule', 3.06], ['cylinder', -3.06]] as const) {
        const sphere = { shape: 'sphere', x: 0, y, z: 0, radius: 0.02 } as const
        assert.equal(ctx.sweep(sphere, { x: 100, y: 0, z: 0 })?.entity, entity)
        assert.equal(ctx.sweep({ ...sphere, z: 1 }, { x: 100, y: 0, z: 0 }), null)
      }
    },
    update() {},
  }))
  session.start()
})

test('extremely long sweeps and slides report a finite distance and keep the skin width', () => {
  const session = new Session(defineGame({
    entities: { wall: { x: 5, w: 1, h: 10, d: 10, shape: 'box', rigidbody: 'static', collider: 'box' } },
    start(_w, ctx) {
      const sphere = { shape: 'sphere', x: 0, y: 0, z: 0, radius: 1 } as const
      for (const x of [10, 1e155, 1e308]) {
        const hit = ctx.sweep(sphere, { x, y: 0, z: 0 })
        assert.ok(hit !== null && Math.abs(hit.distance - 3.5) < 0.001, `${x}: ${JSON.stringify(hit)}`)
        const slid = ctx.slide(sphere, { x, y: 0, z: 0 })
        assert.ok(Math.abs(slid.moved.x - 3.498) < 0.001, `${x}: ${JSON.stringify(slid)}`)
      }
    },
    update() {},
  }))
  session.start()
})
