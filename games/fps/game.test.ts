import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Session, type Controls, type EntityState, type EntitiesOf, type Key, type Point3, type World } from 'threejam'
import autopilot from './autopilot.ts'
import game, { TOTAL_ENEMIES, WAVES, WEAPON_IDS, WEAPONS, type WeaponId } from './game.ts'
import { BLOCKS, HALF_X, blocked, wrap } from './level.ts'
import { CONNECTIONS, LIMBS, type EnemyKind } from './ragdoll.ts'

type FPS = World<EntitiesOf<typeof game>>

function harness(isolate = true) {
  let pending: ((world: FPS) => void) | undefined
  const s = new Session({
    ...game,
    update(world, ctx) {
      const change = pending
      pending = undefined
      change?.(world)
      game.update(world, ctx)
    },
  }, { seed: 0 })
  s.start()
  const step = (count = 1, controls: readonly Key[] | Controls = []) => {
    for (let i = 0; i < count; i++) s.step(controls)
  }
  const edit = (change: (world: FPS) => void, controls: readonly Key[] | Controls = []) => {
    pending = change
    s.step(controls)
  }
  const tap = (key: Key) => {
    s.step([key])
    s.step([])
  }
  tap('Space')
  if (isolate) {
    edit((w) => {
      for (const e of w.enemies) e.visible = false
      w.match.spawned = 0
      w.match.spawnTimer = 100000
    })
  }
  return { s, w: s.world, step, edit, tap }
}

type Harness = ReturnType<typeof harness>

function placeEnemy(w: FPS, index: number, x: number, z: number, kind: EnemyKind = 'gunner', frozen = true): void {
  const e = w.enemies[index]
  e.visible = true
  e.kind = kind
  e.x = x; e.y = 0; e.z = z
  e.yaw = 0
  e.health = kind === 'heavy' ? 180 : 90
  e.maxHealth = e.health
  e.mode = frozen ? 'patrol' : 'chase'
  e.homeX = x; e.homeZ = z
  e.patrolX = x; e.patrolZ = z
  e.lastX = w.player.x; e.lastZ = w.player.z
  e.cooldown = frozen ? 100000 : 0
  e.windup = 0
  e.age = frozen ? -100000 : 0
  w.match.spawned = Math.max(w.match.spawned, index + 1)
}

function aim(h: Harness, target: Point3): void {
  const c = h.w.camera
  const dx = target.x - c.x, dy = target.y - c.y, dz = target.z - c.z
  const yaw = Math.atan2(-dx, -dz)
  const pitch = Math.atan2(dy, Math.sqrt(dx * dx + dz * dz))
  const delta = wrap(yaw - c.yaw)
  h.s.step({ keys: [], pointerDelta: { x: -delta / h.w.player.sensitivity, y: (pitch - c.pitch) / h.w.player.sensitivity } })
}

function shoot(h: Harness, index = 0): void {
  const e = h.w.enemies[index]
  aim(h, { x: e.x, y: e.y + 1.3, z: e.z })
  h.tap('Mouse')
}

test('WASD moves relative to the view, Space jumps, and walls and cover stop the player', () => {
  const h = harness()
  const p = h.w.player
  h.step(10, ['W'])
  assert.ok(p.z < 13.3)
  h.step(10, ['S'])
  assert.ok(Math.abs(p.z - 14) < 0.01)
  h.step(10, ['D'])
  assert.ok(p.x > 0.7)
  h.step(10, ['A'])
  assert.ok(Math.abs(p.x) < 0.01)

  h.step(1, ['Space'])
  h.step(12)
  assert.ok(p.y > 1.3, `jump height ${p.y}`)
  h.step(60)
  assert.ok(Math.abs(p.y - 0.88) < 0.02, `landed at ${p.y}`)
  assert.equal(p.onGround, true)

  h.edit((w) => { w.player.z = 12 })
  h.step(240, ['D'])
  assert.ok(p.x <= HALF_X - 0.29 && p.x > HALF_X - 0.5, `wall at ${p.x}`)
  h.edit((w) => { w.player.x = -3.6; w.player.z = 10; w.player.yaw = 0 })
  h.step(90, ['W'])
  const barrier = BLOCKS.find((b) => b.x === -3.6 && b.z === 7.5)
  assert.ok(barrier)
  assert.ok(p.z >= barrier.z + barrier.d / 2 + 0.29, `cover at ${p.z}`)
})

