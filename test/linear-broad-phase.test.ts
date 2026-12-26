import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Session, defineGame } from '../src/index.ts'
import type { EntityInit } from '../src/types.ts'

function run(extra: number) {
  const entities: Record<string, EntityInit> = {
    wall: { x: 0, y: 0, w: 1, h: 4, d: 4, shape: 'box', collider: 'box', rigidbody: 'static' },
    a: { x: 0.4, y: 0, w: 1, h: 1, d: 1, shape: 'box', collider: 'box', rigidbody: 'dynamic', lockRotation: true },
    b: { x: 1.45, y: 0, w: 1, h: 1, d: 1, shape: 'box', collider: 'box', rigidbody: 'dynamic', lockRotation: true },
    c: { x: 2.5, y: 0, w: 1, h: 1, d: 1, shape: 'box', collider: 'box', rigidbody: 'dynamic', lockRotation: true },
    platform: { x: 10, y: 0, vx: -2, w: 1, h: 1, d: 1, shape: 'box', collider: 'box', rigidbody: 'kinematic' },
    block: { x: 9, y: 0, w: 1, h: 1, d: 1, shape: 'box', collider: 'box', rigidbody: 'static' },
    zone: { x: 3, y: 0, w: 1, h: 3, d: 3, shape: 'box', collider: 'box', trigger: true },
  }
  for (let i = 0; i < extra; i++) {
    entities['far' + i] = { x: 100 + i * 3, y: 0, w: 1, h: 1, d: 1, shape: 'box', collider: 'box', rigidbody: i % 2 === 0 ? 'dynamic' : 'static', lockRotation: true }
  }
  const trace: unknown[] = []
  const session = new Session(defineGame({
    entities,
    update(_world, ctx) {
      trace.push(JSON.stringify([ctx.contacts, ctx.triggers]))
    },
  }), { seed: 1 })
  session.start()
  for (let i = 0; i < 60; i++) session.step([])
  const world = session.state()
  return { trace, bodies: ['wall', 'a', 'b', 'c', 'platform', 'block', 'zone'].map((name) => world.find((entity) => entity.name === name)) }
}

test('linear physics with many bodies gives the same contacts as a small world', () => {
  const small = run(0)
  const large = run(40)
  assert.deepEqual(large, small)
  assert.ok(small.trace.some((entry) => String(entry).includes('"trigger":"zone"')))
})
