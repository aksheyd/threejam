import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { threejam } from './children.ts'
import { folder } from './games.ts'

const game = (update: string) => `import { defineGame } from 'threejam'

export default defineGame({
  entities: { a: { x: 0 } },
  update() {
    ${update}
  },
})
`

function sim(dir: string, ...args: string[]): { code: number | null; out: string; json: Record<string, unknown> } {
  const run = threejam('sim', dir, '--ticks', '1', '--format', 'json', ...args)
  const json: unknown = JSON.parse(run.out)
  assert.ok(typeof json === 'object' && json !== null && !Array.isArray(json))
  return { ...run, json: Object.fromEntries(Object.entries(json)) }
}

test('sim refuses a broken model in the game folder, as check does', () => {
  const dir = folder({ 'game.ts': game(''), 'broken.glb': 'broken' })
  const run = sim(dir)
  assert.equal(run.code, 1, run.out)
  assert.equal(run.json.code, 'GAME_ERROR')
  assert.match(String(run.json.message), /broken\.glb/)
})

test('errors keep their location and phase when the thrown value or its stack is unusual', () => {
  const thrown = sim(folder({ 'game.ts': game('throw Object.create(null)') }))
  assert.equal(thrown.code, 1, thrown.out)
  assert.equal(thrown.json.code, 'GAME_ERROR')
  assert.equal(thrown.json.message, 'a value that has no text (in update at tick 1)')

  const dir = folder({ 'game.ts': game("const error = new Error('bad url'); error.stack = 'Error: bad url\\n    at file://%zz/a.ts:1:1'; throw error") })
  const stack = sim(dir)
  assert.equal(stack.code, 1, stack.out)
  assert.deepEqual({ code: stack.json.code, message: stack.json.message }, { code: 'GAME_ERROR', message: 'bad url (in update at tick 1)' })

  const lines = sim(folder({ 'game.ts': game("throw new Error('first \\n\\n second')") }))
  assert.match(String(lines.json.message), /game\.ts:6: first second \(in update at tick 1\)$/)
})

test('errors in a game under node_modules keep their location, whatever their message holds', () => {
  const base = folder({})
  const dir = join(base, 'node_modules', 'inside')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'game.ts'), game("throw new Error('boom\\n    at /tmp/elsewhere.ts:99:1')"))
  const run = sim(dir)
  assert.equal(run.code, 1, run.out)
  assert.match(String(run.json.message), /node_modules\/inside\/game\.ts:6: boom/)
})
