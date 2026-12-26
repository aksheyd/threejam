import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { isSystemError } from '../src/fs-errors.ts'
import { engineFile } from '../src/package.ts'
import { threejam } from './children.ts'
import { folder } from './games.ts'

const game = (imports = '') => `${imports}
import { defineGame } from 'threejam'

export default defineGame({ entities: { a: { x: 0 } }, update() {} })
`

function sim(dir: string, ...args: string[]) {
  const run = threejam('sim', dir, '--ticks', '1', '--format', 'json', ...args)
  const json: unknown = JSON.parse(run.out)
  assert.ok(typeof json === 'object' && json !== null && !Array.isArray(json))
  return { ...run, json: Object.fromEntries(Object.entries(json)) as Record<string, unknown> }
}

test('games and drivers reach the engine only through the threejam import', () => {
  const internal = JSON.stringify(engineFile('guard'))
  const direct = sim(folder({ 'game.ts': game(`import ${internal}`) }))
  assert.equal(direct.code, 1, direct.out)
  assert.equal(direct.json.code, 'BUILD_ERROR')
  assert.match(String(direct.json.message), /a game may import only/)

  const dir = folder({ 'game.ts': game(''), 'bot.ts': `import ${internal}\nexport default () => []\n` })
  const driver = sim(dir, '--driver', join(dir, 'bot.ts'))
  assert.equal(driver.code, 1, driver.out)
  assert.equal(driver.json.code, 'BUILD_ERROR')
  assert.match(String(driver.json.message), /a game may import only/)

  const allowed = sim(folder({ 'game.ts': game('') }))
  assert.equal(allowed.code, 0, allowed.out)
})

test('a game entry cannot link into a separate driver folder', (t) => {
  const dir = resolve(folder({}))
  mkdirSync(join(dir, 'game'))
  mkdirSync(join(dir, 'driver'))
  writeFileSync(join(dir, 'driver', 'game.ts'), game(''))
  writeFileSync(join(dir, 'driver', 'bot.ts'), 'export default () => []\n')
  try {
    symlinkSync(join(dir, 'driver', 'game.ts'), join(dir, 'game', 'game.ts'))
  } catch (error) {
    if (process.platform === 'win32' && isSystemError(error) && error.code === 'EPERM') {
      t.skip('links need privileges on Windows')
      return
    }
    throw error
  }
  const run = sim(join(dir, 'game'), '--driver', join(dir, 'driver', 'bot.ts'))
  assert.equal(run.code, 1, run.out)
  assert.equal(run.json.code, 'BUILD_ERROR')
})

test('imports from unknown modules are refused', async () => {
  const { build } = await import('esbuild')
  const { confinePlugin, confineRoots, importerRole } = await import('../src/confine.ts')
  const dir = resolve(folder({ 'game.ts': game('') }))
  const roots = confineRoots({ game: dir, driver: undefined })
  assert.equal(importerRole('entry', roots, 'threejam'), 'engine')
  assert.equal(importerRole('page', roots, 'threejam'), 'engine')
  assert.equal(importerRole(join(dir, 'game.ts'), roots), 'game')
  assert.equal(importerRole(join(roots.engine, 'index.ts'), roots), 'engine')
  assert.equal(importerRole(join(resolve('/'), 'deps', 'node_modules', 'three', 'index.js'), roots), 'engine')
  assert.equal(importerRole('other', roots, 'threejam'), undefined)
  assert.equal(importerRole(join(resolve('/'), 'elsewhere', 'file.ts'), roots), undefined)
  await assert.rejects(
    build({
      entryPoints: ['unknown'],
      bundle: true,
      write: false,
      logLevel: 'silent',
      plugins: [
        {
          name: 'unknown',
          setup(b) {
            b.onResolve({ filter: /^unknown$/ }, () => ({ path: 'unknown', namespace: 'other' }))
            b.onLoad({ filter: /.*/, namespace: 'other' }, () => ({ contents: `import ${JSON.stringify(engineFile('guard'))}`, loader: 'ts' }))
          },
        },
        confinePlugin({ roots, seeds: [join(dir, 'game.ts')] }),
      ],
    }),
    /isn't part of the game, its driver, or ThreeJam/,
  )
})
