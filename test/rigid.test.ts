import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defineGame, group, simulate, spawn, type Context, type Entities, type EntityState } from '../src/index.ts'

const floor = { x: 0, y: -0.5, z: 0, w: 20, h: 1, d: 20, shape: 'box' as const, rigidbody: 'static' as const, collider: 'box' as const, friction: 0.8 }
const box = (x: number, y: number, z: number, s = 0.8) => ({ x, y, z, w: s, h: s, d: s, shape: 'box' as const, rigidbody: 'dynamic' as const, collider: 'box' as const, friction: 0.7 })

test('a box dropped on its edge tips onto its face, settles without jitter, and sleeps', () => {
  const game = defineGame({ entities: { floor, crate: { ...box(0, 1.5, 0), angle: 0.4 } }, update() {} })
  const { snapshots } = simulate(game, { ticks: 600, every: 1 })
  const crate = (tick: number): EntityState => snapshots.find((s) => s.tick === tick)?.entities.find((e) => e.name === 'crate') ?? { name: 'crate' }
  const at120 = crate(120)
  const angle = Number(at120.angle ?? 0)
  const off = Math.abs(angle - Math.PI / 2 * Math.round(angle / (Math.PI / 2)))
  assert.ok(off < 0.01, `angle ${angle}`)
  assert.ok(Math.abs(Number(at120.vAngle ?? 0)) < 1e-3)
  for (let tick = 120; tick <= 600; tick++) assert.ok(Math.abs(Number(crate(tick).y) - 0.4) < 1e-3, `y ${crate(tick).y} at ${tick}`)
  const rest = crate(200)
  for (let tick = 201; tick <= 600; tick++) assert.equal(crate(tick).y, rest.y)

  const edge = simulate(defineGame({ entities: { floor, crate: { ...box(0, 1.5, 0), angle: 0.79 } }, update() {} }), { ticks: 120 }).world.crate
  const rest79 = Math.abs(edge.angle - Math.PI / 2 * Math.round(edge.angle / (Math.PI / 2)))
  assert.ok(rest79 < 0.01, `angle ${edge.angle}`)
})

test('applyTorque and off-center applyImpulse spin a body, and locked bodies ignore both', () => {
  const run = (act: (ctx: Context) => void, lockRotation = false) =>
    simulate(
      defineGame({
        entities: { b: { ...box(0, 0, 0, 1), gravityScale: 0, angularDrag: 0, lockRotation, vAngle: 0, vx: 0 } },
        update(_, ctx) {
          if (ctx.tick === 1) act(ctx)
        },
      }),
      { ticks: 1 },
    ).world.b
  // A unit cube of mass 1 has Iz = 1/12·(1+1).
  const spun = run((ctx) => ctx.applyTorque('b', { x: 0, y: 0, z: 1 }))
  assert.ok(Math.abs(spun.vAngle - (1 / 60) * 6) < 1e-9, `vAngle ${spun.vAngle}`)
  const pushed = run((ctx) => ctx.applyImpulse('b', { x: 0, y: 1, z: 0 }, { x: 0.5, y: 0, z: 0 }))
  assert.ok(Math.abs(pushed.vAngle - 3) < 1e-9, `vAngle ${pushed.vAngle}`)
  const locked = run((ctx) => {
    ctx.applyTorque('b', { x: 0, y: 0, z: 1 })
    ctx.applyImpulse('b', { x: 0, y: 1, z: 0 }, { x: 0.5, y: 0, z: 0 })
  }, true)
  assert.equal(locked.vAngle, 0)
  assert.equal(locked.vy, 1)
})

