import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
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
    server.kill('SIGKILL')
    await server.exited
    await until(() => `the killed server to remove its screenshot folders; left: ${readdirSync(temp).join(', ')}`, () => {
      const left = readdirSync(temp).filter((name) => !name.startsWith('frame'))
      return left.length === 1 && left[0] === 'threejam-chrome-other' && (socket === undefined || !existsSync(socket))
    }, 10_000)
  } finally {
    server.close()
    rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
