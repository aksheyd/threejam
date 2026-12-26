import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Session, defineGame } from '../src/index.ts'

test('circular values with no prototype can be printed and give the usual error when assigned', () => {
  const value: Record<string, unknown> = Object.create(null)
  value.self = value
  const printed = new Session(defineGame({ entities: { d: { x: 0 } }, update(_w, ctx) { ctx.print(value) } }))
  printed.start()
  printed.step([])
  assert.deepEqual(printed.logs, [{ tick: 1, text: 'a value that has no text' }])

  const assigned = new Session(defineGame({
    entities: { d: { x: 0 } },
    update(w) { Reflect.set(w.d, 'x', value) },
  }))
  assigned.start()
  assert.throws(() => assigned.step([]), /x must be a finite number, got a value that has no text/)
  assert.equal(assigned.world.d.x, 0)
})