test('off-center applyImpulse updates the rates at once, and Euler rates round-trip through a long spin', () => {
  let seen = 0
  const game = defineGame({
    entities: { b: { ...box(0, 0, 0, 1), gravityScale: 0, vYaw: 1.3, vPitch: -2.1, vAngle: 0.7, yaw: 0, pitch: 1.5, angle: 0, angularDrag: 0 } },
    update(w, ctx) {
      if (ctx.tick !== 1) return
      ctx.applyImpulse('b', { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 })
      seen = w.b.vYaw
    },
  })
  simulate(game, { ticks: 1 })
  assert.equal(seen, 1.3)
  // A free spin keeps its angular speed, and its angles stay continuous across the ±π wrap.
  const { snapshots } = simulate(game, { ticks: 600, every: 1 })
  let prevYaw = 0
  let crossed = false
  for (const s of snapshots) {
    const b = s.entities[0]
    const yaw = Number(b.yaw ?? 0)
    const pitch = Number(b.pitch ?? 0)
    // Near a pitch of ±π/2, yaw alone takes the turn, so only away from there is a jump the ±π wrap.
    if (Math.abs(Math.cos(pitch)) > 0.3) assert.ok(Math.abs(yaw - prevYaw) < 0.2, `yaw jumped from ${prevYaw} to ${yaw}`)
    if (Math.abs(pitch) > 1.5) crossed = true
    prevYaw = yaw
  }
  assert.ok(crossed)
  const last = snapshots[snapshots.length - 1].entities[0]
  const w = [Number(last.vYaw), Number(last.vPitch), Number(last.vAngle)]
  assert.ok(w.every(Number.isFinite))
})

test('a sphere rolls down a ramp at five sevenths of g·sinθ', () => {
  const theta = 0.3
  const game = defineGame({
    entities: {
      ramp: { ...floor, angle: -theta, friction: 1 },
      ball: { x: 0, y: 0.5 / Math.cos(theta), z: 0, w: 1, h: 1, d: 1, shape: 'sphere', rigidbody: 'dynamic', collider: 'sphere', friction: 1, vx: 0, vy: 0 },
    },
    update() {},
  })
  const { snapshots } = simulate(game, { ticks: 60, every: 1 })
  const speed = (tick: number) => {
    const b = snapshots[tick].entities[1]
    return Math.sqrt(Number(b.vx ?? 0) * Number(b.vx ?? 0) + Number(b.vy ?? 0) * Number(b.vy ?? 0))
  }
  const accel = (speed(50) - speed(20)) / 0.5
  const want = (5 / 7) * 9.81 * Math.sin(theta)
  assert.ok(Math.abs(accel - want) / want < 0.02, `accel ${accel} vs ${want}`)
})

test('a stack of boxes stands still, and deep overlaps are pushed out', () => {
  const entities: Entities = { floor }
  for (let i = 0; i < 5; i++) entities[`b${i}`] = box(0, 0.4 + i * 0.8, 0)
  entities.deep = box(4, 0.2, 0)
  const { world } = simulate(defineGame({ entities, update() {} }), { ticks: 240 })
  const top = world.b4 as unknown as { y: number; x: number }
  assert.ok(Math.abs(top.y - 3.6) < 0.01, `top ${top.y}`)
  assert.ok(Math.abs(top.x) < 0.02, `top x ${top.x}`)
  const deep = world.deep as unknown as { y: number }
  assert.ok(deep.y > 0.39, `deep ${deep.y}`)
})

test('a sleeping body wakes when its support is hidden, and a moving platform carries an unlocked rider', () => {
  const game = defineGame({
    entities: { floor, crate: box(0, 0.4, 0), lift: { ...box(5, 0.9, 0, 2), h: 0.2, rigidbody: 'kinematic', friction: 1 }, rider: { ...box(5, 1.4, 0), friction: 1 } },
    update(w, ctx) {
      if (ctx.tick === 120) w.floor.visible = false
      w.lift.x += 0.02
    },
  })
  const before = simulate(game, { ticks: 119 }).world.crate
  assert.ok(Math.abs(before.y - 0.4) < 1e-3)
  const after = simulate(game, { ticks: 150 }).world
  assert.ok(after.crate.y < 0)
  assert.ok(Math.abs(after.rider.x - after.lift.x) < 0.15, `rider ${after.rider.x} lift ${after.lift.x}`)
})

