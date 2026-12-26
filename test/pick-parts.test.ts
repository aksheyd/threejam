import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Session, defineGame, pick, simulate } from '../src/index.ts'

test('pick selects the parts of an entity and leaves out separate entities with similar names', () => {
  const game = defineGame({
    entities: {
      foo: { x: 0, parts: { a: { w: 1 }, 'b.parts.c': { w: 1 } } },
      'foo.parts': { x: 1 },
      'foo.partsX': { x: 2, parts: [{ w: 1 }] },
    },
    update() {},
  })
  const { snapshots } = simulate(game, { ticks: 0 })
  const names = (only: string) => pick(snapshots[0].entities, only).map((entity) => entity.name)
  assert.deepEqual(names('foo'), ['foo', 'foo.parts.a', 'foo.parts.b.parts.c'])
  assert.deepEqual(names('foo.partsX'), ['foo.partsX', 'foo.partsX.parts[0]'])
  assert.deepEqual(names('foo.parts'), ['foo.parts'])
  const copied: typeof snapshots[0]['entities'] = JSON.parse(JSON.stringify(snapshots[0].entities))
  for (const only of ['foo', 'foo.partsX', 'foo.parts', 'f*', 'foo.parts.a']) {
    assert.deepEqual(pick(copied, only), pick(snapshots[0].entities, only))
  }
})

test('a missing part in an array of parts fails with the part and what it must be', () => {
  const parts: { w: number }[] = [{ w: 1 }]
  parts.length = 2
  assert.throws(
    () => new Session(defineGame({ entities: { a: { parts } }, update() {} })),
    /entity "a\.parts\[1\]" must be an object of fields, got undefined/,
  )
})
