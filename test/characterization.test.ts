import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { Session, defineGame, group, spawn } from '../src/index.ts'
import { describe } from '../src/load-errors.ts'
import { runGame } from '../src/load.ts'
import { typecheck } from '../src/typecheck.ts'
import type { EntityInit } from '../src/types.ts'
import { ROOT } from '../src/package.ts'
import { folder } from './games.ts'

// Exact results recorded before the engine modules were split; each value is the SHA-256 of a recorded trace.
const FIXTURE = new URL('./characterization.json', import.meta.url)
const expected = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, string>

function check(name: string, value: unknown): void {
  const text = JSON.stringify(value)
  const hash = createHash('sha256').update(text).digest('hex')
  assert.equal(hash, expected[name], name)
}

const shapes = ['box', 'sphere', 'capsule', 'cylinder'] as const

for (const linear of [true, false]) {
  test(`${linear ? 'linear' : 'rigid'} physics keeps the same motion, contacts, and queries`, () => {
    const entities: Record<string, EntityInit> = {
      floor: { y: -0.5, w: 20, h: 1, d: 20, shape: 'box', rigidbody: 'static', collider: 'box', vx: 0.5 },
      platform: { x: -4, y: 0.5, w: 2, h: 0.4, d: 2, shape: 'box', rigidbody: 'kinematic', collider: 'box', vx: 1 },
      rider: { x: -4, y: 1, w: 0.5, h: 0.5, d: 0.5, shape: 'box', rigidbody: 'dynamic', collider: 'box', lockRotation: true },
      zone: { x: 1, y: 1, w: 2, h: 2, d: 2, shape: 'box', collider: 'box', trigger: true },
    }
    for (let i = 0; i < 8; i++) {
      const shape = linear ? shapes[i % 2] : shapes[i % shapes.length]
      entities['b' + i] = {
        x: (i % 4) * 0.7, y: 0.6 + Math.floor(i / 4) * 1.3, z: (i % 3) * 0.2,
        w: 0.8, h: 1, d: 0.8, shape: shape === 'capsule' ? 'cylinder' : shape, collider: shape, rigidbody: 'dynamic',
        lockRotation: linear, vx: i % 2 === 0 ? 0.4 : -0.4, friction: 0.4, bounce: 0.2, linearDrag: i % 3 === 0 ? 0.5 : 0,
      }
    }
    const trace: unknown[] = []
    const session = new Session(defineGame({
      entities,
      update(_world, ctx) {
        if (ctx.tick === 10) {
          ctx.applyImpulse('b0', { x: 1, y: 2, z: 0 })
          ctx.applyForce('b1', { x: 0, y: 0, z: 30 })
        }
        if (ctx.tick % 15 === 0) {
          const queries = [-4, -1, 0, 0.7, 1.4, 2.1].map((x) => ({
            ray: ctx.raycastAll({ x, y: 5, z: 0 }, { x: 0, y: -1, z: 0 }),
            overlap: ctx.overlap({ shape: 'sphere', x, y: 0.5, z: 0, radius: 0.6 }, { includeTriggers: true }),
            sweep: ctx.sweep({ shape: 'box', x, y: 3, z: 0, w: 0.3, h: 0.3, d: 0.3 }, { x: 0.5, y: -3, z: 0 }),
            slide: ctx.slide({ shape: 'sphere', x, y: 2, z: 0, radius: 0.2 }, { x: 1, y: -2, z: 0 }),
          }))
          trace.push({ tick: ctx.tick, state: session.state(), queries })
        }
        trace.push([ctx.contacts, ctx.triggers])
      },
    }), { seed: 3 })
    session.start()
    for (let i = 0; i < 120; i++) session.step([])
    check(linear ? 'linear' : 'rigid', trace)
  })
}

test('entity data, spawning, and refused changes keep the same results', () => {
  const trace: unknown[] = []
  const session = new Session(defineGame({
    entities: {
      a: { x: 1, items: [1, 2, 3], data: { nested: { value: 'a' } }, parts: { child: { x: 2, shape: 'square' } } },
      many: group(2, (i) => ({ x: i, y: 0 })),
    },
    start(world) {
      const attempt = (change: () => unknown): void => {
        try {
          trace.push({ ok: change() ?? null })
        } catch (error) {
          trace.push({ error: error instanceof Error ? error.message : String(error) })
        }
      }
      attempt(() => world.a.items.push(4))
      attempt(() => world.a.items.splice(1, 1, 7))
      attempt(() => { world.a.data.nested.value = 'b' })
      attempt(() => Reflect.set(world.a, 'x', Number.NaN))
      attempt(() => Reflect.set(world.a, 'extra', 1))
      attempt(() => Reflect.deleteProperty(world.a.items, '0'))
      attempt(() => spawn(world.many, { x: 5 })?.x)
      attempt(() => spawn(world.many, { x: Number.POSITIVE_INFINITY })?.x)
      attempt(() => { world.a.parts.child.x = 4 })
      trace.push(JSON.parse(JSON.stringify(world)))
    },
    update() {},
  }))
  session.start()
  check('entities', { trace, state: session.state() })
})

test('loading reports simulation results, runtime errors, and type errors', async () => {
  const dir = resolve(folder({
    'game.ts': `import { defineGame } from 'threejam'
import { twice } from './helper.ts'
export default defineGame({
  entities: { a: { x: 0 } },
  update(world, ctx) {
    world.a.x = twice(world.a.x + 1)
    ctx.print('x', world.a.x)
    if (ctx.tick === 4) throw new Error('stopped')
  },
})
`,
    'helper.ts': 'export const twice = (n: number): number => n * 2\n',
  }))
  // Error messages print paths with forward slashes, also on Windows.
  const paths = [...new Set([dir, relative(ROOT, dir)].flatMap((path) => [path, path.split(sep).join('/')]))]
  const normal = (text: string): string => paths.reduce((out, path) => out.split(path).join('<game>'), text)
  const ok = await runGame(dir, { ticks: 3, seed: 1 })
  let failure = ''
  try {
    await runGame(dir, { ticks: 4, seed: 1 })
  } catch (error) {
    failure = normal(describe(error))
  }
  writeFileSync(join(dir, 'bad.ts'), "export const bad: number = 'bad'\n")
  const types = (await typecheck({ file: join(dir, 'bad.ts'), dom: false })).map(normal)
  assert.deepEqual(ok.logs.map((entry) => entry.text), ['x 2', 'x 6', 'x 14'])
  assert.match(failure, /game.ts:8: stopped/)
  assert.equal(types.length, 1)
  assert.deepEqual(ok.snapshots, [{ tick: 3, entities: [{ name: 'a', x: 14 }] }])
  assert.equal(failure, '<game>/game.ts:8: stopped (in update at tick 4)')
  assert.deepEqual(types, ["<game>/bad.ts:1: Type 'string' is not assignable to type 'number'."])
})