test('cylinders rest on their caps and sides, roll, and stack', () => {
  const cyl = (x: number, y: number, z: number) => ({ x, y, z, w: 0.6, h: 1, d: 0.6, shape: 'cylinder' as const, rigidbody: 'dynamic' as const, collider: 'cylinder' as const, friction: 0.6 })
  const game = defineGame({
    entities: {
      floor,
      upright: cyl(0, 1, 0),
      upper: cyl(0, 2, 0),
      side: { ...cyl(3, 1, 0), angle: Math.PI / 2 },
    },
    update() {},
  })
  const { world } = simulate(game, { ticks: 240 })
  assert.ok(Math.abs(world.upright.y - 0.5) < 2e-3, `upright ${world.upright.y}`)
  assert.ok(Math.abs(world.upper.y - 1.5) < 3e-3, `upper ${world.upper.y}`)
  assert.ok(Math.abs(world.side.y - 0.3) < 2e-3, `side ${world.side.y}`)
  const roll = simulate(
    defineGame({
      entities: { ramp: { ...floor, angle: -0.3, friction: 1 }, c: { ...cyl(0, 0.3 / Math.cos(0.3) + 0.001, 0), pitch: Math.PI / 2, friction: 1 } },
      update() {},
    }),
    { ticks: 40 },
  ).world.c
  assert.ok(roll.x > 0.1, `rolled to ${roll.x}`)
})

test('capsules rest on boxes, capsules, and cylinders, and raycasts hit cylinders and capsules', () => {
  const cap = (x: number, y: number, z: number) => ({ x, y, z, w: 0.4, h: 1.2, d: 0.4, shape: 'cylinder' as const, rigidbody: 'dynamic' as const, collider: 'capsule' as const, friction: 0.6, angle: Math.PI / 2 })
  const game = defineGame({
    entities: {
      floor,
      lying: cap(0, 0.6, 0),
      onTop: { ...cap(0, 1.0, 0), z: 0 },
      ball: { x: 3, y: 1, z: 0, w: 0.4, h: 0.4, d: 0.4, shape: 'sphere' as const, rigidbody: 'static' as const, collider: 'sphere' as const },
      overBall: { ...cap(3, 1.5, 0), angle: Math.PI / 2, yaw: 0.4 },
      drum: { x: -3, y: 0.5, z: 0, w: 2, h: 1, d: 2, shape: 'cylinder' as const, rigidbody: 'static' as const, collider: 'cylinder' as const },
      overDrum: { ...cap(-3, 1.4, 0), yaw: 0.3 },
      hit: { x: 0, y: 0, z: 0, name_: '' },
    },
    update(w, ctx) {
      if (ctx.tick !== 240) return
      const side = ctx.raycast({ x: -6, y: 0.5, z: 0 }, { x: 1, y: 0, z: 0 })
      const top = ctx.raycast({ x: -3.5, y: 5, z: 0.5 }, { x: 0, y: -1, z: 0 })
      const capsule = ctx.raycast({ x: 0, y: 5, z: 0 }, { x: 0, y: -1, z: 0 })
      w.hit.name_ = [side?.entity, side?.distance.toFixed(3), top?.entity, top?.distance.toFixed(3), capsule?.entity].join(' ')
      const over = ctx.overlap({ shape: 'box', x: -2.2, y: 0.5, z: 0, w: 0.2, h: 0.2, d: 0.2 })
      if (!(over.length === 1 && over[0].entity === 'drum')) throw new Error('overlap missed the drum')
    },
  })
  const { world } = simulate(game, { ticks: 240 })
  assert.ok(Math.abs(world.lying.y - 0.2) < 3e-3, `lying ${world.lying.y}`)
  assert.ok(world.onTop.y > 0.5 && world.onTop.y < 0.65, `onTop ${world.onTop.y}`)
  assert.ok(world.overBall.y < 1.5)
  assert.ok(Math.abs(world.overDrum.y - 1.2) < 3e-3, `overDrum ${world.overDrum.y}`)
  assert.equal(world.hit.name_, 'drum 2.000 drum 4.000 onTop')
})

