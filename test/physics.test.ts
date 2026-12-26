import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Session, defineGame, simulate, worldToScreen } from '../src/index.ts'

test('dynamic rigid bodies fall under gravity, land on static colliders, and report grounded and contact events', () => {
  const seen: string[] = []
  const game = defineGame({
    gravity: -10,
    entities: {
      floor: { x: 0, y: -0.5, z: 0, w: 10, h: 1, d: 10, shape: 'box', rigidbody: 'static', collider: 'box' },
      crate: { x: 0, y: 1.5, z: 0, w: 0.5, h: 0.5, d: 0.5, shape: 'box', rigidbody: 'dynamic', collider: 'box', friction: 0.5 },
    },
    update(_, ctx) {
      for (const c of ctx.contacts) seen.push(`${c.phase}:${c.a}:${c.b}`)
    },
  })
  const { world } = simulate(game, { ticks: 60 })
  assert.equal(world.crate.grounded, true)
  assert.equal(world.crate.groundedOn, 'floor')
  assert.ok(Math.abs(world.crate.y - 0.25) < 0.01, `crate.y=${world.crate.y}`)
  assert.ok(seen.includes('enter:floor:crate') || seen.includes('enter:crate:floor'), `contacts=${seen.slice(0, 5).join(', ')}`)
  assert.ok(seen.some((s) => s.startsWith('stay:')), 'expected stay contact')
})

test('bounce, applyImpulse, applyForce, and position/rotation locks behave deterministically', () => {
  const game = defineGame({
    gravity: -10,
    entities: {
      floor: { x: 0, y: -0.5, z: 0, w: 20, h: 1, d: 20, shape: 'box', rigidbody: 'static', collider: 'box' },
      ball: {
        x: 0, y: 2, z: 0, w: 0.6, h: 0.6, d: 0.6, shape: 'sphere',
        rigidbody: 'dynamic', collider: 'sphere', bounce: 0.8, lockPositionZ: true, lockRotation: true,
      },
    },
    update({ ball }, ctx) {
      if (ctx.tick === 1) ctx.applyImpulse(ball, { x: 2, y: 0, z: 5 })
      if (ctx.tick === 2) ctx.applyForce(ball, { x: 10, y: 0, z: 0 })
    },
  })
  const a = simulate(game, { ticks: 50 }).world.ball
  const b = simulate(game, { ticks: 50 }).world.ball
  assert.deepEqual([a.x, a.y, a.z, a.vx, a.vy, a.vz], [b.x, b.y, b.z, b.vx, b.vy, b.vz])
  assert.equal(a.z, 0)
  assert.ok(a.x > 1, `ball.x=${a.x}`)
})

test('triggers emit enter, stay, and exit events without blocking motion', () => {
  const events: string[] = []
  const game = defineGame({
    gravity: 0,
    entities: {
      zone: { x: 0, y: 0, z: 0, w: 1, h: 1, d: 1, shape: 'box', collider: 'box', trigger: true },
      mover: { x: -1.5, y: 0, z: 0, w: 0.4, h: 0.4, d: 0.4, shape: 'box', rigidbody: 'dynamic', collider: 'box', vx: 3 },
    },
    update(_, ctx) {
      for (const t of ctx.triggers) events.push(`${t.phase}:${t.trigger}:${t.other}`)
    },
  })
  const { world } = simulate(game, { ticks: 60 })
  assert.ok(world.mover.x > 1, `mover passed through trigger to ${world.mover.x}`)
  assert.ok(events.includes('enter:zone:mover'))
  assert.ok(events.includes('stay:zone:mover'))
  assert.ok(events.includes('exit:zone:mover'))
})

test('overlap, raycast, raycastAll, sweep, slide, moveAndSlide, pick, and worldToScreen work in sim', () => {
  let results: Record<string, unknown> = {}
  const game = defineGame({
    gravity: 0,
    entities: {
      camera: { lens: 'perspective', fov: 1, x: 0, y: 0, z: 5 },
      wall: { x: 0, y: 0, z: 0, w: 2, h: 2, d: 2, shape: 'box', rigidbody: 'static', collider: 'box' },
      behind: { x: 0, y: 0, z: -3, w: 1, h: 1, d: 1, shape: 'sphere', rigidbody: 'static', collider: 'sphere' },
      slider: { x: 0, y: 0, z: 2, w: 0.5, h: 0.5, d: 0.5, shape: 'sphere', rigidbody: 'kinematic', collider: 'sphere' },
    },
    update({ camera }, ctx) {
      if (ctx.tick !== 1) return
      const ov = ctx.overlap({ shape: 'sphere', x: 0, y: 0, z: 0.5, radius: 0.5 })
      const rc = ctx.raycast({ x: 0, y: 0, z: 5 }, { x: 0, y: 0, z: -1 })
      const rca = ctx.raycastAll({ x: 0, y: 0, z: 5 }, { x: 0, y: 0, z: -1 })
      const sw = ctx.sweep({ shape: 'sphere', x: 0, y: 0, z: 3, radius: 0.25 }, { x: 0, y: 0, z: -3 })
      const sl = ctx.moveAndSlide('slider', { x: 0.5, y: 0, z: -1.5 })
      const pk = ctx.pick({ x: 0, y: 0 })
      const proj = worldToScreen(camera, { x: 0, y: 0, z: 0 })
      results = { ov: ov.map((h) => h.entity), rc: rc?.entity, rca: rca.map((h) => h.entity), sw: sw?.entity, slHits: sl.hits.length, pk: pk?.entity, proj }
    },
  })
  simulate(game, { ticks: 1 })
  assert.deepEqual(results.ov, ['wall'])
  assert.equal(results.rc, 'slider')
  assert.deepEqual(results.rca, ['slider', 'wall', 'behind'])
  assert.equal(results.sw, 'slider')
  assert.ok((results.slHits as number) >= 1)
  assert.equal(results.pk, 'wall')
  assert.deepEqual(results.proj, { x: 0, y: 0, z: 5 })
})

test('layer and mask filtering isolates physics collisions and queries', () => {
  const session = new Session(
    defineGame({
      gravity: -10,
      entities: {
        floor: { x: 0, y: -0.5, z: 0, w: 10, h: 1, d: 10, shape: 'box', rigidbody: 'static', collider: 'box', layer: 2, mask: 2 },
        ghost: { x: 0, y: 1, z: 0, w: 0.5, h: 0.5, d: 0.5, shape: 'box', rigidbody: 'dynamic', collider: 'box', layer: 1, mask: 1 },
      },
      update() {},
    }),
  )
  session.start()
  for (let i = 0; i < 40; i++) session.step([])
  assert.ok(session.world.ghost.y < -0.5, `ghost fell through masked floor to y=${session.world.ghost.y}`)
})
