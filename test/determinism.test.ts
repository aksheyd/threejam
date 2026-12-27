import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Session, defineGame, simulate } from '../src/index.ts'

test('engine copies keep their data when a game replaces structuredClone', () => {
  const game = defineGame({
    entities: { a: { list: [1, 2] } },
    update(_w, ctx) {
      if (ctx.tick === 1) Reflect.set(globalThis, 'structuredClone', () => [99])
    },
  })
  const whole = simulate(game, { ticks: 2, every: 1 })
  assert.deepEqual(whole.snapshots.at(-1)?.entities[0].list, [1, 2])
  const session = new Session(game)
  session.start()
  session.step([])
  session.step([])
  assert.deepEqual(session.state()[0].list, [1, 2])
})

test('each session keeps its own changes to guarded built-ins', () => {
  const a = new Session(defineGame({
    entities: { a: { seen: 0 } },
    update(w, ctx) {
      if (ctx.tick === 1) Math.sin = () => 123
      w.a.seen = Math.sin(0)
    },
  }))
  a.start()
  a.step([])
  const b = new Session(defineGame({
    entities: { b: { seen: 0 } },
    update(w) {
      w.b.seen = Math.sin(0)
    },
  }))
  b.start()
  b.step([])
  a.step([])
  assert.equal(a.world.a.seen, 123)
  assert.equal(b.world.b.seen, 0)
  assert.equal(Math.sin(0), 0)
})

test('dates refuse objects that convert to strings depending on the time zone', () => {
  const session = new Session(defineGame({
    entities: { a: { x: 0 } },
    start() {
      let calls = 0
      const local = {
        [Symbol.toPrimitive]() {
          calls++
          return 'December 25, 2020 10:00'
        },
      }
      assert.throws(() => Reflect.construct(Date, [local]), /ISO 8601/)
      assert.equal(calls, 1)
      assert.throws(() => Reflect.apply(Date.parse, Date, [local]), /ISO 8601/)
      assert.equal(calls, 2)
      const iso = { toString: () => '2024-01-01T00:00:00Z', valueOf: () => '2024-01-01T00:00:00Z' }
      assert.equal(new Date(iso as unknown as string).toISOString(), '2024-01-01T00:00:00.000Z')
      const original = new Date(1000)
      assert.equal(new Date(original).getTime(), 1000)
      assert.equal(new Date(5).getTime(), 5)
      assert.equal(Date.parse('2024-01-01T00:00:00Z'), Date.UTC(2024, 0, 1))
    },
    update() {},
  }))
  session.start()
})

test('a whole simulation keeps its session guard raised across ticks', () => {
  const original = Object.getOwnPropertyDescriptor
  let calls = 0
  const game = defineGame({
    entities: { a: { count: 0 } },
    update(w, ctx) {
      if (ctx.tick === 1) Math.sin = () => 7
      w.a.count += Math.sin(0)
    },
  })
  Object.getOwnPropertyDescriptor = function (...args: Parameters<typeof original>) {
    calls++
    return original(...args)
  }
  try {
    assert.equal(simulate(game, { ticks: 100 }).world.a.count, 700)
  } finally {
    Object.getOwnPropertyDescriptor = original
  }
  assert.ok(calls < 1000, `${calls} property descriptor reads`)
  assert.equal(Math.sin(0), 0)
})

test('nested sessions restore the outer session overrides', () => {
  const inner = new Session(defineGame({
    entities: { a: { seen: -1 } },
    update(w) {
      w.a.seen = Math.sin(0)
    },
  }))
  inner.start()
  const outer = simulate(defineGame({
    entities: { a: { seen: 0 } },
    update(w) {
      Math.sin = () => 5
      inner.step([])
      w.a.seen = Math.sin(0)
    },
  }), { ticks: 2 })
  assert.equal(outer.world.a.seen, 5)
  assert.equal(inner.world.a.seen, 0)
})

test('a game that replaces color validation does not change colors in the next session', () => {
  const original = String.prototype.toLowerCase
  try {
    simulate(defineGame({
      entities: { a: { color: 'white' } },
      update(w) {
        String.prototype.toLowerCase = () => 'red'
        w.a.color = 'patched-color'
        String.prototype.toLowerCase = original
      },
    }), { ticks: 1 })
  } finally {
    String.prototype.toLowerCase = original
  }
  assert.throws(() => simulate(defineGame({
    entities: { a: { color: 'white' } },
    update(w) {
      w.a.color = 'patched-color'
    },
  }), { ticks: 1 }), /color must be a CSS color/)
})
