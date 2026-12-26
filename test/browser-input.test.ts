import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { buildPage, serve } from '../src/serve.ts'
import { openPage } from '../src/shot.ts'
import { CHROME, testChrome, type TestChrome } from './chrome.ts'
import { folder } from './games.ts'

let shared: Promise<TestChrome> | undefined
after(async () => {
  await (await shared?.catch(() => undefined))?.close()
})

test('the page keeps shared keys and the first finger held, resets touch buttons on blur, and runs without audio', { skip: !CHROME && 'needs Chrome' }, async () => {
  const dir = folder({
    'game.ts': `import { defineGame } from 'threejam'

export default defineGame({
  pointerLock: true,
  entities: { out: { x: 0, shift: false, wKey: false, mouse: false } },
  update(w, ctx) {
    w.out.shift = ctx.input.held('Shift')
    w.out.wKey = ctx.input.held('W')
    w.out.mouse = ctx.input.held('Mouse')
    w.out.x = ctx.input.pointer.x
  },
})
`,
  })
  const page = await buildPage({ dir, config: { mode: 'run', seed: 0, token: 'test' } })
  const server = await serve({ page, token: 'test' })
  shared ??= testChrome()
  const tab = await (await shared).browser.newPage()
  const errors: string[] = []
  tab.on('pageerror', (error) => errors.push(String(error)))
  try {
    await tab.evaluateOnNewDocument(() => {
      Object.defineProperty(window, 'AudioContext', { value: function () { throw new Error('no audio') } })
      HTMLCanvasElement.prototype.requestPointerLock = () => Promise.reject(new Error('pointer lock denied'))
      const original = window.matchMedia.bind(window)
      window.matchMedia = (query: string) => {
        const result = original(query)
        if (query === '(pointer: coarse)') Object.defineProperty(result, 'matches', { value: true })
        return result
      }
    })
    await openPage(tab, server.url)
    await tab.waitForFunction('window.engine !== undefined', { timeout: 10_000 })

    const result = await tab.evaluate(() => {
      window.engine.pause()
      window.engine.reset()
      const key = (type: string, code: string) => window.dispatchEvent(new KeyboardEvent(type, { code }))
      const canvas = document.querySelector('canvas')!
      const box = canvas.getBoundingClientRect()
      const pointer = (type: string, id: number, fraction: number) =>
        canvas.dispatchEvent(new PointerEvent(type, {
          bubbles: true,
          pointerId: id,
          pointerType: 'touch',
          button: 0,
          buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1,
          clientX: box.left + box.width * fraction,
          clientY: box.top + box.height / 2,
        }))
      const read = () => {
        window.engine.step(1)
        const state = window.engine.state()[0]
        return { shift: state.shift, w: state.wKey, mouse: state.mouse, x: Math.round(Number(state.x) * 100) / 100 }
      }
      const out: unknown[] = []
      key('keydown', 'ShiftLeft')
      key('keydown', 'ShiftRight')
      key('keyup', 'ShiftLeft')
      out.push(read().shift)
      key('keyup', 'ShiftRight')
      out.push(read().shift)

      pointer('pointerdown', 1, 0.25)
      pointer('pointerdown', 2, 0.75)
      pointer('pointerup', 2, 0.75)
      out.push(read())
      pointer('pointerup', 1, 0.25)
      out.push(read().mouse)

      window.engine.step(3)
      assertThrowsReset()
      function assertThrowsReset() {
        const tick = window.engine.tick
        try {
          window.engine.reset({ drive: true })
          out.push('reset succeeded')
        } catch {
          out.push(window.engine.tick === tick)
        }
      }
      canvas.click()
      return out
    })
    assert.deepEqual(result, [true, false, { shift: false, w: false, mouse: true, x: -1 }, false, true])

    await tab.waitForSelector('button[data-key="W"]', { timeout: 10_000 })
    const touch = await tab.evaluate(() => {
      const button = document.querySelector<HTMLButtonElement>('button[data-key="W"]')!
      button.setPointerCapture = () => {}
      const event = (type: string, id: number) => button.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: id, pointerType: 'touch' }))
      const read = () => {
        window.engine.step(1)
        return window.engine.state()[0].wKey
      }
      const before = button.style.background
      event('pointerdown', 3)
      const pressed = [read(), button.style.background !== before]
      window.dispatchEvent(new Event('blur'))
      const blurred = [read(), button.style.background === before]
      event('pointerdown', 4)
      const again = read()
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW' }))
      event('pointerup', 4)
      const keyboard = read()
      window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyW' }))
      return [pressed, blurred, again, keyboard, read()]
    })
    assert.deepEqual(touch, [[true, true], [false, true], true, true, false])
    await new Promise((done) => setTimeout(done, 50))
    assert.deepEqual(errors, [])
  } finally {
    await tab.close()
    await server.close()
    await page.dispose()
  }
})
