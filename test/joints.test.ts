import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Session, defineGame, simulate, type Entities, type Joints } from '../src/index.ts'

const floor = { x: 0, y: -0.5, z: 0, w: 20, h: 1, d: 20, shape: 'box' as const, rigidbody: 'static' as const, collider: 'box' as const, friction: 0.8 }
const box = (x: number, y: number, z: number, s = 0.5) => ({ x, y, z, w: s, h: s, d: s, shape: 'box' as const, rigidbody: 'dynamic' as const, collider: 'box' as const })

test('a fixed joint keeps two boxes in their relative pose over 600 ticks', () => {
  const game = defineGame({ entities: { floor, a: box(0, 2, 0), b: { ...box(0.6, 2.2, 0), angle: 0.3 } }, joints: { f: { kind: 'fixed', a: 'a', b: 'b' } }, update() {} })
  const { snapshots } = simulate(game, { ticks: 600, every: 1 })
  const rel = (tick: number) => {
    const s = snapshots[tick].entities
    const a = s[1]
    const b = s[2]
    const dx = Number(b.x) - Number(a.x)
    const dy = Number(b.y) - Number(a.y)
    return [Math.sqrt(dx * dx + dy * dy), Number(b.angle ?? 0) - Number(a.angle ?? 0)]
  }
  const [d0, t0] = rel(0)
  for (const tick of [60, 300, 600]) {
    const [d, t] = rel(tick)
    assert.ok(Math.abs(d - d0) < 1e-3, `distance ${d} vs ${d0}`)
    assert.ok(Math.abs(t - t0) < 1e-3, `turn ${t} vs ${t0}`)
  }
})

test('a hinge pendulum swings with its period, holds its limits, and reaches its motor speed', () => {
  const game = defineGame({
    entities: { bob: box(0.05, 0, 0, 0.1), read: { x: 0, y: 0, z: 0, angle: 0 } },
    joints: { h: { kind: 'hinge', a: 'bob', anchor: { x: 0, y: 1, z: 0 }, axis: { x: 0, y: 0, z: 1 } } },
    update(w, ctx) {
      w.read.angle = ctx.joints.h.angle
    },
  })
  const { snapshots } = simulate(game, { ticks: 400, every: 1 })
  const angles = snapshots.map((s) => Number(s.entities[1].angle ?? 0))
  const crossings: number[] = []
  for (let i = 2; i < angles.length; i++) if (angles[i - 1] < 0 - 0.04 && angles[i] >= 0 - 0.04) crossings.push(i - 1 + (0 - 0.04 - angles[i - 1]) / (angles[i] - angles[i - 1]))
  const period = (crossings[crossings.length - 1] - crossings[0]) / (crossings.length - 1) / 60
  // A point mass 1 m from its pivot: T = 2π√(L/g).
  const want = 2 * Math.PI * Math.sqrt(1 / 9.81)
  assert.ok(Math.abs(period - want) / want < 0.02, `period ${period} vs ${want}`)

  const limited = defineGame({
    entities: { arm: box(0.5, 1, 0), read: { x: 0, y: 0, z: 0, angle: 0, most: 0 } },
    joints: { h: { kind: 'hinge', a: 'arm', anchor: { x: 0, y: 1, z: 0 }, axis: { x: 0, y: 0, z: 1 }, limit: [-0.3, 0.3] } },
    update(w, ctx) {
      w.read.most = Math.max(w.read.most, Math.abs(ctx.joints.h.angle))
    },
  })
  assert.ok(simulate(limited, { ticks: 200 }).world.read.most < 0.32)

  const motor = defineGame({
    entities: { wheel: box(0.5, 1, 0), read: { x: 0, y: 0, z: 0, angle: 0 } },
    joints: { h: { kind: 'hinge', a: 'wheel', anchor: { x: 0.5, y: 1, z: 0 }, axis: { x: 0, y: 0, z: 1 }, motor: { speed: 2, maxTorque: 50 } } },
    update(w, ctx) {
      w.read.angle = w.wheel.vAngle
    },
  })
  const speed = simulate(motor, { ticks: 60 }).world.read.angle
  assert.ok(Math.abs(speed - 2) < 0.02, `speed ${speed}`)
})

test('a ball joint holds its swing cone and twist limits, and a distance joint its slack and most length', () => {
  const ball = defineGame({
    entities: { arm: { ...box(0, 1, 0, 0.2), vx: 2, vYaw: 3 }, read: { x: 0, y: 0, z: 0, swing: 0, twist: 0 } },
    joints: { b: { kind: 'ball', a: 'arm', anchor: { x: 0, y: 2, z: 0 }, axis: { x: 0, y: 1, z: 0 }, swing: 0.4, twist: [-0.2, 0.2] } },
    update(w, ctx) {
      w.read.swing = Math.max(w.read.swing, ctx.joints.b.swing)
      w.read.twist = Math.max(w.read.twist, Math.abs(ctx.joints.b.twist))
    },
  })
  const r = simulate(ball, { ticks: 300 }).world.read
  assert.ok(r.swing < 0.43, `swing ${r.swing}`)
  assert.ok(r.twist < 0.23, `twist ${r.twist}`)

  const rope = defineGame({
    entities: { weight: box(0, 1.5, 0) },
    joints: { d: { kind: 'distance', a: 'weight', anchor: { x: 0, y: 2, z: 0 }, anchorA: { x: 0, y: 0, z: 0 }, min: 0, max: 1 } },
    update() {},
  })
  const { snapshots } = simulate(rope, { ticks: 200, every: 1 })
  const early = Number(snapshots[5].entities[0].y)
  assert.ok(early < 1.5)
  let lowest = 0
  for (const s of snapshots) lowest = Math.max(lowest, 2 - Number(s.entities[0].y))
  assert.ok(lowest < 1.01, `lowest ${lowest}`)
  assert.ok(Math.abs(Number(snapshots[200].entities[0].y) - 1) < 0.01)
})

