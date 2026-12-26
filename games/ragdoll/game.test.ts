import assert from 'node:assert/strict'
import { test } from 'node:test'
import { simulate, type EntityState } from 'threejam'
import autopilot from './autopilot.ts'
import ragdoll from './game.ts'

type Vec = [number, number, number]
const num = (e: EntityState, f: string) => Number(e[f] ?? 0)

// The rotation of an entity's yaw, pitch, and angle.
function turnOf(e: EntityState): number[] {
  const [ca, sa, cy, sy, cp, sp] = [Math.cos(num(e, 'angle')), Math.sin(num(e, 'angle')), Math.cos(num(e, 'yaw')), Math.sin(num(e, 'yaw')), Math.cos(num(e, 'pitch')), Math.sin(num(e, 'pitch'))]
  return [cy * ca + sy * sp * sa, sy * sp * ca - cy * sa, sy * cp, cp * sa, cp * ca, -sp, cy * sp * sa - sy * ca, sy * sa + cy * sp * ca, cy * cp]
}

function toWorld(e: EntityState, l: Vec): Vec {
  const m = turnOf(e)
  return [num(e, 'x') + m[0] * l[0] + m[1] * l[1] + m[2] * l[2], num(e, 'y') + m[3] * l[0] + m[4] * l[1] + m[5] * l[2], num(e, 'z') + m[6] * l[0] + m[7] * l[1] + m[8] * l[2]]
}

function toLocal(e: EntityState, w: Vec): Vec {
  const m = turnOf(e)
  const d: Vec = [w[0] - num(e, 'x'), w[1] - num(e, 'y'), w[2] - num(e, 'z')]
  return [m[0] * d[0] + m[3] * d[1] + m[6] * d[2], m[1] * d[0] + m[4] * d[1] + m[7] * d[2], m[2] * d[0] + m[5] * d[1] + m[8] * d[2]]
}

const bodiesOf = (entities: readonly EntityState[]) => entities.filter((e) => e.name.startsWith('bodies['))

test('the ragdoll falls and settles within 300 ticks with its joints held', () => {
  const { snapshots } = simulate(ragdoll, { ticks: 300, every: 1 })
  const start = bodiesOf(snapshots[0].entities)
  const end = bodiesOf(snapshots[300].entities)
  const joints = ragdoll.joints ?? {}
  for (const [name, joint] of Object.entries(joints)) {
    const a = Number(/\[(\d+)\]/.exec(joint.a)?.[1])
    const b = Number(/\[(\d+)\]/.exec(joint.b ?? '')?.[1])
    const anchor = joint.anchor ?? { x: 0, y: 0, z: 0 }
    const w: Vec = [anchor.x, anchor.y, anchor.z]
    const pa = toWorld(end[a], toLocal(start[a], w))
    const pb = toWorld(end[b], toLocal(start[b], w))
    const gap = Math.sqrt((pa[0] - pb[0]) * (pa[0] - pb[0]) + (pa[1] - pb[1]) * (pa[1] - pb[1]) + (pa[2] - pb[2]) * (pa[2] - pb[2]))
    assert.ok(gap < 0.01, `${name} gap ${gap}`)
  }
  for (const e of end) {
    for (const f of ['x', 'y', 'z', 'angle', 'yaw', 'pitch']) assert.ok(Number.isFinite(num(e, f)), `${e.name}.${f}`)
    const speed = Math.sqrt(num(e, 'vx') * num(e, 'vx') + num(e, 'vy') * num(e, 'vy') + num(e, 'vz') * num(e, 'vz'))
    assert.ok(speed < 0.05, `${e.name} speed ${speed}`)
  }
  assert.ok(num(end[1], 'y') < 0.5, `chest ${num(end[1], 'y')}`)
})

test('the tilted box lies flat, and the hero rests with its feet at the floor top', () => {
  const { world } = simulate(ragdoll, { ticks: 300 })
  const angle = world.crate.angle
  assert.ok(Math.abs(angle - (Math.PI / 2) * Math.round(angle / (Math.PI / 2))) < 0.01, `crate angle ${angle}`)
  assert.ok(Math.abs(world.crate.y - 0.4) < 2e-3)
  // The hero's origin is at its feet, and its default collider is centered on the model.
  assert.ok(Math.abs(world.hero.y) < 2e-3, `hero y ${world.hero.y}`)
  assert.equal(world.hero.grounded, true)
})

test('Space knocks the ragdoll over, the autopilot presses it at tick 120, and R puts everything back', () => {
  const still = simulate(ragdoll, { ticks: 140 }).world.bodies[1]
  const knocked = simulate(ragdoll, { ticks: 140, drive: autopilot })
  const chest = knocked.world.bodies[1]
  assert.equal(knocked.world.game.knocks, 1)
  assert.ok(Math.abs(chest.z - still.z) + Math.abs(chest.x - still.x) > 0.1, `chest ${chest.x}, ${chest.z}`)
  const reset = simulate(ragdoll, { ticks: 60, press: ['Space@20', 'R@60'] }).world
  assert.equal(reset.game.ticks, 0)
  const fresh = simulate(ragdoll, { ticks: 1 }).world
  for (const [i, b] of reset.bodies.entries()) {
    assert.ok(Math.abs(b.x - fresh.bodies[i].x) < 1e-6 && Math.abs(b.y - fresh.bodies[i].y) < 1e-6, `${b.name}`)
  }
})
