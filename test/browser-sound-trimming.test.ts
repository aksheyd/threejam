import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { parseGame, simulate } from '../src/engine.ts'
import { exportGame } from '../src/export.ts'
import { openPage } from '../src/shot.ts'
import { CHROME, testChrome } from './chrome.ts'
import { folder } from './games.ts'

test('trimming browser sounds does not call array methods a game replaced', { skip: !CHROME && 'needs Chrome' }, async () => {
  const dir = folder({
    'game.ts': `import { defineGame } from 'threejam'
let calls = 0
export default defineGame({
  entities: { state: { calls: 0 } },
  update(w, ctx) {
    if (ctx.tick === 1) {
      const splice = Array.prototype.splice
      Array.prototype.splice = function (this: unknown[], ...args: [number, number?]) {
        calls++
        return Reflect.apply(splice, this, args)
      }
      for (let i = 0; i < 11001; i++) ctx.play('blip')
    }
    if (ctx.tick === 2) ctx.play('coin')
    if (ctx.tick === 3) w.state.calls = calls
  },
})
`,
  })
  const game = parseGame(Reflect.get(await import(pathToFileURL(resolve(dir, 'game.ts')).href), 'default'))
  const expected = simulate(game, { ticks: 3 })
  const file = resolve(dir, 'sounds.html')
  await exportGame({ dir, out: file })
  const chrome = await testChrome()
  try {
    const tab = await chrome.browser.newPage()
    await openPage(tab, pathToFileURL(file).href)
    await tab.waitForFunction('window.engine !== undefined')
    const result = await tab.evaluate(() => {
      const e = window.engine
      e.pause()
      e.reset()
      e.step(3)
      const sounds = e.sounds()
      return { state: e.state(), length: sounds.length, last: sounds[sounds.length - 1]?.name }
    })
    assert.deepEqual(result.state, JSON.parse(JSON.stringify(expected.snapshots[0].entities)))
    assert.equal(result.length, 10001)
    assert.equal(result.last, 'coin')
  } finally {
    await chrome.close()
  }
})
