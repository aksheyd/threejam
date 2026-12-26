import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { Recording } from '../src/playtest.ts'
import { buildPage, serve } from '../src/serve.ts'
import { openPage } from '../src/shot.ts'
import { CHROME, testChrome } from './chrome.ts'
import { folder } from './games.ts'
import { until } from './until.ts'

const GAME = `import { defineGame } from 'threejam'
export default defineGame({
  entities: { out: { mouse: false, right: false, forward: false, space: false } },
  update(w, ctx) {
    w.out.mouse = ctx.input.held('Mouse')
    w.out.right = ctx.input.held('MouseRight')
    w.out.forward = ctx.input.held('W')
    w.out.space = ctx.input.held('Space')
  },
})
`

test('mouse and touch hold buttons independently, and a reset drops taps released before it', { skip: !CHROME && 'needs Chrome' }, async () => {
  const dir = folder({ 'game.ts': GAME })
  const recording = new Recording()
  const page = await buildPage({ dir, config: { mode: 'run', seed: 0, token: 'test', record: true } })
  let quits = 0
  const server = await serve({ page, token: 'test', recording, onQuit: () => { quits++ } })
  const chrome = await testChrome()
  try {
    const tab = await chrome.browser.newPage()
    await openPage(tab, server.url)
    await tab.waitForFunction('window.engine !== undefined', { timeout: 10_000 })
    const result = await tab.evaluate(() => {
      const engine = window.engine
      engine.pause()
      engine.reset()
      const canvas = document.querySelector('canvas')!
      const pointer = (type: string, pointerId: number, pointerType: string, button = 0, buttons = 0) =>
        canvas.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId, pointerType, button, buttons, clientX: 100, clientY: 100 }))
      const key = (type: string, code: string) => window.dispatchEvent(new KeyboardEvent(type, { code }))
      const read = () => {
        engine.step(1)
        const s = engine.state()[0]
        return ['mouse', 'right', 'forward', 'space'].filter((name) => s[name] === true).join(',')
      }
      const out: string[] = []
      pointer('pointerdown', 1, 'mouse', 0, 1)
      pointer('pointerdown', 2, 'touch', 0, 1)
      out.push(read())
      pointer('pointerup', 2, 'touch')
      out.push(read())
      pointer('pointermove', 1, 'mouse', 2, 3)
      out.push(read())
      pointer('pointermove', 1, 'mouse', 0, 2)
      out.push(read())
      pointer('pointerdown', 3, 'touch', 0, 1)
      out.push(read())
      pointer('pointercancel', 3, 'touch')
      out.push(read())
      pointer('pointerup', 1, 'mouse', 2, 0)
      out.push(read())

      key('keydown', 'Space')
      key('keyup', 'Space')
      key('keydown', 'KeyW')
      try {
        engine.reset({ drive: true })
        out.push('reset succeeded')
      } catch {
        // The failed reset keeps the previous session and its pending tap.
      }
      out.push(read())
      key('keydown', 'Space')
      key('keyup', 'Space')
      engine.reset()
      out.push(read())
      key('keyup', 'KeyW')
      out.push(read())
      return out
    })
    assert.deepEqual(result, [
      'mouse',
      'mouse',
      'mouse,right',
      'right',
      'mouse,right',
      'right',
      '',
      'forward,space',
      'forward',
      '',
    ])
    await until('the recording', () => recording.latest(page.build)?.ticks === 2)
    assert.deepEqual(recording.latest(page.build)?.changes.map(([tick, keys]) => [tick, keys]), [[1, ['W']], [2, []]])

    await tab.evaluate(() => {
      window.close = () => {}
      for (let i = 0; i < 2; i++) window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape' }))
    })
    await until('the page to quit', () => quits > 0)
    assert.equal(await tab.evaluate(() => document.body.innerText), 'Session ended.')
    assert.equal(quits, 1)
  } finally {
    await chrome.close()
    await server.close()
    await page.dispose()
  }
})

test('a watched page reports a deleted game file once and recovers when it returns', async () => {
  const dir = folder({ 'game.ts': GAME })
  const file = join(dir, 'game.ts')
  const reports: string[][] = []
  const page = await buildPage({ dir, config: { mode: 'run', seed: 0, token: 'test' }, onRebuild: (errors) => reports.push(errors) })
  try {
    rmSync(file)
    await until('the missing game to be reported', () => reports.length > 0)
    assert.equal(reports[0].length, 1)
    assert.match(reports[0][0], /has no game\.ts/)
    writeFileSync(file, GAME)
    await until('the restored game', () => reports.length > 1)
    assert.deepEqual(reports[1], [])
  } finally {
    await page.dispose()
  }
})
