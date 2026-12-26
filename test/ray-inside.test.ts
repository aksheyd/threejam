import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Session, defineGame, type QueryOptions, type SlideOptions } from '../src/index.ts'

test('rays starting inside cylinders and capsules hit them at distance zero', () => {
  const session = new Session(defineGame({
    entities: {
      cylinder: { x: 0, y: 0, z: 0, w: 2, h: 4, d: 2, angle: 0.4, shape: 'cylinder', collider: 'cylinder' },
      capsule: { x: 6, y: 0, z: 0, w: 2, h: 4, d: 2, shape: 'cylinder', collider: 'capsule' },
    },
    start(_w, ctx) {
      for (const [name, x] of [['cylinder', 0], ['capsule', 6]] as const) {
        for (const offset of [0, 0.3]) {
          const hit = ctx.raycast({ x: x + offset, y: 0, z: 0 }, { x: 0, y: 0, z: 1 })
          assert.equal(hit?.entity, name)
          assert.equal(hit?.distance, 0)
        }
        const outside = ctx.raycast({ x, y: 0, z: -5 }, { x: 0, y: 0, z: 1 })
        assert.equal(outside?.entity, name)
        assert.ok(outside!.distance > 3.9 && outside!.distance < 4.1)
      }
    },
    update() {},
  }))
  session.start()
})

test('queries refuse invalid masks, ignored entities, and sliding options', () => {
  const session = new Session(defineGame({
    entities: { wall: { x: 2, shape: 'box', collider: 'box' } },
    start(_w, ctx) {
      const origin = { x: 0, y: 0, z: 0 }
      const direction = { x: 1, y: 0, z: 0 }
      for (const mask of ['bad', -(2 ** 31) - 1, 1.5, Number.NaN, 2 ** 32]) {
        assert.throws(() => ctx.raycast(origin, direction, { mask } as unknown as QueryOptions), /mask must be a 32-bit integer/)
      }
      assert.throws(() => ctx.raycast(origin, direction, { ignore: 3 } as unknown as QueryOptions), /ignore takes entity names or entities/)
      assert.equal(ctx.raycast(origin, direction, { mask: 0xffffffff })?.entity, 'wall')
      assert.equal(ctx.raycast(origin, direction, { mask: -1 })?.entity, 'wall')
      assert.equal(ctx.raycast(origin, direction, { mask: ~2 })?.entity, 'wall')
      assert.equal(ctx.raycast(origin, direction, { mask: 1 << 31 }), null)
      assert.equal(ctx.raycast(origin, direction, { mask: 0 }), null)
      assert.equal(ctx.raycast(origin, direction, { ignore: [null, undefined] } as unknown as QueryOptions)?.entity, 'wall')
      assert.equal(ctx.raycast(origin, direction, { ignore: [null, 'wall'] } as unknown as QueryOptions), null)
      const sphere = { shape: 'sphere', x: 0, y: 0, z: 0, radius: 0.25 } as const
      for (const options of [{ maxIterations: Number.NaN }, { maxIterations: -1 }, { skinWidth: -1 }, { skinWidth: Number.POSITIVE_INFINITY }]) {
        assert.throws(() => ctx.slide(sphere, { x: 3, y: 0, z: 0 }, options as SlideOptions), /must be a finite number from 0 up/)
      }
      assert.equal(ctx.slide(sphere, { x: 3, y: 0, z: 0 }, { maxIterations: 0 }).moved.x, 0)
      assert.ok(ctx.slide(sphere, { x: 3, y: 0, z: 0 }, { skinWidth: 0 }).moved.x > 1)
    },
    update() {},
  }))
  session.start()
})