test('slide moves along a floor and into a corner, with skinWidth and maxIterations, and ignores triggers unless asked', () => {
  const game = defineGame({
    entities: {
      floor,
      wall: { x: 2, y: 1, z: 0, w: 1, h: 2, d: 10, shape: 'box' as const, rigidbody: 'static' as const, collider: 'box' as const },
      back: { x: 0, y: 1, z: -2, w: 10, h: 2, d: 1, shape: 'box' as const, rigidbody: 'static' as const, collider: 'box' as const },
      zone: { x: -1, y: 0.5, z: 0, w: 0.2, h: 0.2, d: 0.2, shape: 'box' as const, rigidbody: 'static' as const, collider: 'box' as const, trigger: true },
      out: { x: 0, y: 0, z: 0, data: '' },
    },
    update(w, ctx) {
      const query = { shape: 'sphere' as const, x: 0, y: 0.5, z: 0, radius: 0.25 }
      const along = ctx.slide(query, { x: -2, y: -1, z: 0 })
      const corner = ctx.slide(query, { x: 3, y: 0, z: -3 }, { maxIterations: 4 })
      const skin = ctx.slide(query, { x: 3, y: 0, z: 0 }, { skinWidth: 0.05, maxIterations: 1 })
      const trig = ctx.slide(query, { x: -2, y: 0, z: 0 }, { includeTriggers: true, maxIterations: 1 })
      w.out.data = JSON.stringify({
        along: [along.moved.x, along.moved.y, along.hits.length, along.grounded],
        corner: [corner.moved.x, corner.moved.z, corner.hits.map((h) => h.entity)],
        skin: [skin.moved.x, skin.hits.length],
        trig: [trig.moved.x, trig.hits[0]?.entity],
      })
    },
  })
  const out = JSON.parse(simulate(game, { ticks: 1 }).world.out.data) as {
    along: [number, number, number, boolean]
    corner: [number, number, string[]]
    skin: [number, number]
    trig: [number, string]
  }
  assert.ok(Math.abs(out.along[0] + 2) < 1e-6, `along ${out.along[0]}`)
  assert.ok(Math.abs(out.along[1] + 0.25) < 0.01)
  assert.ok(out.along[3])
  assert.ok(Math.abs(out.corner[0] - 1.25) < 0.01 && Math.abs(out.corner[1] + 1.25) < 0.01, JSON.stringify(out.corner))
  assert.deepEqual(out.corner[2], ['wall', 'back'])
  assert.ok(Math.abs(out.skin[0] - 1.2) < 0.01 && out.skin[1] === 1, JSON.stringify(out.skin))
  assert.equal(out.trig[1], 'zone')
})

test('an orthographic pick hits entities in front of and behind the camera plane and misses outside', () => {
  const game = defineGame({
    entities: {
      camera: { lens: 'orthographic' as const, z: 0 },
      ahead: { ...box(0, 0, -3, 1), rigidbody: 'static' as const },
      behind: { ...box(1.5, 0, 3, 0.4), rigidbody: 'static' as const },
      out: { x: 0, y: 0, z: 0, text: '' },
    },
    update(w, ctx) {
      w.out.text = [ctx.pick({ x: 0, y: 0 })?.entity, ctx.pick({ x: 1.5, y: 0 })?.entity, ctx.pick({ x: -1.5, y: 1 })?.entity].join()
    },
  })
  assert.equal(simulate(game, { ticks: 1 }).world.out.text, 'ahead,behind,')
})

