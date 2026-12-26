import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defineGame, group, simulate, spawn } from '../src/index.ts'

const floor = { x: 0, y: -0.5, z: 0, w: 20, h: 1, d: 20, shape: 'box' as const, rigidbody: 'static' as const, collider: 'box' as const }
const box = { x: 0, y: 0.5, z: 0, w: 1, h: 1, d: 1, shape: 'box' as const, rigidbody: 'dynamic' as const, collider: 'box' as const }
const zero = { x: 0, y: 0, z: 0 }

test('relinking a joint keeps the change to a support that wakes sleeping bodies', () => {
  for (const relink of [false, true]) {
    const game = defineGame({
      entities: { floor, box },
      joints: { j: { kind: 'fixed', a: 'floor', enabled: false } },
      update(w, ctx) {
        if (ctx.tick === 120) {
          w.floor.y = -3
          if (relink) ctx.joints.j.relink()
        }
      },
    })
    const y = simulate(game, { ticks: 150 }).world.box.y
    assert.ok(y < 0, `relink ${relink}: y ${y}`)
  }
})

test('changing a collider offset keeps a jointed entity where it is', () => {
  const game = defineGame({
    entities: { box: { ...box, y: 0, yaw: 0.5 } },
    gravity: zero,
    joints: { j: { kind: 'fixed', a: 'box' } },
    update(w, ctx) {
      if (ctx.tick === 2) w.box.colliderOffset = { x: 1, y: 0.5, z: 0 }
    },
  })
  const b = simulate(game, { ticks: 60 }).world.box
  assert.ok(Math.abs(b.x) < 1e-6 && Math.abs(b.y) < 1e-6 && Math.abs(b.z) < 1e-6, JSON.stringify([b.x, b.y, b.z]))
})

test('slow hinge motors keep turning until they reach a limit', () => {
  const make = (limited: boolean) => defineGame({
    entities: { floor, box },
    joints: {
      h: {
        kind: 'hinge' as const,
        a: 'box',
        axis: { x: 0, y: 1, z: 0 },
        motor: { speed: 0.04, maxTorque: 100 },
        ...(limited ? { limit: [0, 0.03] as [number, number] } : {}),
      },
    },
    update() {},
  })
  const free = simulate(make(false), { ticks: 180 }).world.box.yaw
  assert.ok(Math.abs(Math.abs(free) - 0.12) < 0.01, `yaw ${free}`)
  const limited = simulate(make(true), { ticks: 180 }).world.box.yaw
  assert.ok(Math.abs(limited) < 0.035, `limited yaw ${limited}`)
})

test('moving platforms carry riders only along their unlocked axes', () => {
  for (const rigid of [false, true]) {
    const game = defineGame({
      entities: {
        platform: { ...floor, rigidbody: 'kinematic' as const },
        rider: { ...box, lockRotation: true, lockPositionX: true },
        ...(rigid ? { other: { ...box, x: 50, y: 50 } } : {}),
      },
      update(w, ctx) {
        if (ctx.tick > 10 && ctx.tick <= 20) {
          w.platform.x += 0.1
          w.platform.z += 0.1
        }
      },
    })
    const rider = simulate(game, { ticks: 20 }).world.rider
    assert.equal(rider.x, 0)
    assert.ok(Math.abs(rider.z - 1) < 1e-6, `rigid ${rigid}: z ${rider.z}`)
  }
})

test('respawned bodies keep only the forces applied after they respawn', () => {
  for (const lockRotation of [true, false]) {
    const ball = { shape: 'sphere' as const, rigidbody: 'dynamic' as const, collider: 'sphere' as const, lockRotation }
    const game = defineGame({
      entities: { balls: group(2, () => ({ ...ball, visible: true })) },
      gravity: zero,
      update(w, ctx) {
        if (ctx.tick !== 2) return
        for (const b of w.balls) {
          ctx.applyForce(b, { x: 60, y: 0, z: 0 })
          ctx.applyTorque(b, { x: 0, y: 60, z: 0 })
          b.visible = false
        }
        const first = spawn(w.balls)
        const second = spawn(w.balls)
        assert.ok(first !== undefined && second !== undefined)
        ctx.applyForce(second, { x: 0, y: 60, z: 0 })
      },
    })
    const [first, second] = simulate(game, { ticks: 2 }).world.balls
    assert.deepEqual([first.vx, first.vy, first.vYaw], [0, 0, 0])
    assert.deepEqual([second.vx, second.vy, second.vYaw], [0, 1, 0])
  }
})

test('huge joint axes are normalized and physics that overflows stops with an error', () => {
  const hinge = defineGame({
    entities: { box },
    gravity: zero,
    joints: { h: { kind: 'hinge', a: 'box', axis: { x: 1e308, y: 0, z: 0 }, motor: { speed: 1, maxTorque: 100 } } },
    update() {},
  })
  const b = simulate(hinge, { ticks: 10 }).world.box
  assert.ok([b.x, b.y, b.z, b.yaw, b.pitch, b.angle].every(Number.isFinite))
  assert.ok(Math.abs(b.pitch) > 0.1, `pitch ${b.pitch}`)

  for (const lockRotation of [true, false]) {
    const game = defineGame({
      entities: { box: { ...box, lockRotation, x: 1.7e308, vx: 1.7e308 } },
      gravity: zero,
      start(w, ctx) {
        ctx.applyForce(w.box, { x: 0, y: 1e308, z: 0 })
        assert.throws(() => ctx.applyForce(w.box, { x: 0, y: 1e308, z: 0 }), /force that isn't finite/)
      },
      update() {},
    })
    assert.throws(() => simulate(game, { ticks: 10 }), /entity "box".*isn't finite at tick \d+/)
  }
})

test('joint anchors stay fixed when a hidden or respawned body changes its collider offset', () => {
  const hidden = defineGame({
    entities: { box: { ...box, y: 0 } },
    gravity: zero,
    joints: { j: { kind: 'fixed', a: 'box' } },
    update(w, ctx) {
      if (ctx.tick === 2) {
        w.box.visible = false
        w.box.colliderOffset = { x: 1, y: 0, z: 0 }
      }
      if (ctx.tick === 4) w.box.visible = true
    },
  })
  const a = simulate(hidden, { ticks: 30 }).world.box
  assert.ok(Math.abs(a.x) < 1e-6, `hidden: ${a.x}`)

  const respawned = defineGame({
    entities: { boxes: group(1, () => ({ ...box, y: 0, visible: true })) },
    gravity: zero,
    joints: { j: { kind: 'fixed', a: 'boxes[0]' } },
    update(w, ctx) {
      if (ctx.tick === 2) {
        w.boxes[0].visible = false
        spawn(w.boxes, { colliderOffset: { x: 1, y: 0, z: 0 } })
      }
    },
  })
  const b = simulate(respawned, { ticks: 30 }).world.boxes[0]
  assert.ok(Math.abs(b.x) < 1e-6, `respawned: ${b.x}`)
})
