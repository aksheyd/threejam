import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { exportGame } from '../src/export.ts'
import { openPage } from '../src/shot.ts'
import { CHROME, testChrome, withGamePage } from './chrome.ts'
import { folder } from './games.ts'

test('text wider than the largest texture keeps the pixels of its beginning and end', { skip: !CHROME && 'needs Chrome' }, async () => {
  const dir = folder({
    'game.ts': `import { defineGame } from 'threejam'
export default defineGame({
  background: '#000000',
  entities: { label: { text: 'ABC', size: 0.7, color: '#ffffff', align: 'left', x: -1.5, hud: true } },
  update(w, ctx) {
    const long = 'ABC' + ' '.repeat(5000) + 'XYZ'
    if (ctx.tick === 1) w.label.text = long
    if (ctx.tick === 2) { w.label.text = 'XYZ'; w.label.align = 'right'; w.label.x = 1.5 }
    if (ctx.tick === 3) w.label.text = long
  },
})
`,
    'view.ts': `import type { ViewFrame } from 'threejam'
export function draw({ objects }: ViewFrame): void {
  const material = objects.get('label')?.material
  if (material && !Array.isArray(material) && material.map) {
    const image = material.map.image as HTMLCanvasElement
    document.body.dataset.size = JSON.stringify([image.width, image.height])
  }
}
`,
  })
  await withGamePage(dir, async (tab) => {
    const frames = await tab.evaluate(() => {
      window.engine.pause()
      window.engine.reset()
      const read = () => {
        const canvas = document.querySelector('canvas')
        if (!canvas) throw new Error('no canvas')
        const copy = document.createElement('canvas')
        copy.width = canvas.width
        copy.height = canvas.height
        const context = copy.getContext('2d')
        if (!context) throw new Error('no context')
        context.drawImage(canvas, 0, 0)
        return { pixels: Array.from(context.getImageData(0, 0, copy.width, copy.height).data).filter((_, i) => i % 4 === 0), size: JSON.parse(document.body.dataset.size ?? '[]') as number[] }
      }
      const out = [read()]
      for (let tick = 1; tick <= 3; tick++) {
        window.engine.advanceTo(tick)
        out.push(read())
      }
      return out
    })
    for (const [short, long] of [[0, 1], [2, 3]]) {
      const lit = frames[short].pixels.filter((value) => value > 20).length
      assert.ok(lit > 100, `short label has ${lit} lit pixels`)
      const different = frames[short].pixels.filter((value, i) => Math.abs(value - frames[long].pixels[i]) > 40).length
      assert.ok(different < lit / 10, `${different} pixels differ between frames ${short} and ${long}`)
      assert.ok(frames[long].size[0] <= 1024 && frames[long].size[1] > 7, JSON.stringify(frames[long].size))
    }
  })
})

test('an exported page redraws at the new device pixel ratio when only that ratio changes', { skip: !CHROME && 'needs Chrome' }, async () => {
  const dir = folder({ 'game.ts': "import { defineGame } from 'threejam'\nexport default defineGame({ entities: {}, update() {} })\n" })
  const file = resolve(dir, 'ratio.html')
  await exportGame({ dir, out: file })
  const chrome = await testChrome()
  try {
    const tab = await chrome.browser.newPage()
    await tab.setViewport({ width: 400, height: 300, deviceScaleFactor: 1 })
    await openPage(tab, pathToFileURL(file).href)
    await tab.waitForFunction('window.engine !== undefined')
    assert.equal(await tab.evaluate(() => document.querySelector('canvas')?.width), 400)
    const cdp = await tab.createCDPSession()
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 300, deviceScaleFactor: 2, mobile: false })
    await tab.waitForFunction(() => document.querySelector('canvas')?.width === 800, { timeout: 5000 })
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 300, deviceScaleFactor: 1, mobile: false })
    await tab.waitForFunction(() => document.querySelector('canvas')?.width === 400, { timeout: 5000 })
  } finally {
    await chrome.close()
  }
})
