import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { exportGame } from '../src/export.ts'
import { ROOT } from '../src/package.ts'
import { buildPage } from '../src/serve.ts'
import { folder } from './games.ts'

const plain = "import { defineGame } from 'threejam'\nexport default defineGame({ entities: {}, update() {} })\n"
const parser = "import { defineGame, parseGlb } from 'threejam'\nexport default defineGame({ entities: {}, start() { try { parseGlb('empty.glb', new Uint8Array()) } catch (error) { console.log(error) } }, update() {} })\n"

async function exported(dir: string): Promise<string> {
  const out = join(resolve(dir), 'out.html')
  await exportGame({ dir, out, seed: 1 })
  return readFileSync(out, 'utf8')
}

test('exported games include only the model and development code they use', async () => {
  const model = "the model's skin names joint "
  const parserMarker = "doesn't start like a GLB"
  const escaped = (text: string, marker: string) => text.includes(marker) || text.includes(marker.replaceAll("'", "\\'"))

  const without = await exported(folder({ 'game.ts': plain }))
  for (const marker of ['Session ended.', '/events?token=', '/record?', 'THREEJAM_EXPORT']) assert.equal(without.includes(marker), false, marker)
  assert.equal(escaped(without, model), false)
  assert.equal(escaped(without, parserMarker), false)

  const withModel = await exported(folder({ 'game.ts': plain, 'hero.glb': readFileSync(join(ROOT, 'games', 'skyhop', 'hero.glb')) }))
  assert.equal(escaped(withModel, model), true)
  assert.equal(escaped(withModel, parserMarker), true)
  assert.equal(withModel.includes('Session ended.'), false)

  const withParser = await exported(folder({ 'game.ts': parser }))
  assert.equal(escaped(withParser, model), false)
  assert.equal(escaped(withParser, parserMarker), true)

  const page = await buildPage({ dir: folder({ 'game.ts': plain }), config: { mode: 'run', seed: 0, token: 'token', record: true } })
  try {
    const bundle = new TextDecoder().decode(page.bundle)
    for (const marker of ['Session ended.', '/events?token=', '/record?']) assert.ok(bundle.includes(marker), marker)
    assert.equal(escaped(bundle, model), true)
  } finally {
    await page.dispose()
  }
})
