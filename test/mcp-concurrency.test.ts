import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { SEEDS_AT_ONCE } from '../src/load.ts'
import { ROOT } from '../src/package.ts'
import { mcp, type Reply } from './children.ts'
import { folder, game } from './games.ts'
import { trackSandboxes } from './mcp-sandboxes.ts'
import { until } from './until.ts'

const order = (a: number | null, b: number | null) => (a ?? 0) - (b ?? 0)

test('individual MCP simulations share a concurrency limit, and cancelling calls frees their places', async (t) => {
  const dir = join(ROOT, folder({ 'game.ts': game({ update: 'for (;;) {}' }) }))
  // Three places leave two other simulations running when one is cancelled, without starting as many simulations as the machine has threads.
  const limit = Math.min(3, SEEDS_AT_ONCE)
  const tracked = trackSandboxes(t, limit)
  const server = mcp(t.signal, ROOT, tracked.env)
  const waiting = (what: string) => () => `${what}; sandboxes: ${JSON.stringify(tracked.read())}; received: ${JSON.stringify(tracked.received())}; ${server.details()}`
  const replies = new Map<number, Reply>()
  let next = 2
  const call = () => {
    const id = next++
    void server.request('tools/call', { name: 'sim', arguments: { dir, ticks: 1, timeout: 60 } }).then((reply) => replies.set(id, reply))
  }
  const running = () => tracked.running().map((sandbox) => sandbox.request).sort(order)
  try {
    await server.ready
    // Request 1 initialized the server. Fill the pool first, so the calls sent afterwards are known to wait in the queue.
    const first = Array.from({ length: limit }, (_, i) => i + 2)
    for (const _ of first) call()
    await until(waiting('the pool to fill'), () => tracked.running().length >= limit, 20_000)
    assert.deepEqual(running(), first)

    const queued = [limit + 2, limit + 3, limit + 4]
    for (const _ of queued) call()
    await new Promise((wait) => setTimeout(wait, 1000))
    assert.deepEqual(running(), first)

    for (const requestId of queued) server.notify('notifications/cancelled', { requestId })
    server.notify('notifications/cancelled', { requestId: first[0] })
    await until(waiting('one running simulation to stop'), () => tracked.running(first[0]).length === 0, 10_000)

    // A new call takes the freed place; the cancelled calls in the queue never start.
    const replacement = queued[2] + 1
    call()
    await until(waiting('a new simulation to take the freed place'), () => tracked.running(replacement).length === 1 || replies.has(replacement), 30_000)
    assert.equal(replies.has(replacement), false, waiting('the replacement simulation to keep running')())
    assert.deepEqual(running(), [...first.slice(1), replacement].sort(order))

    for (const requestId of [...first.slice(1), replacement]) server.notify('notifications/cancelled', { requestId })
    await until(waiting('every simulation to stop'), () => tracked.running().length === 0, 10_000)
    const after = await server.request('tools/call', { name: 'sim', arguments: { dir: join(ROOT, 'games/pong'), ticks: 0, only: 'ball', fields: 'x' } })
    assert.notEqual(after.result?.isError, true, JSON.stringify(after))
    assert.deepEqual(tracked.read().filter((sandbox) => sandbox.request !== null && queued.includes(sandbox.request)), [])
    assert.equal(tracked.running().length, 0)
  } finally {
    server.close()
    await server.exited
  }
})
