import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Session, defineGame, group, spawn } from '../src/index.ts'

test('a failed spawn leaves the member and its parts as they were', () => {
  const game = defineGame({
    entities: {
      bullets: group(1, () => ({ x: 0, w: 1, h: 1, visible: false, data: { count: 0 }, parts: { tip: { x: 0, w: 1, h: 1 } } })),
    },
    start(w) {
      const b = w.bullets[0]
      b.x = 2
      b.data.count = 3
      b.parts.tip.x = 4
      assert.throws(() => spawn(w.bullets, { x: 5, w: -1 }), /w must be greater than 0/)
      assert.deepEqual([b.visible, b.x, b.w, b.data.count, b.parts.tip.x], [false, 2, 1, 3, 4])
      assert.equal(spawn(w.bullets, { x: 6 }), b)
      assert.deepEqual([b.visible, b.x, b.data.count, b.parts.tip.x], [true, 6, 0, 0])
    },
    update() {},
  })
  new Session(game).start()
})

test('entities refuse names that another entity or part already has', () => {
  assert.throws(
    () => new Session(defineGame({ entities: { 'a[0]': { x: 1 }, a: group(1, () => ({ x: 2 })) }, update() {} })),
    /two entities are named "a\[0\]"/,
  )
  assert.throws(
    () => new Session(defineGame({ entities: { ship: { x: 1, parts: { wing: { x: 0, w: 1, h: 1 } } }, 'ship.parts.wing': { x: 2 } }, update() {} })),
    /two entities are named "ship\.parts\.wing"/,
  )
  const session = new Session(defineGame({ entities: { a: group(2, (i) => ({ x: i })) }, update() {} }))
  assert.deepEqual(session.state().map((e) => e.name), ['a[0]', 'a[1]'])
})
