import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { ROOT } from '../src/package.ts'
import { folder } from './games.ts'

// THREEJAM_COMPAT_ROOT runs these fixtures against another checkout, such as the last public release.
const target = resolve(process.env.THREEJAM_COMPAT_ROOT ?? ROOT)
const node = (await import(pathToFileURL(join(target, 'src', 'node.ts')).href)) as typeof import('../src/node.ts')
const engine = (await import(pathToFileURL(join(target, 'src', 'index.ts')).href)) as typeof import('../src/index.ts')

test('library games rebuilt from their fields keep running with shared callbacks', async () => {
  const shared = (world: { a: { x: number } }) => {
    world.a.x += 1
  }
  const holder = Symbol.for('threejam.test.compatibility')
  Reflect.set(globalThis, holder, shared)
  try {
    for (const name of ['first', 'second']) {
      const dir = resolve(folder({ 'notes.txt': name }))
      writeFileSync(join(dir, `${name}.svg`), '<svg xmlns="http://www.w3.org/2000/svg"/>')
      writeFileSync(
        join(dir, 'game.ts'),
        `import { defineGame } from ${JSON.stringify(pathToFileURL(join(target, 'src', 'node.ts')).href)}\nexport default defineGame({ entities: { a: { x: 0 } }, update: Reflect.get(globalThis, Symbol.for('threejam.test.compatibility')) })\n`,
      )
      await import(pathToFileURL(join(dir, 'game.ts')).href)
    }
    const rebuilt = Object.fromEntries(Object.entries({ entities: { a: { x: 0 } }, update: shared })) as { entities: { a: { x: number } }; update: typeof shared }
    assert.equal(node.simulate(rebuilt, { ticks: 3 }).world.a.x, 3)
  } finally {
    Reflect.deleteProperty(globalThis, holder)
  }
})

test('dense arrays, sprites, and physics queries keep their existing results', () => {
  const results: unknown[] = []
  const game = engine.defineGame({
    sprites: { dot: { rows: ['#'] } },
    entities: {
      data: { items: [1, 2, 3] },
      pic: { x: 0, y: 3, w: 1, h: 1, image: 'dot' },
      wall: { x: 2, y: 0, z: 0, w: 1, h: 1, d: 1, shape: 'box', collider: 'box' },
    },
    start(world, ctx) {
      world.data.items.push(4)
      world.data.items.splice(0, 1)
      world.data.items.pop()
      results.push([...world.data.items])
      for (const mask of [-1, 0xffffffff, 1]) {
        results.push(ctx.raycast({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { mask })?.entity ?? null)
      }
      results.push(ctx.raycast({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { ignore: ['wall'] })?.entity ?? null)
    },
    update() {},
  })
  engine.simulate(game, { ticks: 1 })
  assert.deepEqual(results, [[2, 3], 'wall', 'wall', 'wall', null])
})

test('games import the public package and load models from their folder', () => {
  const dir = resolve(folder({}))
  copyFileSync(join(ROOT, 'games', 'skyhop', 'hero.glb'), join(dir, 'hero.glb'))
  writeFileSync(
    join(dir, 'game.ts'),
    "import { defineGame } from 'threejam'\nexport default defineGame({ entities: { hero: { model: 'hero.glb' } }, update(world, ctx) { ctx.print(ctx.modelInfo('hero.glb').animations.length > 0) } })\n",
  )
  const run = spawnSync(process.execPath, [join(target, 'src', 'cli.ts'), 'sim', dir, '--ticks', '1', '--format', 'json'], { cwd: target, encoding: 'utf8', timeout: 60_000 })
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.match(run.stdout, /true/)
})

test('workflows import functions that the source modules export', async () => {
  const workflows = join(ROOT, '.github', 'workflows')
  let checked = 0
  for (const file of readdirSync(workflows)) {
    const text = readFileSync(join(workflows, file), 'utf8')
    for (const match of text.matchAll(/const\s*\{([^}]+)\}\s*=\s*await import\(['"](\.\/[^'"]+)['"]\)/g)) {
      const module = (await import(pathToFileURL(join(ROOT, match[2])).href)) as Record<string, unknown>
      for (const name of match[1].split(',').map((part) => part.trim()).filter(Boolean)) {
        assert.equal(typeof module[name], 'function', `${file}: ${match[2]} exports no ${name}`)
        checked++
      }
    }
  }
  assert.ok(checked > 0)
})
