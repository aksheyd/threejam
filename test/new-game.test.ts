import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { createGame } from '../src/new.ts'

const made: string[] = []
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })))

function folder(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'threejam-new-'))
  made.push(dir)
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
  return dir
}

test('new creates a standalone project unless an enclosing project provides ThreeJam', () => {
  const unrelated = folder({ 'package.json': JSON.stringify({ name: 'threejam' }) })
  const created = createGame(join(unrelated, 'game'))
  assert.equal(created.standalone, true)
  assert.deepEqual(readdirSync(created.folder).sort(), ['game.test.ts', 'game.ts', 'package.json', 'tsconfig.json'])

  const project = folder({ 'package.json': JSON.stringify({ name: 'project', dependencies: { threejam: '*' } }) })
  assert.equal(createGame(join(project, 'game')).standalone, false)

  const long = createGame(join(unrelated, 'a'.repeat(220)))
  const manifest = JSON.parse(readFileSync(join(long.folder, 'package.json'), 'utf8')) as { name: string }
  assert.equal(manifest.name.length, 214)

  writeFileSync(join(created.folder, 'game.ts'), 'kept')
  assert.throws(() => createGame(created.folder), /already exists/)
  assert.equal(readFileSync(join(created.folder, 'game.ts'), 'utf8'), 'kept')
})
