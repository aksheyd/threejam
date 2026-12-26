import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { ROOT } from '../src/package.ts'
import { socketFolder } from '../src/chrome.ts'
import { mcp } from './children.ts'
import { CHROME } from './chrome.ts'
import { folder, game } from './games.ts'
import { until } from './until.ts'

test('an MCP server killed during a screenshot removes its screenshot folders', { skip: !CHROME && 'needs Chrome' }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'threejam-kill-'))
  const unrelated = join(temp, 'threejam-chrome-other')
  mkdirSync(unrelated)
  const dir = folder({
    'game.ts': game({ update: '' }),
    'view.ts': `import type { ViewFrame } from 'threejam'
export function draw({ tick }: ViewFrame): void {
  if (tick === 2) while (true) {}
}
`,
  })
  const server = mcp(t.signal, ROOT, { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp })
  try {
    await server.ready
    void server.request('tools/call', { name: 'shot', arguments: { dir: resolve(dir), at: '1,2', out: join(temp, 'frame.png'), timeout: 60 } })
    await until(() => `the first screenshot frame; ${server.details()}`, () => existsSync(join(temp, 'frame-001.png')), 30_000)
    const profile = readdirSync(temp).find((name) => name.startsWith(`threejam-chrome-${server.pid}_`))
    assert.ok(profile !== undefined)
    const socket = socketFolder(join(temp, profile))
    const important = join(temp, 'important')
    mkdirSync(important)
    writeFileSync(join(important, 'important.txt'), 'keep')
    const fake = join(temp, `threejam-chrome-${server.pid}_evil`)
    mkdirSync(fake, { mode: 0o700 })
    writeFileSync(join(fake, 'threejam-temp'), important)
    server.kill('SIGKILL')
    await server.exited
    await until(() => `the killed server to remove its screenshot folders; left: ${readdirSync(temp).join(', ')}`, () => {
      const left = readdirSync(temp).filter((name) => !name.startsWith('frame'))
      return left.length === 3 && left.includes('threejam-chrome-other') && left.includes('important') && left.includes(`threejam-chrome-${server.pid}_evil`) && (socket === undefined || !existsSync(socket))
    }, 10_000)
    assert.equal(existsSync(join(important, 'important.txt')), true)
  } finally {
    server.close()
    rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('an MCP server killed while removing a finished screenshot leaves no temporary folder', { skip: process.platform !== 'linux' ? 'Linux gives Chrome a separate temporary folder' : !CHROME && 'needs Chrome' }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'threejam-kill-'))
  const preload = join(temp, 'kill.cjs')
  writeFileSync(preload, `
const fs = require('node:fs');
const path = require('node:path');
const remove = fs.rmSync;
fs.rmSync = function (file, options) {
  const result = remove.call(this, file, options);
  if (typeof file === 'string' && path.basename(file).startsWith('threejam-chrome-' + process.pid + '_')) {
    process.kill(process.pid, 'SIGKILL');
  }
  return result;
};
require('node:module').syncBuiltinESMExports();
`)
  const dir = folder({ 'game.ts': game({ update: '' }) })
  const server = mcp(t.signal, ROOT, { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp, NODE_OPTIONS: `--require=${preload}` })
  try {
    await server.ready
    void server.request('tools/call', { name: 'shot', arguments: { dir: resolve(dir), at: '1', out: join(temp, 'frame.png'), timeout: 60 } }).catch(() => {})
    await until(() => `the server to be killed during cleanup; ${server.details()}`, () => existsSync(join(temp, 'frame.png')), 30_000)
    await server.exited
    await until(() => `the killed server to remove its temporary folders; left: ${readdirSync(temp).join(', ')}`, () => {
      return readdirSync(temp).sort().join(',') === 'frame.png,kill.cjs'
    }, 10_000)
  } finally {
    server.close()
    rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
