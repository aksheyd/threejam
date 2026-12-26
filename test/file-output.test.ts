import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { IoError } from '../src/errors.ts'
import { isSystemError } from '../src/fs-errors.ts'
import { exportGame } from '../src/export.ts'
import { replaceFile, saveFile } from '../src/output.ts'
import { checkRecordingPlace, savePlaytest } from '../src/playtest.ts'
import { ROOT } from '../src/package.ts'
import { folder } from './games.ts'

const GAME = `import { defineGame } from 'threejam'
export default defineGame({ entities: { a: { w: 1, h: 1, image: 'a.svg' } }, update() {} })
`

test('replacing a file keeps its permissions', { skip: process.platform === 'win32' && 'POSIX permissions' }, () => {
  const dir = folder({ 'private.ts': 'old', 'shared.ts': 'old' })
  for (const [name, mode] of [['private.ts', 0o600], ['shared.ts', 0o640]] as const) {
    const file = join(dir, name)
    chmodSync(file, mode)
    replaceFile(file, 'new')
    assert.equal(readFileSync(file, 'utf8'), 'new')
    assert.equal(statSync(file).mode & 0o777, mode)
  }
})

test('a recording cannot become the game or its view', () => {
  const dir = folder({ 'game.ts': GAME })
  const session = { build: 0, id: 'a', seed: 0, changes: [], ticks: 1 }
  for (const name of ['game.ts', 'view.ts']) {
    assert.throws(() => checkRecordingPlace(join(dir, name), dir), /name another file/)
    assert.throws(() => savePlaytest({ file: join(dir, name), dir, session }), /name another file/)
  }
  assert.equal(existsSync(join(dir, 'view.ts')), false)
  mkdirSync(join(dir, 'recordings'))
  assert.doesNotThrow(() => checkRecordingPlace(join(dir, 'recordings', 'view.ts'), dir))
  assert.match(savePlaytest({ file: join(dir, 'playtest.ts'), dir, session }), /Saved the playtest/)
})

test('export reports an unreadable image as an input or output error', { skip: process.platform === 'win32' && 'POSIX permissions' }, async () => {
  const dir = folder({ 'game.ts': GAME, 'a.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>' })
  const image = join(dir, 'a.svg')
  chmodSync(image, 0o000)
  try {
    await assert.rejects(exportGame({ dir, out: resolve(dir, 'out.html') }), (error: unknown) => {
      assert.ok(error instanceof IoError)
      assert.match(error.message, /couldn't read "a.svg"/)
      return true
    })
  } finally {
    chmodSync(image, 0o644)
  }
})

test('a server that cannot start releases the page and lets the process end', async () => {
  const dir = folder({ 'game.ts': `import { defineGame } from 'threejam'\nexport default defineGame({ entities: {}, update() {} })\n` })
  const occupied = createServer()
  await new Promise<void>((done) => occupied.listen(0, '127.0.0.1', done))
  try {
    const address = occupied.address()
    assert.ok(address !== null && typeof address === 'object')
    const serve = pathToFileURL(join(ROOT, 'src', 'serve.ts')).href
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { play } from ${JSON.stringify(serve)};
      try {
        for await (const line of play({ dir: ${JSON.stringify(resolve(dir))}, window: false, port: ${address.port} })) console.log(line);
      } catch (error) {
        console.log('failed');
      }
    `], { encoding: 'utf8', timeout: 15_000 })
    assert.equal(result.error, undefined)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /failed/)
  } finally {
    await new Promise<void>((done) => occupied.close(() => done()))
  }
})

test('saving an export or screenshot replaces the whole file', () => {
  const dir = resolve(folder({ 'out.html': 'old' }))
  const file = join(dir, 'out.html')
  if (process.platform === 'win32') {
    saveFile(file, 'new')
    assert.equal(readFileSync(file, 'utf8'), 'new')
  } else {
    chmodSync(file, 0o600)
    const reader = openSync(file, 'r')
    try {
      saveFile(file, 'new')
      assert.equal(readFileSync(reader, 'utf8'), 'old')
      assert.equal(readFileSync(file, 'utf8'), 'new')
      assert.equal(statSync(file).mode & 0o777, 0o600)
    } finally {
      closeSync(reader)
    }
  }
  assert.deepEqual(readdirSync(dir), ['out.html'])
})

test('saving an export or screenshot follows symbolic links', (t) => {
  const dir = resolve(folder({ 'out.html': 'new' }))
  const file = join(dir, 'out.html')
  const link = join(dir, 'link.html')
  try {
    symlinkSync('out.html', link)
  } catch (error) {
    if (process.platform === 'win32' && isSystemError(error) && error.code === 'EPERM') {
      t.skip('links need privileges on Windows')
      return
    }
    throw error
  }
  saveFile(link, 'through link')
  assert.equal(lstatSync(link).isSymbolicLink(), true)
  assert.equal(readFileSync(file, 'utf8'), 'through link')
  const dangling = join(dir, 'dangling.html')
  symlinkSync('created.html', dangling)
  saveFile(dangling, 'created')
  assert.equal(lstatSync(dangling).isSymbolicLink(), true)
  assert.equal(readFileSync(join(dir, 'created.html'), 'utf8'), 'created')
  if (process.getuid?.() !== 0) {
    try {
      chmodSync(file, 0o400)
      assert.throws(() => saveFile(link, 'refused'), IoError)
      assert.equal(readFileSync(file, 'utf8'), 'through link')
    } finally {
      // Windows refuses to remove a read-only file.
      chmodSync(file, 0o600)
    }
  }
  assert.deepEqual(readdirSync(dir).sort(), ['created.html', 'dangling.html', 'link.html', 'out.html'])
})

test('saving an export writes an existing writable file in a folder that takes no new files', { skip: (process.platform === 'win32' && 'POSIX permissions') || (process.getuid?.() === 0 && 'root writes in any folder') }, () => {
  const dir = resolve(folder({}))
  const locked = join(dir, 'locked')
  mkdirSync(locked)
  const file = join(locked, 'out.html')
  writeFileSync(file, 'old')
  chmodSync(locked, 0o555)
  try {
    saveFile(file, 'new')
    assert.equal(readFileSync(file, 'utf8'), 'new')
    assert.throws(() => saveFile(join(locked, 'missing.html'), 'new'), IoError)
    assert.deepEqual(readdirSync(locked), ['out.html'])
  } finally {
    chmodSync(locked, 0o755)
  }
})
