import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import * as api from '../src/index.ts'
import { runGame } from '../src/load.ts'
import { ROOT } from '../src/package.ts'
import { CHROME, withGamePage } from './chrome.ts'
import { folder } from './games.ts'

const GAME = `import * as api from 'threejam'
import * as again from 'threejam'
import { defineGame, DT } from 'threejam'

export default defineGame({
  entities: { out: { namespace: '' } },
  start(world) {
    world.out.namespace = JSON.stringify({
      names: Object.getOwnPropertyNames(api),
      esModule: '__esModule' in api,
      same: api === again,
      dt: DT === api.DT,
      internals: [typeof __threejamEngine, typeof __threejamGame, typeof __threejamAPI, typeof getAPI].join(','),
    })
  },
  update() {},
})
`

test('a game imports the public engine namespace in simulation', async () => {
  const dir = resolve(folder({ 'game.ts': GAME }))
  const simulated = (await runGame(dir, { ticks: 1 })).snapshots[0].entities.find((entity) => entity.name === 'out')?.namespace
  assert.equal(typeof simulated, 'string')
  const parsed: unknown = JSON.parse(String(simulated))
  assert.deepEqual(parsed, { names: Object.keys(api).sort(), esModule: false, same: true, dt: true, internals: 'undefined,undefined,undefined,undefined' })
})

test('a game imports the same engine namespace in the browser', { skip: !CHROME && 'needs Chrome' }, async () => {
  const dir = resolve(folder({ 'game.ts': GAME }))
  const simulated = (await runGame(dir, { ticks: 1 })).snapshots[0].entities.find((entity) => entity.name === 'out')?.namespace
  const browser = await withGamePage(dir, async (tab) => tab.evaluate(() => {
    window.engine.reset({ seed: 0 })
    window.engine.advanceTo(1)
    return window.engine.state()
  }))
  assert.equal(browser.find((entity) => entity.name === 'out')?.namespace, simulated)
})

test('a source checkout rebuilds the engine bundle after its engine files change', () => {
  const dir = resolve(folder({}))
  const copy = join(dir, 'engine')
  mkdirSync(copy)
  cpSync(join(ROOT, 'src'), join(copy, 'src'), { recursive: true })
  cpSync(join(ROOT, 'package.json'), join(copy, 'package.json'))
  const gameDir = resolve(folder({
    'game.ts': `import * as api from 'threejam'
export default api.defineGame({
  entities: { out: { extra: '' } },
  start(world) { world.out.extra = String(Reflect.get(api, 'EXTRA')) },
  update() {},
})
`,
  }))
  const script = join(dir, 'run.mjs')
  writeFileSync(script, `
import { appendFileSync } from 'node:fs'
import { runGame } from ${JSON.stringify(pathToFileURL(join(copy, 'src', 'load.ts')).href)}
const read = async () => (await runGame(${JSON.stringify(gameDir)}, { ticks: 1 })).snapshots[0].entities.find((entity) => entity.name === 'out').extra
console.log(await read())
appendFileSync(${JSON.stringify(join(copy, 'src', 'index.ts'))}, "\\nexport const EXTRA = 'changed'\\n")
console.log(await read())
`)
  const run = spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8', timeout: 60_000 })
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.deepEqual(run.stdout.trim().split(/\r?\n/), ['undefined', 'changed'])
})
