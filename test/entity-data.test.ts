import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Session } from '../src/engine.ts'
import { keyFromCode } from '../src/input.ts'
import { defineGame, group, listOf, maybe, oneOf, spawn, type ModelInfo, type Value } from '../src/index.ts'

test('custom fields and nested data keep names that objects inherit', () => {
  const nested: Value = Object.fromEntries([['__proto__', { count: 1 }], ['ok', 2]])
  const init = Object.fromEntries([
    ['toString', 5],
    ['constructor', 7],
    ['valueOf', 9],
    ['__proto__', 3],
    ['nested', nested],
    ['visible', false],
  ])
  const game = defineGame({
    entities: { items: group(1, () => init) },
    update(w, ctx) {
      const item = w.items[0]
      if (ctx.tick === 2) {
        Reflect.set(item, 'visible', false)
        spawn(w.items)
        return
      }
      spawn(w.items)
      Reflect.set(item, 'toString', 6)
      const data: unknown = Reflect.get(item, 'nested')
      assert.ok(typeof data === 'object' && data !== null)
      Reflect.set(data, '__proto__', { count: 4 })
    },
  })
  const session = new Session(game)
  const initial = Object.fromEntries([
    ['name', 'items[0]'],
    ['visible', false],
    ...Object.entries(init).filter(([key]) => key !== 'visible'),
  ])
  assert.deepEqual(session.state(), [initial])
  session.start()
  session.step([])
  const [changed] = session.state()
  assert.equal(changed.toString, 6)
  assert.deepEqual(changed.nested, Object.fromEntries([['__proto__', { count: 4 }], ['ok', 2]]))
  assert.equal(Object.getPrototypeOf(changed), Object.prototype)
  session.step([])
  assert.deepEqual(session.state(), [{ ...initial, visible: true }])
})

test('typed lists refuse holes wherever the list is assigned', () => {
  const holes = [1, 2, 3]
  delete holes[1]
  assert.throws(() => new Session(defineGame({ entities: { a: { list: listOf(0, holes) } }, update() {} })), /list\[1\] must be a finite number, got undefined/)
  const session = new Session(defineGame({
    entities: { a: { list: listOf(0, [1, 2, 3]) } },
    update(w) {
      w.a.list = holes
    },
  }))
  session.start()
  assert.throws(() => session.step([]), /list\[1\] must be a finite number, got undefined/)
  assert.deepEqual(session.state()[0].list, [1, 2, 3])
})

const point = { x: 0, y: 0, z: 0 }
const bounds = { min: point, max: point, size: point }
const animated: ModelInfo = { animations: [{ name: 'walk', duration: 1 }], bounds }
const still: ModelInfo = { animations: [], bounds }

test('a refused change to a camera or a model leaves the entity as it was', () => {
  assert.throws(
    () => new Session(defineGame({ entities: { camera: { near: -5, lens: 'perspective' } }, update() {} })),
    /near must be greater than 0 for a perspective camera, got -5/,
  )
  const session = new Session(
    defineGame({
      entities: {
        camera: { lens: 'orthographic', near: -5 },
        hero: { model: 'hero.glb', animation: 'walk' },
      },
      update(w, ctx) {
        assert.throws(() => void (w.camera.lens = 'perspective'), /near must be greater than 0/)
        assert.throws(() => void (w.hero.model = 'still.glb'), /no animation "walk"/)
        assert.throws(() => ctx.modelInfo('toString'), /no model "toString"/)
        assert.equal(ctx.modelInfo('hero.glb').animations[0].name, 'walk')
      },
    }),
    { models: { 'hero.glb': animated, 'still.glb': still } },
  )
  session.start()
  session.step([])
  assert.equal(session.world.camera.lens, 'orthographic')
  assert.equal(session.world.hero.model, 'hero.glb')
})

test('keyboard codes name only the keys the engine maps', () => {
  assert.equal(keyFromCode('ArrowUp'), 'Up')
  assert.equal(keyFromCode('KeyA'), 'A')
  for (const code of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) assert.equal(keyFromCode(code), undefined)
})