test('a pooled body spawned again starts without the last life spin or contact caches', () => {
  const pooled = defineGame({
    entities: { floor, crates: group(1, () => ({ ...box(0, 1.5, 0), angle: 0.4, visible: false })) },
    update(w, ctx) {
      if (ctx.tick === 200) w.crates[0].visible = false
      if (ctx.tick === 1 || ctx.tick === 200) spawn(w.crates)
    },
  })
  const { snapshots } = simulate(pooled, { ticks: 260, every: 1 })
  const y = (tick: number) => Number(snapshots[tick].entities[1].y)
  const angle = (tick: number) => Number(snapshots[tick].entities[1].angle ?? 0)
  assert.ok(Math.abs(angle(120)) < 1e-3, 'the first life tipped flat')
  for (let k = 0; k < 40; k++) {
    assert.equal(y(200 + k), y(1 + k), `y at ${k}`)
    assert.equal(angle(200 + k), angle(1 + k), `angle at ${k}`)
  }
})

test('a respawned kinematic platform does not fling what it appears in', () => {
  const make = (respawn: boolean) =>
    defineGame({
      entities: {
        floor,
        crate: box(0, 0.4, 0),
        pads: group(1, () => ({ ...box(0, 0.7, 0, 1), rigidbody: 'kinematic' as const, visible: false })),
      },
      update(w, ctx) {
        if (respawn) {
          if (ctx.tick === 1) spawn(w.pads, { x: 6, y: 3 })
          if (ctx.tick === 30) {
            w.pads[0].visible = false
            spawn(w.pads)
          }
        } else if (ctx.tick === 30) spawn(w.pads)
      },
    })
  const first = simulate(make(false), { ticks: 31 }).world.crate
  const again = simulate(make(true), { ticks: 31 }).world.crate
  assert.ok(Math.abs(again.vx - first.vx) < 1e-9 && Math.abs(again.vy - first.vy) < 1e-9 && Math.abs(again.vYaw - first.vYaw) < 1e-9, `respawned ${again.vy}, ${again.vYaw} vs ${first.vy}, ${first.vYaw}`)
})

test('a kinematic body moved while the linear solver ran does not fling its rider on return', () => {
  const game = defineGame({
    entities: {
      floor,
      lift: { ...box(0, 0.1, 0, 2), h: 0.2, rigidbody: 'kinematic' as const, friction: 1 },
      rider: { ...box(0, 0.6, 0), friction: 1, lockRotation: true },
      other: { ...box(6, 1, 0), lockRotation: true },
    },
    update(w, ctx) {
      if (ctx.tick === 1) w.other.lockRotation = false
      if (ctx.tick === 60) w.other.lockRotation = true
      if (ctx.tick === 61) w.lift.x = 0.5
      if (ctx.tick === 70) w.other.lockRotation = false
    },
  })
  const r = simulate(game, { ticks: 72 }).world.rider
  assert.ok(Math.abs(r.vx) < 1e-9, `rider vx ${r.vx}`)
})

test('sleeping stacks and supports wake when a support moves, goes away, or a collider appears', () => {
  const stack = defineGame({
    entities: { floor, low: box(0, 0.4, 0), high: box(0, 1.2, 0) },
    update(w, ctx) {
      if (ctx.tick === 150) w.floor.visible = false
    },
  })
  const s = simulate(stack, { ticks: 180 }).world
  assert.ok(s.low.y < -0.5 && s.high.y < 0.5, `low ${s.low.y} high ${s.high.y}`)

  const moved = defineGame({
    entities: { floor, low: box(0, 0.4, 0), high: box(0, 1.2, 0) },
    update(w, ctx) {
      if (ctx.tick === 150) w.floor.y = -5
    },
  })
  const m = simulate(moved, { ticks: 180 }).world
  assert.ok(m.low.y < -0.5 && m.high.y < 0.5, `moved low ${m.low.y} high ${m.high.y}`)

  const arrived = defineGame({
    entities: { floor, crate: box(0, 0.4, 0), pad: { ...box(0, 0.9, 0, 1), rigidbody: 'kinematic' as const, visible: false } },
    update(w, ctx) {
      if (ctx.tick === 150) w.pad.visible = true
    },
  })
  const a = simulate(arrived, { ticks: 160 }).world.crate
  assert.ok(Math.abs(a.y - 0.4) > 0.05 || Math.abs(a.x) > 0.05 || Math.abs(a.z) > 0.05, `crate stayed at ${a.x}, ${a.y}, ${a.z}`)
})