test('linked bodies do not collide unless collide is true; hidden bodies suspend joints; enabled toggles them; relink takes the current pose', () => {
  const make = (collide: boolean) =>
    defineGame({
      entities: { floor, a: box(0, 0.25, 0), b: box(0.4, 0.25, 0), seen: { x: 0, y: 0, z: 0, n: 0 } },
      joints: { f: { kind: 'fixed', a: 'a', b: 'b', collide } },
      update(w, ctx) {
        for (const c of ctx.contacts) if ((c.a === 'a' && c.b === 'b') || (c.a === 'b' && c.b === 'a')) w.seen.n += 1
      },
    })
  assert.equal(simulate(make(false), { ticks: 30 }).world.seen.n, 0)
  assert.ok(simulate(make(true), { ticks: 30 }).world.seen.n > 0)

  const hidden = defineGame({
    entities: { floor, a: box(0, 0.25, 0), b: box(0, 1, 0, 0.3) },
    joints: { f: { kind: 'fixed', a: 'b', b: 'a' } },
    update(w, ctx) {
      w.b.visible = ctx.tick < 20 || ctx.tick > 40
      if (ctx.tick === 40) w.b.y = 1
      if (ctx.tick === 40) w.b.vy = 0
    },
  })
  const after = simulate(hidden, { ticks: 80 }).world
  assert.ok(Math.abs(after.b.y - after.a.y - 0.75) < 0.01, `b ${after.b.y} a ${after.a.y}`)

  const toggle = defineGame({
    entities: { a: box(0, 2, 0), b: { ...box(0.6, 2, 0), gravityScale: 0 } },
    joints: { f: { kind: 'fixed', a: 'a', b: 'b' } },
    update(w, ctx) {
      if (ctx.tick === 30) ctx.joints.f.enabled = false
      if (ctx.tick === 60) {
        w.a.x = 0
        w.a.y = 2
        w.a.vx = 0
        w.a.vy = 0
        w.a.vz = 0
        w.a.vYaw = 0
        w.a.vPitch = 0
        w.a.vAngle = 0
        ctx.joints.f.relink()
        ctx.joints.f.enabled = true
      }
    },
  })
  const t = simulate(toggle, { ticks: 120, every: 1 }).snapshots
  const off = t[59].entities
  assert.ok(Number(off[0].y) < Number(off[1].y) - 0.2)
  const on = t[120].entities
  assert.ok(Math.abs(Number(on[0].x) - Number(on[1].x)) < 1.5)
})

test('a hinge on a position-locked body stays finite, and joint state changes only in start and update', () => {
  const game = defineGame({
    entities: { arm: { ...box(0.5, 1, 0), lockPositionX: true }, b: box(1, 1, 0) },
    joints: { h: { kind: 'hinge', a: 'arm', b: 'b', axis: { x: 0, y: 0, z: 1 } }, f: { kind: 'fixed', a: 'b' } },
    update() {},
  })
  const { world } = simulate(game, { ticks: 120 })
  for (const e of [world.arm, world.b]) for (const v of [e.x, e.y, e.z, e.angle]) assert.ok(Number.isFinite(v))
  assert.equal(world.arm.x, 0.5)
  let kept: ReturnType<typeof Object> | undefined
  const reader = defineGame({
    entities: { a: box(0, 1, 0) },
    joints: { h: { kind: 'hinge', a: 'a' } },
    update(_, ctx) {
      kept = ctx.joints.h
    },
  })
  simulate(reader, { ticks: 1 })
  assert.throws(() => {
    Reflect.set(kept ?? {}, 'enabled', false)
  }, /read-only/)
})

test('joint declarations are checked where the game loads', () => {
  const entities: Entities = { a: box(0, 0, 0), b: box(1, 0, 0), cam: { lens: 'perspective' }, plain: { x: 0 }, c: { ...box(2, 0, 0), parts: { tip: { w: 0.1 } } } }
  const cases: [unknown, RegExp][] = [
    [{ f: { kind: 'weld', a: 'a' } }, /kind must be/],
    [{ f: { kind: 'fixed', a: 'a', b: 'a' } }, /a and b are both "a"/],
    [{ f: { kind: 'fixed', a: 'zz' } }, /no entity "zz"/],
    [{ f: { kind: 'fixed', a: 'cam' } }, /"cam" is a camera/],
    [{ f: { kind: 'fixed', a: 'plain' } }, /has no rigidbody or collider/],
    [{ f: { kind: 'fixed', a: 'c.parts.tip' } }, /is a part/],
    [{ f: { kind: 'hinge', a: 'a', limit: [1, 0] } }, /min 1 above max 0/],
    [{ f: { kind: 'ball', a: 'a', swing: 4 } }, /swing must be from 0 to π/],
    [{ f: { kind: 'hinge', a: 'a', axis: { x: 0, y: 0, z: 0 } } }, /axis must have a length/],
    [{ f: { kind: 'distance', a: 'a', length: Number.POSITIVE_INFINITY } }, /length must be 0 or more/],
    [{ f: { kind: 'distance', a: 'a', stiffness: 2 } }, /stiffness must be from 0 to 1/],
    [Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`j${i}`, { kind: 'fixed', a: 'a' }])), /at most 256 joints/],
  ]
  for (const [joints, message] of cases) {
    assert.throws(() => new Session(defineGame({ entities, joints: joints as Joints, update() {} })), message)
  }
})
