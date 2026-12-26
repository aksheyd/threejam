import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Session, defineGame, type Context } from '../src/index.ts'

const entities = {
  wall: { shape: 'box', w: 1, h: 1, d: 1, collider: 'box' },
  a: { shape: 'box', x: 3, w: 1, h: 1, d: 1, rigidbody: 'dynamic', collider: 'box' },
} as const

test('rays take any finite direction that is not zero, whatever its length', () => {
  const session = new Session(defineGame({
    entities,
    start(_w, ctx) {
      const expected = ctx.raycast({ x: 0, y: 0, z: 5 }, { x: 0, y: 0, z: -1 })
      assert.equal(expected?.entity, 'wall')
      for (const z of [-1e200, -1e-12, -Number.MIN_VALUE, -Number.MAX_VALUE]) {
        assert.deepEqual(ctx.raycast({ x: 0, y: 0, z: 5 }, { x: 0, y: 0, z }), expected)
      }
      assert.throws(() => ctx.raycast({ x: 0, y: 0, z: 5 }, { x: 0, y: 0, z: 0 }), /non-zero length/)
    },
    update() {},
  }))
  session.start()
})

test('physics queries and moves refuse values that are not finite and leave the entity unchanged', () => {
  const session = new Session(defineGame({
    entities,
    start(w, ctx) {
      for (const shape of [
        { shape: 'box', x: 0, y: 0, z: 0, w: 1, h: 1, d: 1 },
        { shape: 'capsule', x: 0, y: 0, z: 0, radius: 1, height: 2 },
        { shape: 'cylinder', x: 0, y: 0, z: 0, radius: 1, height: 2 },
      ] as const) {
        assert.throws(() => ctx.overlap({ ...shape, angle: Number.NaN }), /query shape angle must be a finite number/)
        assert.throws(() => ctx.sweep({ ...shape, yaw: Number.POSITIVE_INFINITY }, { x: 1, y: 0, z: 0 }), /query shape yaw must be a finite number/)
      }
      w.a.x = 1e308
      assert.throws(() => ctx.moveAndSlide(w.a, { x: 1e308, y: 1, z: 0 }), /moveAndSlide: position of "a"/)
      assert.equal(w.a.x, 1e308)
      assert.equal(w.a.y, 0)
    },
    update() {},
  }))
  session.start()
})

test('physics changes only entities of its own world during start and update', () => {
  const other = new Session(defineGame({ entities, update() {} }))
  let saved: Context | undefined
  const session = new Session(defineGame({
    entities,
    start(w, ctx) {
      saved = ctx
      assert.throws(() => ctx.moveAndSlide(other.world.a, { x: 1, y: 0, z: 0 }), /unknown entity/)
      assert.throws(() => ctx.applyImpulse(other.world.a, { x: 1, y: 0, z: 0 }), /unknown entity/)
      ctx.applyImpulse(w.a, { x: 1, y: 0, z: 0 })
    },
    update() {},
  }))
  session.start()
  assert.ok(saved !== undefined)
  const ctx = saved
  const zero = { x: 0, y: 0, z: 0 }
  for (const change of [
    () => ctx.applyForce('a', zero),
    () => ctx.applyImpulse('a', zero),
    () => ctx.applyTorque('a', zero),
    () => ctx.moveAndSlide('a', zero),
  ]) assert.throws(change, /entity "a" is read-only here/)
  assert.equal(session.world.a.vx, 1)
  assert.equal(other.world.a.x, 3)
})