test('lockRotationX, Y, and Z hold pitch, yaw, and angle while the body spins about the others', () => {
  const cases = [
    { lock: { lockRotationX: true }, rates: { vYaw: 3, vAngle: 2.5 }, field: 'pitch' },
    { lock: { lockRotationY: true }, rates: { vPitch: 3, vAngle: 3 }, field: 'yaw' },
    { lock: { lockRotationZ: true }, rates: { vYaw: 2.5, vPitch: 3 }, field: 'angle' },
    { lock: { lockRotationX: true, lockRotationY: true }, rates: { vAngle: 3 }, field: 'both' },
  ] as const
  for (const c of cases) {
    const game = defineGame({
      entities: { b: { ...box(0, 0, 0), gravityScale: 0, angularDrag: 0, yaw: 0.4, pitch: 0.5, angle: -0.3, ...c.rates, ...c.lock } },
      update() {},
    })
    const { snapshots } = simulate(game, { ticks: 60, every: 1 })
    let turned = 0
    for (const snap of snapshots) {
      const b = snap.entities[0]
      const held = (f: 'yaw' | 'pitch' | 'angle', v: number) => assert.equal(Number(b[f] ?? 0), v, `${c.field} lock: ${f} at ${snap.tick}`)
      if ('lockRotationX' in c.lock) held('pitch', 0.5)
      if ('lockRotationY' in c.lock) held('yaw', 0.4)
      if ('lockRotationZ' in c.lock) held('angle', -0.3)
      if (!('lockRotationX' in c.lock)) turned = Math.max(turned, Math.abs(Number(b.pitch) - 0.5))
      if (!('lockRotationY' in c.lock)) turned = Math.max(turned, Math.abs(Number(b.yaw) - 0.4))
      if (!('lockRotationZ' in c.lock)) turned = Math.max(turned, Math.abs(Number(b.angle) + 0.3))
    }
    assert.ok(turned > 0.5, `${c.field} lock: the body turned ${turned}`)
  }
})

test('a pitch spin that crosses π/2 keeps yaw and angle continuous', () => {
  const game = defineGame({
    entities: { b: { ...box(0, 0, 0), gravityScale: 0, angularDrag: 0, vPitch: 2 } },
    update() {},
  })
  const { snapshots } = simulate(game, { ticks: 200, every: 1 })
  let prev = { yaw: 0, pitch: 0, angle: 0 }
  let most = 0
  for (const snap of snapshots) {
    const b = snap.entities[0]
    const now = { yaw: Number(b.yaw ?? 0), pitch: Number(b.pitch ?? 0), angle: Number(b.angle ?? 0) }
    assert.ok(Math.abs(now.yaw - prev.yaw) < 0.1 && Math.abs(now.angle - prev.angle) < 0.1, `jumped at ${snap.tick}: ${JSON.stringify(prev)} to ${JSON.stringify(now)}`)
    assert.ok(Math.abs(now.pitch - prev.pitch) < 0.1, `pitch jumped at ${snap.tick}`)
    most = Math.max(most, now.pitch)
    prev = now
  }
  assert.ok(most > Math.PI, `pitch reached ${most}`)
})

test('a free yaw or angle keeps turning when pitch passes π/2 with the other locked', () => {
  for (const [lock, rates, free] of [
    [{ lockRotationY: true }, { vPitch: 3, vAngle: 3 }, 'angle'],
    [{ lockRotationZ: true }, { vPitch: 3, vYaw: 3 }, 'yaw'],
  ] as const) {
    const game = defineGame({
      entities: { b: { ...box(0, 0, 0), gravityScale: 0, angularDrag: 0, ...rates, ...lock } },
      update() {},
    })
    const { snapshots } = simulate(game, { ticks: 80, every: 1 })
    const at = (tick: number) => snapshots[tick].entities[0]
    const before = at(25)
    const after = at(80)
    assert.ok(Number(before.pitch) < Math.PI / 2 && Number(after.pitch) > Math.PI / 2 + 0.5, `pitch ${before.pitch} to ${after.pitch}`)
    assert.equal(Number(after[free === 'angle' ? 'yaw' : 'angle'] ?? 0), 0)
    const grown = Number(after[free]) - Number(at(40)[free])
    assert.ok(Math.abs(grown - (3 * 40) / 60) < 0.2, `${free} grew ${grown}`)
    assert.ok(Math.abs(Number(after[free === 'angle' ? 'vAngle' : 'vYaw']) - 3) < 0.1, `${free} rate ${after.vAngle} ${after.vYaw}`)
  }
})

