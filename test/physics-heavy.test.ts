import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Session, defineGame } from '../src/index.ts'

test('heavy bodies leave overlapping floors and return to their joints', () => {
  for (const lockRotation of [true, false]) {
    for (const mass of [1, 1e12, 1e14, 1e16]) {
      const contact = new Session(defineGame({
        gravity: 0,
        entities: {
          floor: { shape: 'box', w: 10, h: 1, d: 10, y: -0.5, rigidbody: 'static', collider: 'box' },
          box: { shape: 'box', w: 1, h: 1, d: 1, y: 0.3, rigidbody: 'dynamic', collider: 'box', mass, lockRotation },
        },
        update() {},
      }))
      contact.start()
      for (let i = 0; i < 30; i++) contact.step([])
      assert.ok(Math.abs(contact.world.box.y - 0.5) < 0.01, `mass ${mass}, locked ${lockRotation}: y ${contact.world.box.y}`)

      const joined = new Session(defineGame({
        gravity: 0,
        entities: { box: { shape: 'box', w: 1, h: 1, d: 1, rigidbody: 'dynamic', collider: 'box', mass, lockRotation } },
        joints: { fixed: { kind: 'fixed', a: 'box', anchor: { x: 0, y: 0, z: 0 } } },
        update(w, ctx) {
          if (ctx.tick === 1) {
            w.box.x = 1
            if (!lockRotation) w.box.angle = 0.5
          }
        },
      }))
      joined.start()
      for (let i = 0; i < 30; i++) joined.step([])
      const { x, angle } = joined.world.box
      assert.ok(Math.abs(x) < 0.01 && Math.abs(angle) < 0.01, `mass ${mass}, locked ${lockRotation}: x ${x}, angle ${angle}`)
    }
  }
})
