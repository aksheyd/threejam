import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ROOT } from '../src/package.ts'
import { CLI } from './children.ts'

const run = (args: string[]) => {
  const env = { ...process.env }
  delete env.THREEJAM_METRICS
  return spawnSync(process.execPath, [CLI, ...args, '--format', 'json'], { cwd: ROOT, encoding: 'utf8', env })
}

test('new recognizes a project whose package.json starts with a byte order mark', () => {
  const dir = mkdtempSync(join(tmpdir(), 'threejam-manifest-'))
  try {
    writeFileSync(join(dir, 'package.json'), '\uFEFF{"name":"project","type":"module","dependencies":{"threejam":"0.0.8"}}')
    const result = run(['new', join(dir, 'game')])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(existsSync(join(dir, 'game', 'game.ts')), true)
    assert.equal(existsSync(join(dir, 'game', 'package.json')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an unreadable game folder and unreadable exported assets report permission errors', { skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'needs POSIX permissions of a user other than root' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'threejam-unreadable-'))
  const image = join(dir, 'image.svg')
  try {
    writeFileSync(join(dir, 'game.ts'), "import { defineGame } from 'threejam'\nexport default defineGame({ entities: {}, update() {} })\n")
    writeFileSync(image, '<svg xmlns="http://www.w3.org/2000/svg"/>')
    chmodSync(image, 0)
    const exported = run(['export', dir, '--out', join(dir, 'out.html')])
    assert.equal(exported.status, 1)
    assert.deepEqual(JSON.parse(exported.stdout), { code: 'IO_ERROR', message: 'couldn\'t read "image.svg" in the game\'s folder: permission denied' })
    chmodSync(dir, 0)
    const checked = run(['check', dir])
    assert.equal(checked.status, 1)
    assert.deepEqual(JSON.parse(checked.stdout), { code: 'IO_ERROR', message: `couldn't read ${dir.replaceAll('\\', '/')}: permission denied` })
  } finally {
    chmodSync(dir, 0o755)
    if (existsSync(image)) chmodSync(image, 0o644)
    rmSync(dir, { recursive: true, force: true })
  }
})
