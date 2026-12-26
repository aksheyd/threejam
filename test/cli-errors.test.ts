import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { lookMoves, schedule } from '../src/input.ts'
import { createGame } from '../src/new.ts'
import { replaceFile } from '../src/output.ts'
import { ROOT } from '../src/package.ts'
import { CLI, threejam } from './children.ts'
import { folder, game } from './games.ts'

test('screenshots drop open-ended input spans that start after the captured tick', () => {
  const keys = schedule({ press: [], hold: ['W@5-', 'A@1-'], ticks: 1, clip: true })
  assert.deepEqual([...keys(1)], ['A'])
  const look = lookMoves({ look: ['0.1,0@5-', '0,0.2@1'], ticks: 1, clip: true })
  assert.deepEqual(look(1), { x: 0, y: 0.2 })
  assert.throws(() => schedule({ press: [], hold: ['W@5-3'], ticks: 10, clip: true }), /ends before it starts/)
  assert.throws(() => schedule({ press: [], hold: ['W@5-'], ticks: 1, clip: false }), /after --ticks/)
})

test('check reports type errors in a folder whose name holds a carriage return or a line separator', { skip: process.platform === 'win32' && 'Windows refuses these characters in file names' }, () => {
  const base = resolve(folder({}))
  for (const name of ['cr\rdir', 'ls\u2028dir']) {
    const dir = join(base, name)
    mkdirSync(dir)
    writeFileSync(join(dir, 'game.ts'), `const bad: number = 'bad'\n${game({ update: '' })}`)
    const run = threejam('check', dir, '--format', 'json')
    assert.equal(run.code, 1, run.out)
    assert.equal((JSON.parse(run.out) as { code: string }).code, 'TYPE_ERROR')
  }
})

test('sim keeps large fractional numbers that rounding cannot represent more coarsely', () => {
  const dir = folder({ 'game.ts': game({ fields: 'x: 4503599627370495.5, y: 0.123456', update: '' }) })
  const run = threejam('sim', dir, '--ticks', '0', '--only', 'ball', '--fields', 'x,y', '--format', 'json')
  assert.equal(run.code, 0, run.out)
  const data = JSON.parse(run.out) as { entities: Array<{ x: number; y: number }> }
  assert.equal(data.entities[0].x, 4503599627370495.5)
  assert.equal(data.entities[0].y, 0.1235)
})

test('replacing a file with a long name writes the whole file and leaves no temporary file', () => {
  const dir = resolve(folder({}))
  const file = join(dir, `${'r'.repeat(240)}.ts`)
  replaceFile(file, 'first')
  replaceFile(file, 'second')
  assert.equal(readFileSync(file, 'utf8'), 'second')
  assert.deepEqual(readdirSync(dir), [`${'r'.repeat(240)}.ts`])
})

test('new sees the project behind a symbolic link to one of its folders', { skip: process.platform === 'win32' && 'links need privileges on Windows' }, () => {
  const base = resolve(folder({}))
  const project = join(base, 'project')
  mkdirSync(join(project, 'games'), { recursive: true })
  writeFileSync(join(project, 'package.json'), JSON.stringify({ type: 'module', devDependencies: { threejam: '*' } }))
  symlinkSync(join(project, 'games'), join(base, 'link'))
  const created = createGame(join(base, 'link', 'fresh'))
  assert.equal(created.standalone, false)
  assert.deepEqual(readdirSync(join(project, 'games', 'fresh')).sort(), ['game.test.ts', 'game.ts'])
})

test('new removes a file it could only partly write', { skip: process.platform !== 'linux' && 'the shell limits file size on Linux' }, () => {
  const base = resolve(folder({}))
  const dir = join(base, 'limited')
  const run = spawnSync('/bin/sh', ['-c', 'ulimit -f 1; trap "" XFSZ; exec "$@"', 'sh', process.execPath, CLI, 'new', dir, '--format', 'json'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 })
  assert.equal(run.status, 1, run.stdout + run.stderr)
  assert.deepEqual(readdirSync(dir), [])
  assert.equal(createGame(dir).files.includes('game.ts'), true)
})

test('skills add prints only structured data to stdout when asked for JSON', () => {
  const base = resolve(folder({}))
  const run = spawnSync(process.execPath, [CLI, 'skills', 'add', '--no-global', '--format', 'json'], {
    cwd: base,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, HOME: base, USERPROFILE: base },
  })
  assert.equal(run.status, 0, run.stdout + run.stderr)
  const data = JSON.parse(run.stdout) as { skills: string[] }
  assert.ok(data.skills.length > 0)
  assert.match(run.stderr, /skills synced/)
})
