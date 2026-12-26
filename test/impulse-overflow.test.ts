import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Session, defineGame } from '../src/index.ts'

test('an impulse that would make a velocity infinite is refused and changes nothing', () => {
  const session = new Session(defineGame({
    entities: {
      a: { shape: 'box', rigidbody: 'dynamic', collider: 'box', vx: 1e308 },
      b: { shape: 'box', x: 3, rigidbody: 'dynamic', collider: 'box', mass: 1e-320 },
      c: { shape: 'box', x: 6, rigidbody: 'dynamic', collider: 'box' },
    },
    gravity: { x: 0, y: 0, z: 0 },
    start(w, ctx) {
      assert.throws(() => ctx.applyImpulse(w.a, { x: 1e308, y: 1, z: 0 }), /applyImpulse.*isn't finite/)
      assert.deepEqual([w.a.vx, w.a.vy, w.a.vz], [1e308, 0, 0])
      assert.throws(() => ctx.applyImpulse(w.b, { x: 1, y: 0, z: 0 }), /applyImpulse.*isn't finite/)
      assert.equal(w.b.vx, 0)
      assert.throws(() => ctx.applyImpulse(w.c, { x: 0, y: 1e308, z: 0 }, { x: 1e308, y: 0, z: 0 }), /applyImpulse.*isn't finite/)
      assert.deepEqual([w.c.vx, w.c.vy, w.c.vz, w.c.vYaw, w.c.vPitch, w.c.vAngle], [0, 0, 0, 0, 0, 0])
      ctx.applyImpulse(w.c, { x: 1, y: 0, z: 0 }, { x: 6, y: 0.5, z: 0 })
      assert.equal(w.c.vx, 1)
      assert.notEqual(w.c.vAngle, 0)
    },
    update() {},
  }))
  session.start()
})
