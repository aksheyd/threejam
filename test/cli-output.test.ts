import assert from 'node:assert/strict'
import { test } from 'node:test'
import { threejam } from './children.ts'
import { folder } from './games.ts'

test('sim prints large whole numbers as they are and --fields takes only fields the entities have', () => {
  const dir = folder({
    'game.ts': `import { defineGame } from 'threejam'

export default defineGame({
  entities: { a: { big: 1e306, small: -1e306, fraction: 0.123456, list: [1e304, -0] } },
  update() {},
})
`,
  })
  const run = threejam('sim', dir, '--ticks', '0', '--format', 'json')
  assert.equal(run.code, 0, run.out)
  const result: unknown = JSON.parse(run.out)
  assert.ok(typeof result === 'object' && result !== null && 'entities' in result)
  assert.deepEqual(result.entities, [{ name: 'a', big: 1e306, small: -1e306, fraction: 0.1235, list: [1e304, 0] }])
  const missing = threejam('sim', dir, '--ticks', '0', '--fields', 'toString', '--format', 'json')
  assert.equal(missing.code, 1, missing.out)
  assert.match(missing.out, /--fields \\"toString\\" isn't a field of any printed entity/)
})