test('mouse-look turns the camera, clamps pitch, and changes forward movement', () => {
  const h = harness()
  assert.equal(game.pointerLock, true)
  const sensitivity = h.w.player.sensitivity
  h.step(1, { pointerDelta: { x: Math.PI / 2 / sensitivity, y: 0.2 } })
  assert.ok(Math.abs(h.w.camera.yaw + Math.PI / 2) < 1e-9)
  assert.ok(Math.abs(h.w.camera.pitch - 0.2 * sensitivity) < 1e-9)
  const z = h.w.player.z
  h.step(10, ['W'])
  assert.ok(h.w.player.x > 0.7)
  assert.ok(Math.abs(h.w.player.z - z) < 1e-9)
  h.step(1, { pointerDelta: { x: 0, y: 10 } })
  assert.equal(h.w.camera.pitch, 1.4)
  h.step(1, { pointerDelta: { x: 0, y: -10 } })
  assert.equal(h.w.camera.pitch, -1.4)
})

const keys: Record<WeaponId, Key> = { pistol: '1', rifle: '2', shotgun: '3' }

for (const id of WEAPON_IDS) {
  test(`${id} fires with its own damage, ammunition, effects, and sound`, () => {
    const h = harness()
    h.edit((w) => placeEnemy(w, 0, 0, 10))
    if (id !== 'pistol') {
      h.tap(keys[id])
      h.step(12)
    }
    assert.equal(h.w.arsenal.current, id)
    assert.equal(h.w[id].visible, true)
    for (const other of WEAPON_IDS) {
      if (other !== id) assert.equal(h.w[other].visible, false)
    }
    aim(h, { x: 0, y: 1.3, z: 10 })
    h.step(1, ['Mouse'])
    const spec = WEAPONS[id]
    const w = h.w
    assert.equal(w.arsenal[`${id}Ammo`], spec.magazine - 1)
    assert.equal(w.match.shots, 1)
    assert.ok(w.enemies[0].health < 90)
    assert.ok(w[id].parts.flash.visible)
    assert.equal(w.tracers.filter((t) => t.visible).length, spec.pellets)
    assert.ok(w.sparks.some((s) => s.visible))
    assert.ok(h.s.sounds.some((s) => s.name === 'shoot'))
    if (id === 'pistol') assert.equal(w.enemies[0].health, 90 - spec.damage)
    if (id === 'rifle') assert.equal(w.enemies[0].health, 90 - spec.damage)
    if (id === 'shotgun') assert.ok(w.enemies[0].health < 90 - 2 * spec.damage)
    h.step(spec.delay + 1, ['Mouse'])
    assert.equal(w.match.shots, spec.auto ? 2 : 1)
  })
}

test('cover blocks shots, and reloading transfers reserve ammunition after a delay', () => {
  const h = harness()
  h.edit((w) => {
    w.player.x = -3.6
    w.player.z = 10
    placeEnemy(w, 0, -3.6, 5)
  })
  aim(h, { x: -3.6, y: 0.6, z: 5 })
  h.tap('Mouse')
  assert.equal(h.w.enemies[0].health, 90)
  assert.equal(h.w.arsenal.pistolAmmo, 11)

  h.tap('R')
  assert.ok(h.w.arsenal.reload > 0)
  h.tap('Mouse')
  assert.equal(h.w.arsenal.pistolAmmo, 11)
  h.step(WEAPONS.pistol.reload)
  assert.equal(h.w.arsenal.pistolAmmo, 12)
  assert.equal(h.w.arsenal.pistolReserve, 59)

  h.edit((w) => {
    w.arsenal.rifleAmmo = 0
    w.arsenal.rifleReserve = 5
  }, ['2'])
  h.step(15)
  assert.ok(h.w.arsenal.reload > 0)
  h.step(WEAPONS.rifle.reload)
  assert.equal(h.w.arsenal.rifleAmmo, 5)
  assert.equal(h.w.arsenal.rifleReserve, 0)
  h.tap('R')
  assert.equal(h.w.arsenal.reload, 0)

  h.tap('3')
  assert.equal(h.w.arsenal.current, 'shotgun')
})

