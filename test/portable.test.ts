import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { ROOT } from '../src/package.ts'

test('physics code uses only portable math', () => {
  for (const file of ['physics.ts', 'linear-pairs.ts', 'collision.ts', 'physics-queries.ts', 'rigid.ts', 'gjk.ts', 'joints.ts', 'manifold.ts', 'body.ts', 'space.ts']) {
    const text = readFileSync(join(ROOT, 'src', file), 'utf8')
    const code = text.replace(/\/\/.*$/gm, '')
    assert.doesNotMatch(code, /Math\.(sin|cos|tan|asin|acos|atan|atan2|pow|hypot|exp|log|cbrt)\b/, file)
    assert.doesNotMatch(code, /\*\*/, file)
  }
})
