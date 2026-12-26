import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Session, defineGame, type Game } from '../src/index.ts'
import { lookMoves } from '../src/input.ts'

test('library sessions refuse the same invalid game settings as the loader', () => {
  const base = { entities: { ball: { shape: 'sphere' as const, rigidbody: 'dynamic' as const, collider: 'sphere' as const } }, update() {} }
  for (const [change, message] of [
    [{ gravity: { x: 0, y: Number.NaN, z: 0 } }, /gravity must be a finite number/],
    [{ physics: { jointBias: 2 } }, /physics.jointBias/],
    [{ joints: { j: { kind: 'fixed', a: 'ball', b: 'ball' } } }, /joint/],
  ] as const) {
    assert.throws(() => new Session({ ...base, ...change } as unknown as Game), message)
  }
  const session = new Session(defineGame({ ...base, gravity: 0 }))
  session.start()
  session.step([])
  assert.equal(session.world.ball.y, 0)
})

test('look ranges cover long spans and report the first overlapping tick', () => {
  const look = lookMoves({ look: ['0.1,0@10-2000000', '0,0.2@1', '0.3,0.3@3-5'], ticks: 2_000_000, clip: false })
  assert.deepEqual(look(1), { x: 0, y: 0.2 })
  assert.equal(look(2), undefined)
  assert.deepEqual(look(5), { x: 0.3, y: 0.3 })
  assert.equal(look(9), undefined)
  assert.deepEqual(look(10), { x: 0.1, y: 0 })
  assert.deepEqual(look(2_000_000), { x: 0.1, y: 0 })
  assert.equal(look(2_000_001), undefined)
  assert.throws(() => lookMoves({ look: ['1,0@5-8', '2,0@3-10'], ticks: 10, clip: false }), /already applies on tick 5/)
  assert.throws(() => lookMoves({ look: ['1,0@5-8', '2,0@7'], ticks: 10, clip: false }), /already applies on tick 7/)
  assert.throws(() => lookMoves({ look: ['1,0', '2,0@1'], ticks: 10, clip: false }), /already applies on tick 1/)
  const clipped = lookMoves({ look: ['1,0@3-', '2,0@8-9'], ticks: 4, clip: true })
  assert.deepEqual(clipped(4), { x: 1, y: 0 })
  assert.equal(clipped(5), undefined)
  assert.equal(clipped(8), undefined)
})
