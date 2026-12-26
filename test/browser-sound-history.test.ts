import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { exportGame } from '../src/export.ts'
import { openPage } from '../src/shot.ts'
import { CHROME, testChrome } from './chrome.ts'
import { folder } from './games.ts'

test('an exported page keeps its latest sounds and starts a new history on reset', { skip: !CHROME && 'needs Chrome' }, async () => {
  const dir = folder({
    'game.ts': `import { defineGame } from 'threejam'
export default defineGame({
  entities: {},
  update(w, ctx) {
    if (ctx.tick === 1) for (let i = 0; i < 10000; i++) ctx.play('blip')
    if (ctx.tick === 2) for (let i = 0; i < 1001; i++) ctx.play('coin')
  },
})
`,
  })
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
      e.step()
      const before = e.sounds().length
      e.step()
      const after = e.sounds()
      e.reset()
      return { before, after: after.length, first: after[0]?.name, last: after.at(-1)?.name, coins: after.filter((sound) => sound.name === 'coin').length, reset: e.sounds().length }
    })
    assert.deepEqual(result, { before: 10000, after: 10000, first: 'blip', last: 'coin', coins: 1001, reset: 0 })
  } finally {
    await chrome.close()
  }
})