test('enemies patrol, detect the player, navigate around cover, and attack only with line of sight', () => {
  const h = harness()
  h.edit((w) => {
    placeEnemy(w, 0, -9, -10, 'gunner')
    w.enemies[0].patrolX = -7
  })
  const startX = h.w.enemies[0].x
  h.step(30)
  assert.equal(h.w.enemies[0].mode, 'patrol')
  assert.ok(h.w.enemies[0].x > startX)

  h.edit((w) => {
    w.player.x = -9
    w.player.z = -3.5
    placeEnemy(w, 0, -9, -10, 'rusher', false)
  })
  h.step(45)
  assert.equal(h.w.enemies[0].sees, false)
  assert.equal(h.w.player.health, 100)
  let reached = false
  for (let i = 0; i < 600; i++) {
    h.step()
    const e = h.w.enemies[0]
    assert.equal(blocked(e.x, e.z, 0.3), false, `rusher inside cover at ${e.x}, ${e.z}`)
    if (h.w.player.health < 100) {
      reached = true
      break
    }
  }
  assert.equal(reached, true, 'rusher should go around the container and attack')
  assert.equal(h.w.player.health, 88)

  h.edit((w) => {
    w.enemies[0].visible = false
    w.player.x = 0
    w.player.z = 14
    w.player.health = 100
    placeEnemy(w, 1, 0, 5, 'gunner')
    w.enemies[1].age = 0
    w.enemies[1].cooldown = 0
  })
  h.step()
  assert.notEqual(h.w.enemies[1].mode, 'patrol')
  let fired = false
  for (let i = 0; i < 150; i++) {
    h.step()
    if (h.w.bolts.some((b) => b.visible)) fired = true
    if (h.w.player.health < 100) break
  }
  assert.equal(fired, true)
  assert.ok(h.w.player.health < 100)

  h.edit((w) => {
    for (const b of w.bolts) b.visible = false
    w.player.x = -9
    w.player.z = -3.5
    w.player.health = 100
    placeEnemy(w, 1, -9, -10, 'gunner', false)
    w.enemies[1].windup = 1
  })
  h.step(30)
  assert.equal(h.w.bolts.some((b) => b.visible), false)
  assert.equal(h.w.player.health, 100)
})

function transform(e: { x: number; y: number; z: number; yaw: number; pitch: number; angle: number }, p: Point3): Point3 {
  const ca = Math.cos(e.angle), sa = Math.sin(e.angle)
  const cp = Math.cos(e.pitch), sp = Math.sin(e.pitch)
  const cy = Math.cos(e.yaw), sy = Math.sin(e.yaw)
  const x1 = ca * p.x - sa * p.y
  const y1 = sa * p.x + ca * p.y
  const y2 = cp * y1 - sp * p.z
  const z2 = sp * y1 + cp * p.z
  return { x: e.x + cy * x1 + sy * z2, y: e.y + y2, z: e.z - sy * x1 + cy * z2 }
}

function checkJoints(w: Harness['w']): void {
  for (let slot = 0; slot < w.graves.length; slot++) {
    if (!w.graves[slot].active) continue
    for (const c of CONNECTIONS) {
      const a = transform(w.corpses[slot * LIMBS.length + c.a], c.anchorA)
      const b = transform(w.corpses[slot * LIMBS.length + c.b], c.anchorB)
      const gap = Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2)
      assert.ok(gap < 0.08, `ragdoll ${slot} joint gap ${gap}`)
    }
  }
}

