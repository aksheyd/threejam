import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SEEDS_AT_ONCE } from '../src/load.ts'
import { ROOT } from '../src/package.ts'
import { mcp } from './children.ts'
import { CHROME } from './chrome.ts'
import { folder } from './games.ts'
import { trackSandboxes } from './mcp-sandboxes.ts'
import { until } from './until.ts'

test('cancelling an MCP screenshot closes its Chrome and leaves another screenshot running', { skip: (!CHROME && 'needs Chrome') || (process.platform === 'win32' && 'ps lists the processes on macOS and Linux') }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'threejam-cancel-'))
  const dir = folder({
    'game.ts': "import { defineGame } from 'threejam'\nexport default defineGame({ entities: {}, update() {} })\n",
    'view.ts': "import type { ViewFrame } from 'threejam'\nexport function draw({ tick }: ViewFrame): void {\n  if (tick >= 1) for (;;) {}\n}\n",
  })
  // Both screenshots need to run at the same time.
  const env = SEEDS_AT_ONCE < 2 ? trackSandboxes(t, 2).env : process.env
  const server = mcp(t.signal, ROOT, { ...env, TMPDIR: temp })
  const chrome = () => {
    const { stdout } = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' })
    return stdout.split('\n').map((line) => line.trim().split(/\s+/)).filter(([, ppid, ...args]) => Number(ppid) === server.pid && args.join(' ').includes('--user-data-dir=')).map(([pid]) => Number(pid))
  }
  try {
    await server.ready
    const first = server.request('tools/call', { name: 'shot', arguments: { dir: join(ROOT, dir), at: '1', out: join(temp, 'first.png'), timeout: 60 } })
    void first
    await until('the first screenshot to start Chrome', () => chrome().length === 1, 20_000)
    const [cancelled] = chrome()
    const second = server.request('tools/call', { name: 'shot', arguments: { dir: join(ROOT, dir), at: '1', out: join(temp, 'second.png'), timeout: 60 } })
    void second
    await until('the second screenshot to start Chrome', () => chrome().length === 2, 20_000)
    const other = chrome().find((pid) => pid !== cancelled)
    server.notify('notifications/cancelled', { requestId: 2 })
    await until('the cancelled screenshot to close Chrome', () => !chrome().includes(cancelled), 10_000)
    assert.deepEqual(chrome(), [other])
    await until('the cancelled screenshot to remove its folders', () => readdirSync(temp).filter((name) => name.startsWith('threejam-chrome-')).length === 1, 10_000)
    server.notify('notifications/cancelled', { requestId: 3 })
    await until('the other screenshot to close Chrome', () => chrome().length === 0, 10_000)
    assert.equal(existsSync(join(temp, 'first.png')), false)
    assert.equal(existsSync(join(temp, 'second.png')), false)
    const normal = await server.request('tools/call', { name: 'shot', arguments: { dir: join(ROOT, dir), at: '0', out: join(temp, 'normal.png') } })
    assert.notEqual(normal.result?.isError, true, JSON.stringify(normal))
    assert.equal(existsSync(join(temp, 'normal.png')), true)
  } finally {
    server.close()
    rmSync(temp, { recursive: true, force: true })
  }
})