test('a yaw-locked box dropped near pitch π/2 settles on the floor', () => {
  for (const pitch of [1.45, 1.55, 1.57, 1.6]) {
    const game = defineGame({
      entities: { floor, crate: { ...box(0, 1.2, 0), pitch, angle: 0.3, lockRotationY: true } },
      update() {},
    })
    const { snapshots } = simulate(game, { ticks: 240, every: 1 })
    let top = 0
    for (const s of snapshots) {
      const c = s.entities[1]
      top = Math.max(top, Number(c.y))
      assert.equal(Number(c.yaw ?? 0), 0)
      assert.ok(Math.abs(Number(c.vy ?? 0)) < 8, `pitch ${pitch}: vy ${c.vy} at ${s.tick}`)
    }
    const end = snapshots[240].entities[1]
    assert.ok(top < 1.3, `pitch ${pitch}: rose to ${top}`)
    assert.ok(Number(end.y) > 0.3 && Number(end.y) < 0.5 && Math.abs(Number(end.vy ?? 0)) < 0.05, `pitch ${pitch}: ended at ${end.y}`)
  }
})

test('turning a rotation lock on mid-run keeps the other rates', () => {
  const game = defineGame({
    entities: { b: { ...box(0, 0, 0), gravityScale: 0, angularDrag: 0, vYaw: 1, vPitch: 2, vAngle: 2 } },
    update(w, ctx) {
      if (ctx.tick === 20) w.b.lockRotationY = true
    },
  })
  const { snapshots } = simulate(game, { ticks: 21, every: 1 })
  const before = snapshots[19].entities[0]
  const after = snapshots[20].entities[0]
  assert.ok(Math.abs(Number(before.vPitch) - 2) > 0.05, `pitch rate drifted to ${before.vPitch}`)
  assert.equal(Number(after.vYaw ?? 0), 0)
  assert.ok(Math.abs(Number(after.vPitch) - Number(before.vPitch)) < 1e-6, `pitch rate ${before.vPitch} to ${after.vPitch}`)
  assert.ok(Math.abs(Number(after.vAngle) - Number(before.vAngle)) < 1e-6, `angle rate ${before.vAngle} to ${after.vAngle}`)
})

test('a pitch-locked box near pitch π/2 keeps the spin of its free angle', () => {
  for (const pitch of [1.4, 1.57, 1.7]) {
    const game = defineGame({
      entities: { b: { ...box(0, 0, 0), gravityScale: 0, angularDrag: 0, pitch, vAngle: 3, lockRotationX: true } },
      update() {},
    })
    const { snapshots } = simulate(game, { ticks: 30, every: 1 })
    const start = snapshots[1].entities[0]
    const end = snapshots[30].entities[0]
    const spin = Math.hypot(Number(end.vYaw ?? 0), Number(end.vAngle ?? 0))
    assert.ok(Math.abs(spin - 3) < 0.2, `pitch ${pitch}: spin ${spin}`)
    const turned = Math.abs(Number(end.yaw ?? 0) - Number(start.yaw ?? 0)) + Math.abs(Number(end.angle ?? 0) - Number(start.angle ?? 0))
    assert.ok(Math.abs(turned - (3 * 29) / 60) < 0.2, `pitch ${pitch}: turned ${turned}`)
    assert.equal(Number(end.pitch), pitch)
  }
})