test('killing shots create jointed ragdolls that move in the shot direction and can be reused', () => {
  const h = harness()
  for (let n = 0; n < 8; n++) {
    const direction = n % 2 === 0 ? -1 : 1
    h.edit((w) => {
      w.player.x = 0
      w.player.z = direction < 0 ? 14 : 10
      placeEnemy(w, 0, 0, 12)
      w.enemies[0].health = 1
      w.enemies[0].yaw = n * 0.7
      w.match.spawned = 0
      w.match.spawnTimer = 100000
    })
    shoot(h)
    assert.equal(h.w.enemies[0].visible, false)
    const slot = h.w.graves.findIndex((g) => g.active && g.age <= 1)
    assert.ok(slot >= 0)
    const chest = h.w.corpses[slot * LIMBS.length + 1]
    assert.equal(chest.rigidbody, 'dynamic')
    assert.ok(chest.vz * direction > 1, `chest velocity ${chest.vz}`)
    const z = chest.z
    h.step(15)
    assert.ok((chest.z - z) * direction > 0.1)
    checkJoints(h.w)
  }
  assert.equal(h.w.match.kills, 8)
  assert.equal(h.w.graves.filter((g) => g.active).length, h.w.graves.length)
  h.step(180)
  checkJoints(h.w)
  for (let slot = 0; slot < h.w.graves.length; slot++) {
    const chest = h.w.corpses[slot * LIMBS.length + 1]
    assert.ok(chest.y > 0 && chest.y < 1, `settled chest ${chest.y}`)
  }
})

test('health and ammunition pickups restore supplies and respawn', () => {
  const h = harness()
  h.edit((w) => {
    w.player.health = 40
    w.player.x = w.pickups[0].x
    w.player.z = w.pickups[0].z
  })
  assert.equal(h.w.player.health, 75)
  assert.equal(h.w.pickups[0].visible, false)
  h.edit((w) => {
    w.player.x = w.pickups[1].x
    w.player.z = w.pickups[1].z
  })
  assert.ok(h.w.arsenal.rifleReserve > WEAPONS.rifle.reserve)
  assert.equal(h.w.pickups[1].visible, false)
  h.edit((w) => { w.player.x = 0; w.player.z = 14 })
  h.step(900)
  assert.equal(h.w.pickups[0].visible, true)
  assert.equal(h.w.pickups[1].visible, true)
})

function assertFresh(h: Harness): void {
  const w = h.w
  assert.equal(w.match.state, 'play')
  assert.equal(w.match.wave, 1)
  assert.equal(w.match.kills, 0)
  assert.equal(w.match.score, 0)
  assert.equal(w.match.shots, 0)
  assert.equal(w.player.health, 100)
  assert.equal(w.player.x, 0)
  assert.equal(w.player.z, 14)
  assert.equal(w.player.yaw, 0)
  assert.equal(w.arsenal.current, 'pistol')
  assert.equal(w.arsenal.pistolAmmo, WEAPONS.pistol.magazine)
  assert.equal(w.arsenal.rifleAmmo, WEAPONS.rifle.magazine)
  assert.equal(w.arsenal.shotgunAmmo, WEAPONS.shotgun.magazine)
  assert.ok(w.corpses.every((b) => !b.visible))
  assert.ok(w.graves.every((g) => !g.active))
  assert.ok(w.bolts.every((b) => !b.visible))
  assert.ok(w.pickups.every((p) => p.visible))
}

// Both full-game tests use the same first run; each can also run on its own.
let recorded: ReturnType<typeof recordFullGame> | undefined
function recordFullGame() {
  const h = harness(false)
  const waves = new Set<number>()
  const states = new Map<number, EntityState[]>()
  let reused = false
  let collected = false
  while (h.s.tick < 7200 && h.w.match.state === 'play') {
    h.s.step(h.s.drive(autopilot))
    waves.add(h.w.match.wave)
    if (h.w.match.kills > h.w.graves.length) reused = true
    if (h.w.pickups.some((p) => !p.visible)) collected = true
    if (h.s.tick % 300 === 0) states.set(h.s.tick, structuredClone(h.s.state()))
  }
  return { h, waves, states, reused, collected, ticks: h.s.tick, outcome: h.w.match.state, wave: h.w.match.wave, final: structuredClone(h.s.state()), sounds: structuredClone(h.s.sounds) }
}
function fullGame() {
  recorded ??= recordFullGame()
  return recorded
}

