import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Session, defineGame, listOf } from '../src/index.ts'

test('typed lists refuse deletion that leaves a gap and still remove items with array methods', () => {
  const session = new Session(defineGame({
    entities: { a: { list: listOf(0, [1, 2, 3, 4, 5]) } },
    start(w) {
      assert.throws(() => delete w.a.list[1], /can't delete list\[1\].*leave a gap/)
      assert.throws(() => delete w.a.list[4], /can't delete list\[4\].*leave a gap/)
      assert.equal(Reflect.deleteProperty(w.a.list, '99'), true)
      assert.deepEqual([...w.a.list], [1, 2, 3, 4, 5])
      assert.equal(w.a.list.pop(), 5)
      assert.equal(w.a.list.shift(), 1)
      assert.deepEqual(w.a.list.splice(0, 1, 7), [2])
      assert.deepEqual([...w.a.list], [7, 3, 4])
      const other = [8, 9]
      assert.equal(w.a.list.pop.call(other), 9)
      assert.deepEqual(other, [8])
      assert.throws(() => w.a.list.splice(0, 0, Number.NaN), /finite number/)
      assert.throws(() => delete w.a.list[0], /leave a gap/)
    },
    update() {},
  }))
  session.start()
})

test('converting the arguments of splice cannot delete an item and leave a gap', () => {
  const session = new Session(defineGame({
    entities: { a: { list: listOf(0, [1, 2, 3]) } },
    start(w) {
      const list = w.a.list
      const sly = {
        valueOf() {
          delete list[1]
          return 0
        },
      }
      assert.throws(() => list.splice(sly as unknown as number, 0), /can't delete list\[1\]/)
      assert.throws(() => list.splice(0, sly as unknown as number), /can't delete list\[1\]/)
      assert.deepEqual([...list], [1, 2, 3])
      assert.deepEqual(list.splice(-1), [3])
      assert.deepEqual(list.splice(0, 1, 5, 6), [1])
      assert.deepEqual([...list], [5, 6, 2])
    },
    update() {},
  }))
  session.start()
})

test('converting the arguments of splice on a plain array cannot delete an item and leave a gap', () => {
  const session = new Session(defineGame({
    entities: { a: { list: [1, 2, 3] } },
    start(w) {
      const list = w.a.list
      const sly = {
        valueOf() {
          delete list[1]
          return 0
        },
      }
      assert.throws(() => list.splice(sly as unknown as number, 0), /can't delete list\[1\]/)
      assert.throws(() => list.splice(0, sly as unknown as number), /can't delete list\[1\]/)
      assert.deepEqual([...list], [1, 2, 3])
      assert.deepEqual(list.splice(-1), [3])
      assert.deepEqual(list.splice(0, 1, 5, 6), [1])
      assert.deepEqual([...list], [5, 6, 2])
    },
    update() {},
  }))
  session.start()
})
