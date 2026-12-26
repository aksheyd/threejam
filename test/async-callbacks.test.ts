import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runGame } from '../src/load.ts'
import { threejam } from './children.ts'
import { folder } from './games.ts'

for (const phase of ['start', 'update']) {
  test(`the sandbox refuses an asynchronous ${phase}, as the browser does`, async () => {
    const callbacks = phase === 'start' ? 'async start() {}, update() {}' : 'async update() {}'
    const dir = folder({ 'game.ts': `import { defineGame } from 'threejam'\nexport default defineGame({ entities: {}, ${callbacks} })\n` })
    await assert.rejects(runGame(dir, { ticks: 1 }), /start and update must not be async, since game time only moves in ticks/)
    for (const args of [['check', dir], ['sim', dir, '--ticks', '1']]) {
      const result = threejam(...args)
      assert.equal(result.code, 1, result.out)
      assert.match(result.out, /start and update must not be async/)
    }
  })
}