test('the autopilot clears every wave, and victory restarts the whole game', () => {
  const { h, waves } = fullGame()
  assert.equal(h.w.match.state, 'won')
  assert.deepEqual([...waves], WAVES.map((_, i) => i + 1))
  assert.equal(h.w.match.kills, TOTAL_ENEMIES)
  assert.equal(h.w.menuTitle.text, 'OUTPOST SECURED')
  assert.equal(h.w.menu.visible, true)
  checkJoints(h.w)
  h.step(31)
  h.tap('Space')
  assertFresh(h)
})

test('defeat shows its screen, and defeat and manual restarts restore the game', () => {
  const h = harness(false)
  h.edit((w) => { w.player.health = 5 })
  for (let i = 0; i < 1200 && h.w.match.state === 'play'; i++) h.step()
  assert.equal(h.w.match.state, 'lost')
  assert.equal(h.w.player.health, 0)
  assert.equal(h.w.menuTitle.text, 'OUTPOST OVERRUN')
  h.step(31)
  h.tap('Space')
  assertFresh(h)

  h.edit((w) => {
    placeEnemy(w, 0, 0, 10)
    w.enemies[0].health = 1
  })
  shoot(h)
  assert.ok(h.w.corpses.some((b) => b.visible))
  h.tap('P')
  assert.equal(h.w.match.state, 'paused')
  const ticks = h.w.match.ticks
  h.step(10)
  assert.equal(h.w.match.ticks, ticks)
  h.tap('P')
  assert.equal(h.w.match.state, 'play')
  h.tap('P')
  h.tap('R')
  assertFresh(h)
})

test('the same seed and inputs produce the same full game', () => {
  const a = fullGame()
  const b = harness(false)
  while (b.s.tick < 7200 && b.w.match.state === 'play') {
    b.s.step(b.s.drive(autopilot))
    if (b.s.tick % 300 === 0) assert.deepEqual(b.s.state(), a.states.get(b.s.tick))
  }
  assert.equal(b.s.tick, a.ticks)
  assert.equal(a.outcome, 'won')
  assert.equal(a.wave, WAVES.length)
  assert.equal(b.w.match.state, 'won')
  assert.equal(b.w.match.wave, WAVES.length)
  assert.equal(a.reused, true)
  assert.equal(a.collected, true)
  assert.deepEqual(b.s.state(), a.final)
  assert.deepEqual(b.s.sounds, a.sounds)
})

test('a rusher that sees the player over low cover walks around it', () => {
  const h = harness()
  h.edit((w) => {
    w.player.x = 0
    w.player.z = 4
    placeEnemy(w, 0, 0, -3, 'rusher', false)
    w.enemies[0].cooldown = 100000
  })
  assert.equal(h.w.enemies[0].sees, true)
  let wentAround = false
  for (let i = 0; i < 240; i++) {
    h.step()
    const e = h.w.enemies[0]
    assert.equal(blocked(e.x, e.z, 0.3), false)
    if (Math.abs(e.x) > 1.8) wentAround = true
  }
  assert.equal(wentAround, true)
  assert.ok(h.w.enemies[0].z > 2, `rusher ended at ${h.w.enemies[0].x}, ${h.w.enemies[0].z}`)
})

test('living enemies block the player, who can move away and pass through their ragdolls', () => {
  const h = harness()
  const holdEnemy = (w: FPS) => {
    const e = w.enemies[0]
    e.x = 0
    e.z = 12
    e.cooldown = 100000
    e.windup = 0
  }
  h.edit((w) => placeEnemy(w, 0, 0, 12))
  for (let i = 0; i < 60; i++) h.edit(holdEnemy, ['W'])
  const p = h.w.player
  assert.ok(p.z >= 12.62 && p.z < 12.7, `player stopped at ${p.z}`)

  h.edit(holdEnemy, ['S'])
  assert.ok(p.z > 12.7)

  h.edit((w) => {
    holdEnemy(w)
    w.enemies[0].health = 1
  })
  shoot(h)
  assert.equal(h.w.enemies[0].visible, false)
  h.edit((w) => {
    w.player.x = 0
    w.player.z = 13
    w.player.yaw = 0
  })
  h.step(40, ['W'])
  assert.ok(p.z < 11, `player passed the ragdoll to ${p.z}`)
})