test('entities and their nested data keep their prototypes and stay extensible', () => {
  const session = new Session(defineGame({
    entities: { a: { obj: { x: 1 }, list: [1, 2] } },
    update(w) {
      assert.throws(() => Object.setPrototypeOf(w.a.obj, { z: 1 }), /obj keeps its prototype/)
      assert.throws(() => Object.setPrototypeOf(w.a.list, {}), /list keeps its prototype/)
      assert.throws(() => Object.setPrototypeOf(w.a, null), /keeps its prototype/)
      assert.throws(() => Object.setPrototypeOf(w, null), /keeps the prototype/)
      assert.throws(() => Object.preventExtensions(w.a.obj), /can't be frozen or sealed/)
      assert.throws(() => Object.preventExtensions(w.a), /can't be frozen or sealed/)
      assert.equal(Object.setPrototypeOf(w.a.obj, Object.prototype), w.a.obj)
      w.a.obj.x = 2
    },
  }))
  session.start()
  session.step([])
  assert.deepEqual(session.state()[0].obj, { x: 2 })
})

test('plain arrays refuse holes and keep working with array methods', () => {
  const holes: number[] = [1, 2, 3]
  delete holes[1]
  assert.throws(() => new Session(defineGame({ entities: { a: { list: holes } }, update() {} })), /list\[1\] must be/)
  const session = new Session(defineGame({
    entities: { a: { list: [1, 2, 3, 4], nested: { items: [] as Value[] } } },
    start(w) {
      const list = w.a.list
      assert.throws(() => void (w.a.list = holes), /list\[1\] must be/)
      assert.throws(() => delete list[1], /leave a gap/)
      assert.throws(() => void (list[8] = 8), /leave a gap/)
      assert.throws(() => void (list.length = 8), /grows only by adding items/)
      assert.throws(() => Reflect.set(list, 'extra', 1), /can't have "extra"/)
      assert.throws(() => void w.a.nested.items.push(holes), /nested.items\[0\]\[1\] must be/)
      assert.equal(list.pop(), 4)
      assert.equal(list.shift(), 1)
      list.unshift(0)
      list.splice(1, 1, 5, 6)
      list.reverse()
      list.sort((a, b) => a - b)
      assert.deepEqual([...list], [0, 3, 5, 6])
      list.length = 2
      list.push(7)
      w.a.nested.items.push(null, 'x', [1])
      assert.deepEqual([...w.a.nested.items], [null, 'x', [1]])
    },
    update() {},
  }))
  session.start()
  assert.deepEqual(session.state()[0].list, [0, 3, 7])
})

test('text draws only the letters and signs of the pixel font', () => {
  const game = (text: string) => defineGame({ entities: { label: { text } }, update() {} })
  assert.doesNotThrow(() => new Session(game('Hello, World! 0123')))
  for (const char of ['\u0131', '\u017f', 'é']) assert.throws(() => new Session(game(char)), /text can't draw/)
})

test('nested typed fields refuse invalid changes and keep their previous values', () => {
  const session = new Session(defineGame({
    entities: {
      a: {
        pairs: listOf([0, '', false] as [number, string, boolean], [[1, 'one', true]]),
        target: maybe({ x: 0, y: 0 }),
        modes: listOf(oneOf(['idle', 'run'])),
        nested: listOf(listOf(0)),
      },
    },
    start(w) {
      const a = w.a
      const pair = a.pairs[0]
      pair[0] = 5
      pair.length = 3
      a.target = { x: 2, y: 3 }
      a.target.x = 4
      a.modes.push('run')
      a.nested.push([1, 2])

      const refused: Array<[object, string, unknown, string]> = [
        [pair, '1', 5, 'pairs[0][1] must be a string, got 5'],
        [pair, '3', 5, 'pairs[0] holds [number, string, boolean], so it keeps 3 items'],
        [pair, 'length', 1, 'pairs[0] holds [number, string, boolean], so it keeps 3 items'],
        [a.target, 'x', 'bad', 'target.x must be a finite number, got "bad"'],
        [a.target, 'z', 1, 'target has no key "z"; it holds { x: number; y: number }'],
        [a.modes, '1', 'stop', 'modes[1] must be one of "idle", "run", got "stop"'],
        [a.nested[0], '2', 'x', 'nested[0][2] must be a finite number, got "x"'],
        [a, 'pairs', [[1, 'one', true], [2, 3, false]], 'pairs[1][1] must be a string, got 3'],
      ]
      for (const [object, key, value, message] of refused) {
        assert.throws(() => Reflect.set(object, key, value), { message: `entity "a": ${message}` })
      }
    },
    update() {},
  }))
  session.start()
  assert.deepEqual(session.state(), [{ name: 'a', pairs: [[5, 'one', true]], target: { x: 4, y: 3 }, modes: ['run'], nested: [[1, 2]] }])
})
