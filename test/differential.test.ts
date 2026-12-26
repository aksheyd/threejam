import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { runGame } from '../src/load.ts'
import { ROOT } from '../src/package.ts'
import { buildPage, serve } from '../src/serve.ts'
import { openPage } from '../src/shot.ts'
import { CHROME as chrome, testChrome } from './chrome.ts'

const TMP = join(ROOT, 'test', '.tmp')
mkdirSync(TMP, { recursive: true })
const dir = mkdtempSync(join(TMP, 'differential-'))
after(() => rmSync(dir, { recursive: true, force: true }))

const GAME = `import { defineGame, group, spawn } from 'threejam'

const shapes = ['box', 'sphere', 'capsule', 'cylinder'] as const

export default defineGame({
  entities: {
    floor: { y: -1, w: 12, h: 1, d: 12, shape: 'box', rigidbody: 'static', collider: 'box' },
    zone: { y: 0, w: 2, h: 2, d: 2, shape: 'box', rigidbody: 'static', collider: 'box', trigger: true },
    bodies: group(36, (i) => ({
      x: (i % 6) * 0.7 - 1.75,
      y: 0.5 + Math.floor(i / 6) * 0.9,
      z: (i % 3) * 0.3,
      w: 0.6, h: 0.6, d: 0.6,
      shape: shapes[i % shapes.length] === 'capsule' ? 'cylinder' : shapes[i % shapes.length],
      rigidbody: 'dynamic',
      collider: shapes[i % shapes.length],
      history: [0, 'start', null],
      data: { count: 0, nested: { values: [1, 2] } },
    })),
    out: { trace: '', globals: '' },
  },
  update(world: any, ctx: any) {
    for (let n = 0; n < 3; n++) {
      const body = world.bodies[Math.floor(ctx.random() * world.bodies.length)]
      const action = Math.floor(ctx.random() * 8)
      try {
        if (action === 0) body.history.push(ctx.tick)
        else if (action === 1) body.history.shift()
        else if (action === 2) body.history.splice(0, 1, ctx.random(), 'x')
        else if (action === 3) body.data.nested.values.length = 0
        else if (action === 4) body.data.nested.values.push(ctx.tick)
        else if (action === 5) delete body.history[0]
        else if (action === 6) body.history[body.history.length + 2] = 1
        else ctx.applyImpulse(body, { x: ctx.random() - 0.5, y: 0.5, z: ctx.random() - 0.5 })
      } catch (error: any) {
        world.out.trace = String(error.message)
      }
    }
    if (ctx.tick % 15 === 0) spawn(world.bodies, { x: ctx.random() * 2 - 1, y: 4 })
    const body = world.bodies[ctx.tick % world.bodies.length]
    body.visible = ctx.tick % 11 !== 0
    const x = ctx.random() * 4 - 2
    const hit = ctx.raycast({ x, y: 8, z: 0 }, { x: 0, y: -1, z: 0 })
    const overlap = ctx.overlap({ shape: 'sphere', x, y: 1, z: 0, radius: 1 })
    world.out.trace += '|' + (hit ? hit.entity : '-') + ':' + overlap.length + ':' + ctx.contacts.length + ':' + ctx.triggers.length
    if (world.out.trace.length > 400) world.out.trace = world.out.trace.slice(-400)
    if (ctx.tick === 1) {
      // A page can't remove these four; every other global is the same in both.
      const fixed = ['document', 'location', 'top', 'window']
      world.out.globals = Object.getOwnPropertyNames(globalThis).filter((name) => !fixed.includes(name) && typeof Reflect.get(globalThis, name) !== 'undefined').sort().join(',')
    }
  },
})
`

test('generated physics and data changes reach the same state in sim and in a page, also after a reset', { skip: !chrome && 'needs Chrome', timeout: 120_000 }, async () => {
  writeFileSync(join(dir, 'game.ts'), GAME)
  const page = await buildPage({ dir, config: { mode: 'shot' } })
  const server = await serve({ page })
  const browser = await testChrome()
  try {
    const tab = await browser.browser.newPage()
    await openPage(tab, server.url)
    await tab.waitForFunction('window.engine !== undefined')
    for (const seed of [0, 3, 17, 0]) {
      const expected = (await runGame(dir, { seed, ticks: 90 })).snapshots[0].entities
      const actual = await tab.evaluate((seed) => {
        window.engine.reset({ seed })
        const step = seed % 2 === 0 ? 1 : 90
        for (let tick = step; tick <= 90; tick += step) window.engine.advanceTo(tick)
        return window.engine.state()
      }, seed)
      assert.deepEqual(actual, expected, `seed ${seed}`)
      assert.equal(expected.filter((entity) => entity.name.startsWith('bodies[')).length, 36)
      assert.ok(String(expected.find((entity) => entity.name === 'out')?.globals).split(',').includes('Array'))
    }
  } finally {
    await browser.close()
    await server.close()
    await page.dispose()
  }
})
