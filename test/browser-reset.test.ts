import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CHROME, withGamePage } from './chrome.ts'
import { folder } from './games.ts'

test('browser reset refuses scripted input without ticks and keeps the previous session when start fails', { skip: !CHROME && 'needs Chrome' }, async () => {
  const dir = folder({
    'game.ts': `import { defineGame } from 'threejam'
export default defineGame({
  entities: { s: { mode: 0, held: false, seen: '' } },
  start(w) {
    if (w.s.mode === 1) throw new Error('cannot start')
    if (w.s.mode === 2) {
      Reflect.set(globalThis, 'resetGlobal', 'set')
      Reflect.set(globalThis, 'innerWidth', 'custom')
    }
  },
  update(w, ctx) {
    w.s.held = ctx.input.held('Space')
    w.s.seen = String(Reflect.get(globalThis, 'resetGlobal')) + ',' + String(Reflect.get(globalThis, 'innerWidth'))
  },
})
`,
  })
  await withGamePage(dir, async (tab) => {
    const result = await tab.evaluate(() => {
      const e = window.engine
      e.pause()
      e.reset({ seed: 1, set: ['s.mode=2'] })
      e.step()
      const first = e.state('s')[0]
      const errors: string[] = []
      for (const options of [{ hold: ['Space'] }, { hold: ['bad'] }, { seed: 4, set: ['s.mode=1'] }]) {
        try {
          e.reset(options)
          errors.push('none')
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error))
        }
      }
      const kept = { seed: e.seed, tick: e.tick, global: Reflect.get(globalThis, 'resetGlobal') }
      e.reset({ seed: 2, ticks: 3, hold: ['Space'] })
      e.step()
      const second = e.state('s')[0]
      return { first, errors, kept, second }
    })
    assert.equal(result.first.seen, 'set,custom')
    assert.match(result.errors[0], /engine\.reset needs ticks with hold/)
    assert.match(result.errors[1], /engine\.reset needs ticks with hold/)
    assert.match(result.errors[2], /cannot start/)
    assert.deepEqual(result.kept, { seed: 1, tick: 1, global: 'set' })
    assert.equal(result.second.held, true)
    assert.equal(result.second.seen, 'undefined,undefined')
  })
})
