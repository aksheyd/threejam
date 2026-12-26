import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { SEEDS_AT_ONCE } from '../src/load.ts'
import { spawnCli, stopTree } from './children.ts'
import { folder, game } from './games.ts'
import { trackSandboxes } from './mcp-sandboxes.ts'
import { until } from './until.ts'

test('an MCP client that cancels a call stops its simulations and leaves other calls running', async (t) => {
  const dir = folder({ 'game.ts': game({ update: 'for (;;) {}' }) })
  const tracked = trackSandboxes(t)
  const server = spawnCli(['--mcp'], t.signal, undefined, tracked.env)
  const exited = once(server, 'exit')
  let errors = ''
  server.stderr.setEncoding('utf8').on('data', (chunk: string) => void (errors += chunk))
  const replies = new Map<number, unknown>()
  createInterface({ input: server.stdout }).on('line', (line) => {
    const message = JSON.parse(line) as { id?: number }
    if (message.id !== undefined) replies.set(message.id, message)
  })
  const line = (message: object) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`
  const waiting = (what: string) => () => `${what}; sandboxes: ${JSON.stringify(tracked.read())}; replies: ${JSON.stringify([...replies.values()])}; stderr: ${errors}`
  try {
    server.stdin.write(line({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } }))
    await until(waiting('the server to start'), () => replies.has(1), 15_000)
    server.stdin.write(line({ method: 'notifications/initialized' }))
    // Leave one place in the pool for the other call when there is more than one place.
    const seeds = Math.max(1, Math.min(4, SEEDS_AT_ONCE - 1))
    // Both calls arrive in one write, and a later message is split across writes.
    server.stdin.write(
      line({ id: 2, method: 'tools/call', params: { name: 'sim', arguments: { dir, ticks: 1, seeds: `0-${seeds - 1}`, timeout: 60 } } }) +
      line({ id: 3, method: 'tools/call', params: { name: 'sim', arguments: { dir, ticks: 1, timeout: 60 } } }),
    )
    if (SEEDS_AT_ONCE > 1) {
      await until(waiting('both calls to start simulations'), () => tracked.running(2).length > 0 && tracked.running(3).length === 1, 15_000)
    } else {
      await until(waiting('a call to start a simulation'), () => tracked.running().length === 1, 15_000)
    }
    const cancel = line({ method: 'notifications/cancelled', params: { requestId: 2 } })
    server.stdin.write(cancel.slice(0, 12))
    server.stdin.write(cancel.slice(12))
    await until(waiting('the cancelled seeds to stop'), () => tracked.running(2).length === 0 && tracked.running(3).length === 1, 15_000)
    assert.deepEqual(tracked.running().map((sandbox) => sandbox.request), [3])
    server.stdin.write(line({ method: 'notifications/cancelled', params: { requestId: 3 } }))
    await until(waiting('the cancelled simulation to stop'), () => tracked.running().length === 0, 15_000)
    server.stdin.write(line({ id: 4, method: 'tools/call', params: { name: 'sim', arguments: { dir: 'games/pong', ticks: 1, only: 'ball', fields: 'x' } } }))
    await until(waiting('a later call to answer'), () => replies.has(4), 15_000)
    assert.match(JSON.stringify(replies.get(4)), /ball/)
    assert.equal(replies.has(2), false)
    assert.equal(replies.has(3), false)
  } finally {
    server.stdin.end()
    stopTree(server)
    await exited
  }
})
