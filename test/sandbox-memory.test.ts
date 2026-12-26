import assert from 'node:assert/strict'
import { test } from 'node:test'
import { totalmem } from 'node:os'
import { threejam } from './children.ts'
import { folder, game } from './games.ts'

test('sim stops a game whose typed arrays use more memory than the sandbox allows', { skip: ((process.platform !== 'linux' && process.platform !== 'darwin') && 'the sandbox watches memory on macOS and Linux') || (totalmem() < 4 * 1024 ** 3 && 'needs 4 GB of memory') }, () => {
  const dir = folder({
    'game.ts': game({
      update: 'const kept: Float64Array[] = []; for (let i = 0; i < 48; i++) kept.push(new Float64Array(8 * 1024 * 1024).fill(1)); world.ball.x = kept.length',
    }),
  })
  const run = threejam('sim', dir, '--ticks', '1', '--timeout', '20', '--format', 'json')
  assert.equal(run.code, 1, run.out)
  const result = JSON.parse(run.out) as { code: string; message: string }
  assert.equal(result.code, 'GAME_ERROR')
  assert.match(result.message, /ran out of memory.*typed arrays/)

  const small = folder({ 'game.ts': game({ update: 'world.ball.x = new Float64Array(1024 * 1024).length' }) })
  const ok = threejam('sim', small, '--ticks', '1', '--format', 'json')
  assert.equal(ok.code, 0, ok.out)
})

test('sim stops a game that keeps buffers, including buffers it never writes to', { skip: ((process.platform !== 'linux' && process.platform !== 'darwin') && 'the sandbox watches memory on macOS and Linux') || (totalmem() < 4 * 1024 ** 3 && 'needs 4 GB of memory') }, () => {
  const allocations = [
    'try { for (let i = 0; i < 48; i++) kept.push(new ArrayBuffer(64 * 1024 * 1024)) } catch {}',
    'const first = new Uint8Array(64 * 1024 * 1024); kept.push(first); for (let i = 0; i < 48; i++) kept.push(first.slice())',
    'const buffer = new ArrayBuffer(0, { maxByteLength: 3 * 1024 ** 3 }); buffer.resize(3 * 1024 ** 3); new Uint8Array(buffer).fill(1); kept.push(buffer)',
  ]
  for (const update of allocations) {
    const dir = folder({ 'game.ts': `${game({ update })}\nconst kept: unknown[] = []\n` })
    const run = threejam('sim', dir, '--ticks', '2', '--timeout', '5', '--format', 'json')
    assert.equal(run.code, 1, run.out)
    const result = JSON.parse(run.out) as { code: string; message: string }
    assert.equal(result.code, 'GAME_ERROR', run.out)
    assert.match(result.message, /ran out of memory.*typed arrays/)
  }
})

test('sim lets a game discard resized buffers on every tick', { skip: ((process.platform !== 'linux' && process.platform !== 'darwin') && 'the sandbox watches memory on macOS and Linux') || (totalmem() < 4 * 1024 ** 3 && 'needs 4 GB of memory') }, () => {
  const dir = folder({
    'game.ts': game({
      update: `for (let i = 0; i < 2; i++) {
      const buffer = new ArrayBuffer(0, { maxByteLength: 32 * 1024 * 1024 })
      buffer.resize(32 * 1024 * 1024)
      new Uint8Array(buffer)[0] = 1
    }
    world.ball.x = ctx.tick`,
    }),
  })
  const run = threejam('sim', dir, '--ticks', '50', '--timeout', '10', '--format', 'json')
  assert.equal(run.code, 0, run.out)
  const result = JSON.parse(run.out) as { tick: number }
  assert.equal(result.tick, 50)
})

test('sim keeps typed array and buffer constructors, copies, text, errors, and subclasses working', () => {
  const dir = folder({
    'game.ts': game({
      update: `class Bytes extends Uint8Array {}
    const bytes = new Bytes([1, 2, 3])
    const buffer = new ArrayBuffer(4, { maxByteLength: 8 })
    buffer.resize(8)
    ctx.print(bytes instanceof Bytes, bytes instanceof Uint8Array, bytes.constructor === Bytes, bytes.slice().constructor === Bytes, Uint8Array.from([4, 5]).join(','), buffer.slice(1).byteLength, buffer.transfer().byteLength, new Uint8Array(2).constructor === Uint8Array)
    ctx.print(String(Uint8Array), String(ArrayBuffer), String(ArrayBuffer.prototype.slice), String(ArrayBuffer.prototype.resize))
    try { new ArrayBuffer(4).resize(8) } catch (error) { ctx.print((error as Error).message) }`,
    }),
  })
  const run = threejam('sim', dir, '--ticks', '1', '--format', 'json')
  assert.equal(run.code, 0, run.out)
  const result = JSON.parse(run.out) as { log: { text: string }[] }
  assert.deepEqual(result.log.map((line) => line.text), [
    'true true true true 4,5 7 8 true',
    'function Uint8Array() { [native code] } function ArrayBuffer() { [native code] } function slice() { [native code] } function resize() { [native code] }',
    'Method ArrayBuffer.prototype.resize called on incompatible receiver #<ArrayBuffer>',
  ])
})