test('one shotgun blast at the head counts as one headshot', () => {
  const h = harness()
  h.edit((w) => {
    placeEnemy(w, 0, 0, 12.5, 'heavy')
    w.enemies[0].health = 1000
    w.enemies[0].maxHealth = 1000
  }, ['3'])
  h.step(12)
  const e = h.w.enemies[0]
  aim(h, { x: e.x, y: 1.77, z: e.z })
  h.step(1, ['Mouse'])
  assert.equal(h.w.match.shots, 1)
  assert.ok(1000 - e.health > WEAPONS.shotgun.damage * 2, 'more than one pellet should hit the head')
  assert.equal(h.w.match.headshots, 1)
})

test('sliding along either side wall cannot carry the player into or through an enemy', () => {
  for (const side of [-1, 1]) {
    const h = harness()
    const x = side * 15.4
    h.edit((w) => {
      w.player.x = x
      w.player.z = 12
      placeEnemy(w, 0, x, 10)
    })
    for (let i = 0; i < 120; i++) {
      h.edit((w) => {
        w.enemies[0].x = x
        w.enemies[0].z = 10
        w.enemies[0].cooldown = 100000
        w.enemies[0].windup = 0
      }, ['W', side < 0 ? 'A' : 'D'])
      const p = h.w.player
      const d = Math.sqrt((p.x - x) ** 2 + (p.z - 10) ** 2)
      assert.ok(d >= 0.625 - 1e-6, `side ${side}, tick ${i}: distance ${d}`)
      assert.ok(p.z > 10, `side ${side}: player passed the enemy to ${p.z}`)
      assert.ok(Math.abs(p.x) <= HALF_X - 0.29, `side ${side}: player inside wall at ${p.x}`)
    }
    assert.ok(h.w.player.z < 11)
    const before = h.w.player.z
    h.step(10, ['S'])
    assert.ok(h.w.player.z > before + 0.5)
  }
})

test('stored game values use positive zero, including the damage indicator and enemy animations', () => {
  const h = harness()
  const check = (label: string): void => {
    const visit = (value: unknown, path: string): void => {
      if (typeof value === 'number') {
        assert.equal(Object.is(value, -0), false, `${label}: ${path} is -0`)
      } else if (value !== null && typeof value === 'object') {
        for (const [key, child] of Object.entries(value)) visit(child, `${path}.${key}`)
      }
    }
    visit(h.s.state(), 'state')
  }
  check('start')

  for (const angle of [0, Math.PI / 2, Math.PI, -Math.PI / 2, -Math.PI]) {
    h.edit((w) => {
      w.match.hurtAngle = angle
      placeEnemy(w, 0, 0, 10, 'rusher')
      w.player.x = 0
      w.player.z = 14
      w.player.yaw = 0
    })
    assert.equal(Object.is(h.w.damageDirection.x, -0), false)
    if (angle === 0) assert.equal(h.w.damageDirection.x, 0)
    check(`damage angle ${angle}`)
    for (const key of ['W', 'S', 'A', 'D'] as const) {
      h.step(2, [key])
      check(`moving ${key}`)
    }
    h.step(2)
    check('stopped')
  }

  h.edit((w) => {
    w.player.x = 0
    w.player.z = 14
    w.player.yaw = 0
    placeEnemy(w, 0, 0, 10, 'rusher')
    w.enemies[0].health = 1
  })
  shoot(h)
  assert.equal(h.w.enemies[0].visible, false)
  check('killing shot')
  for (let i = 0; i < 30; i++) {
    h.step()
    check(`ragdoll tick ${i}`)
  }
})
