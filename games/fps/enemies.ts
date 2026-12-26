import { spawn, type Context, type Point3 } from 'threejam'
import { SPAWNS, blocked, clearPath, clamp, distance, flowField, waypoint, wrap, type Flat } from './level.ts'
import { CONNECTIONS, ENEMIES, LEVEL, LIMBS, RAGDOLLS, jointName, tone, type EnemyKind } from './ragdoll.ts'
import { BODY_DISTANCE, type FPS, type Enemy } from './scene.ts'
import { normalizeZero, clearCorpse, effect } from './shared.ts'

function makeCorpse(world: FPS, ctx: Context, e: Enemy, direction: Point3, impulse: number): void {
  let slot = world.graves.findIndex((g) => !g.active)
  if (slot < 0) {
    slot = 0
    for (let i = 1; i < RAGDOLLS; i++) if (world.graves[i].age > world.graves[slot].age) slot = i
  }
  clearCorpse(world, ctx, slot)
  const c = Math.cos(e.yaw), s = Math.sin(e.yaw)
  for (let i = 0; i < LIMBS.length; i++) {
    const l = LIMBS[i]
    const b = world.corpses[slot * LIMBS.length + i]
    b.x = normalizeZero(e.x + c * l.x + s * l.z)
    b.y = normalizeZero(e.y + l.y)
    b.z = normalizeZero(e.z - s * l.x + c * l.z)
    b.yaw = e.yaw; b.pitch = 0; b.angle = 0
    b.color = tone(e.kind, l.tone)
    b.rigidbody = 'dynamic'
    b.visible = true
  }
  for (let i = 0; i < CONNECTIONS.length; i++) {
    const j = ctx.joints[jointName(slot, i)]
    j.relink()
    j.enabled = true
  }
  for (let i = 0; i < LIMBS.length; i++) {
    const l = LIMBS[i]
    const b = world.corpses[slot * LIMBS.length + i]
    const strength = impulse * (i <= 2 ? 1.25 : 0.65) * l.mass
    ctx.applyImpulse(b, { x: direction.x * strength, y: Math.max(0, direction.y) * strength + l.mass * 1.2, z: direction.z * strength })
  }
  const chest = world.corpses[slot * LIMBS.length + 1]
  ctx.applyImpulse(chest, { x: direction.x * 5, y: 1, z: direction.z * 5 }, { x: chest.x, y: chest.y + 0.2, z: chest.z })
  world.graves[slot].active = true
  world.graves[slot].age = 0
}

export function alert(e: Enemy, target: Flat): void {
  if (e.mode === 'patrol') e.mode = 'chase'
  e.lastX = target.x
  e.lastZ = target.z
}

export function damageEnemy(world: FPS, ctx: Context, e: Enemy, damage: number, direction: Point3, impulse: number, head: boolean): void {
  if (!e.visible) return
  e.health = normalizeZero(e.health - damage)
  e.flash = 6
  alert(e, world.player)
  if (e.health > 0) return
  e.health = 0
  e.visible = false
  const m = world.match
  m.kills++
  m.score += ENEMIES[e.kind].score + (head ? 50 : 0)
  makeCorpse(world, ctx, e, direction, impulse)
  ctx.play('explode', { volume: 0.18, pitch: 1.5, at: { x: e.x, y: 1, z: e.z }, range: 40 })
}

function lineOfSight(ctx: Context, from: Point3, to: Point3): boolean {
  const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z
  const len = Math.sqrt(dx * dx + dy * dy + dz * dz)
  if (len < 0.001) return true
  return ctx.raycast(from, { x: dx / len, y: dy / len, z: dz / len }, { maxDistance: len, mask: LEVEL }) === null
}

function damagePlayer(world: FPS, ctx: Context, damage: number, from: Flat): void {
  const p = world.player
  const m = world.match
  if (m.state !== 'play') return
  p.health = Math.max(0, p.health - damage)
  m.hurt = 24
  m.hurtAngle = wrap(Math.atan2(-(from.x - p.x), -(from.z - p.z)) - p.yaw)
  ctx.play('hit', { volume: 0.5, pitch: 0.65 })
  if (p.health === 0) {
    m.state = 'lost'
    m.endTimer = 0
    p.vx = 0; p.vz = 0
    ctx.play('lose', { volume: 0.5 })
  }
}

function enemyMove(world: FPS, ctx: Context, e: Enemy, dx: number, dz: number, speed: number): boolean {
  const len = Math.sqrt(dx * dx + dz * dz)
  if (len < 0.0001) return false
  let mx = dx / len, mz = dz / len
  for (const other of world.enemies) {
    if (other === e || !other.visible) continue
    const ox = e.x - other.x, oz = e.z - other.z
    const d = Math.sqrt(ox * ox + oz * oz)
    if (d > 0.001 && d < 0.85) {
      mx += (ox / d) * (0.85 - d) * 1.8
      mz += (oz / d) * (0.85 - d) * 1.8
    }
  }
  const pd = distance(e, world.player)
  if (pd > 0.001 && pd < 0.85) {
    mx += ((e.x - world.player.x) / pd) * 1.5
    mz += ((e.z - world.player.z) / pd) * 1.5
  }
  const ml = Math.sqrt(mx * mx + mz * mz)
  if (ml < 0.0001) return false
  const step = Math.min(speed * ctx.dt, len)
  mx = (mx / ml) * step
  mz = (mz / ml) * step
  const beforeX = e.x, beforeZ = e.z
  const p = world.player
  const free = (x: number, z: number): boolean => {
    if (blocked(x, z, 0.32)) return false
    if (p.y - 0.88 >= e.y + 1.92 || p.y + 0.88 <= e.y) return true
    const next = distance(p, { x, z })
    return next >= BODY_DISTANCE || next >= pd
  }
  if (free(e.x + mx, e.z + mz)) {
    e.x = normalizeZero(e.x + mx)
    e.z = normalizeZero(e.z + mz)
  } else if (free(e.x + mx, e.z)) {
    e.x = normalizeZero(e.x + mx)
  } else if (free(e.x, e.z + mz)) {
    e.z = normalizeZero(e.z + mz)
  }
  return e.x !== beforeX || e.z !== beforeZ
}

function shootBolt(world: FPS, ctx: Context, e: Enemy): void {
  const p = world.player
  const from = { x: e.x, y: e.y + 1.35, z: e.z }
  const to = { x: p.x, y: p.y + 0.35, z: p.z }
  if (!lineOfSight(ctx, from, to)) return
  let b = spawn(world.bolts)
  if (b === undefined) return
  const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z
  const len = Math.sqrt(dx * dx + dy * dy + dz * dz)
  if (len < 0.001) {
    b.visible = false
    return
  }
  const speed = e.kind === 'heavy' ? 15 : 13
  b.x = from.x; b.y = from.y; b.z = from.z
  b.vx = normalizeZero(dx / len * speed); b.vy = normalizeZero(dy / len * speed); b.vz = normalizeZero(dz / len * speed)
  b.life = 180
  b.damage = e.kind === 'heavy' ? 11 : 9
  b.color = e.kind === 'heavy' ? '#c58cff' : '#ff6b4a'
  b.emissive = b.color
  ctx.play('shoot', { volume: 0.3, pitch: e.kind === 'heavy' ? 0.4 : 0.55, at: from, range: 45 })
}

export function updateEnemies(world: FPS, ctx: Context): void {
  const p = world.player
  let field: Int16Array | undefined
  for (const [i, e] of world.enemies.entries()) {
    if (!e.visible) continue
    e.age++
    e.cooldown = Math.max(0, e.cooldown - 1)
    e.flash = Math.max(0, e.flash - 1)
    const spec = ENEMIES[e.kind]
    const d = distance(e, p)
    const eye = { x: e.x, y: e.y + 1.35, z: e.z }
    e.sees = d < 40 && lineOfSight(ctx, eye, { x: p.x, y: p.y + 0.35, z: p.z })
    if (e.mode === 'patrol') {
      if ((e.sees && d < 19) || d < 3.5 || e.age > 600) alert(e, p)
    } else if (e.sees) {
      e.lastX = p.x
      e.lastZ = p.z
    }

    let moved = false
    if (e.mode === 'patrol') {
      const target = e.patrolBack ? { x: e.homeX, z: e.homeZ } : { x: e.patrolX, z: e.patrolZ }
      if (distance(e, target) < 0.3) e.patrolBack = !e.patrolBack
      const dx = target.x - e.x, dz = target.z - e.z
      moved = enemyMove(world, ctx, e, dx, dz, spec.speed * 0.4)
      if (moved) e.yaw = normalizeZero(Math.atan2(-dx, -dz))
    } else {
      const melee = e.kind === 'rusher'
      const range = melee ? 1.45 : e.kind === 'heavy' ? 12 : 10
      const inRange = e.sees && d <= range
      if (inRange) {
        e.mode = 'attack'
        if (!melee) {
          const side = Math.floor((e.age + i * 47) / 100) % 2 === 0 ? 1 : -1
          const dx = (p.x - e.x) / Math.max(d, 0.001)
          const dz = (p.z - e.z) / Math.max(d, 0.001)
          if (d < 4) moved = enemyMove(world, ctx, e, -dx, -dz, spec.speed * 0.6)
          else moved = enemyMove(world, ctx, e, -dz * side, dx * side, spec.speed * 0.35)
        }
      } else {
        e.mode = 'chase'
        const target = { x: e.lastX, z: e.lastZ }
        if ((e.age + i) % 12 === 0 || (e.navX === 0 && e.navZ === 0) || distance(e, { x: e.navX, z: e.navZ }) < 0.25) {
          const next = e.sees && clearPath(e, target) ? target : waypoint(e, p, field ??= flowField(p))
          e.navX = next.x
          e.navZ = next.z
        }
        moved = enemyMove(world, ctx, e, e.navX - e.x, e.navZ - e.z, spec.speed)
      }
      const facing = e.sees || inRange ? p : { x: e.navX, z: e.navZ }
      const want = Math.atan2(-(facing.x - e.x), -(facing.z - e.z))
      e.yaw = wrap(e.yaw + clamp(wrap(want - e.yaw), -0.18, 0.18))

      if (e.windup > 0) {
        e.windup--
        if (e.windup === 0) {
          if (melee) {
            if (d < 1.9 && lineOfSight(ctx, eye, { x: p.x, y: p.y + 0.35, z: p.z })) {
              damagePlayer(world, ctx, 12, e)
            }
            e.cooldown = 55
          } else {
            shootBolt(world, ctx, e)
            if (e.kind === 'heavy' && e.burst > 0) {
              e.burst--
              e.cooldown = 12
            } else {
              e.cooldown = e.kind === 'heavy' ? 110 : 85 + Math.floor(ctx.random() * 35)
              if (e.kind === 'heavy') e.burst = 2
            }
          }
        }
      } else if (e.cooldown === 0 && e.sees && d <= (melee ? 1.65 : 30)) {
        e.windup = melee ? 22 : e.kind === 'heavy' && e.burst < 2 ? 1 : 30
      }
    }

    const swing = moved ? Math.sin(e.age * (e.kind === 'rusher' ? 0.25 : 0.17)) * 0.45 : 0
    e.parts.legL.pitch = normalizeZero(swing)
    e.parts.legR.pitch = normalizeZero(-swing)
    if (e.kind === 'rusher') {
      e.parts.armL.pitch = e.windup > 0 ? 1.5 : normalizeZero(-swing)
      e.parts.armR.pitch = e.windup > 0 ? 1.5 : normalizeZero(swing)
    } else {
      e.parts.armL.pitch = 1.25
      e.parts.armR.pitch = 1.25
    }
    for (const arm of [e.parts.armL, e.parts.armR]) {
      arm.y = 1.58 - Math.cos(arm.pitch) * 0.3
      arm.z = normalizeZero(-Math.sin(arm.pitch) * 0.3)
    }
    e.parts.chest.emissive = e.flash > 0 ? '#ffffff' : '#000000'
    e.parts.chest.emissiveIntensity = e.flash > 0 ? 0.65 : 1
    e.parts.visor.color = e.windup > 0 ? '#fff2a8' : '#ff3d4d'
    e.parts.visor.emissive = e.parts.visor.color
    if (world.match.state !== 'play') return
  }
}

export function updateBolts(world: FPS, ctx: Context): void {
  const p = world.player
  for (const b of world.bolts) {
    if (!b.visible) continue
    const dx = b.vx * ctx.dt, dy = b.vy * ctx.dt, dz = b.vz * ctx.dt
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz)
    const wall = ctx.raycast(b, { x: dx, y: dy, z: dz }, { maxDistance: len, mask: LEVEL })
    const px = p.x - b.x, py = clamp(b.y + dy, p.y - 0.8, p.y + 0.8) - b.y, pz = p.z - b.z
    const t = len > 0 ? clamp((px * dx + py * dy + pz * dz) / (len * len), 0, 1) : 0
    const cx = b.x + dx * t, cy = b.y + dy * t, cz = b.z + dz * t
    const horizontal = Math.sqrt((cx - p.x) * (cx - p.x) + (cz - p.z) * (cz - p.z))
    const hitPlayer = horizontal < 0.4 && cy > p.y - 0.95 && cy < p.y + 0.95 && (wall === null || wall.distance >= len * t)
    if (hitPlayer) {
      b.visible = false
      damagePlayer(world, ctx, b.damage, { x: b.x - b.vx, z: b.z - b.vz })
    } else if (wall !== null) {
      b.visible = false
      effect(world, wall.point, b.color, 2, ctx)
    } else {
      b.x = normalizeZero(b.x + dx); b.y = normalizeZero(b.y + dy); b.z = normalizeZero(b.z + dz)
      b.life--
      if (b.life <= 0) b.visible = false
    }
  }
}

export function spawnEnemy(world: FPS, ctx: Context, kind: EnemyKind): boolean {
  const e = world.enemies.find((enemy) => !enemy.visible)
  if (e === undefined) return false
  const m = world.match
  let position: Flat | undefined
  if (m.wave === 1 && m.spawned < 2) {
    position = SPAWNS[m.spawned]
  } else {
    const offset = Math.floor(ctx.random() * (SPAWNS.length - 2))
    for (let i = 0; i < SPAWNS.length - 2; i++) {
      const candidate = SPAWNS[2 + ((offset + i) % (SPAWNS.length - 2))]
      if (distance(candidate, world.player) < 7) continue
      if (world.enemies.some((other) => other.visible && distance(other, candidate) < 1.2)) continue
      position = candidate
      break
    }
    if (position === undefined) {
      let farthest = -1
      for (const candidate of SPAWNS) {
        const d = distance(candidate, world.player)
        if (d > farthest) {
          farthest = d
          position = candidate
        }
      }
    }
  }
  if (position === undefined) return false
  const spec = ENEMIES[kind]
  e.visible = true
  e.x = position.x; e.y = 0; e.z = position.z
  e.kind = kind
  e.mode = 'patrol'
  e.health = spec.health; e.maxHealth = spec.health
  e.homeX = position.x; e.homeZ = position.z
  e.patrolX = position.x; e.patrolZ = position.z
  for (const [dx, dz] of [[1.5, 0], [-1.5, 0], [0, 1.5], [0, -1.5]]) {
    if (!blocked(position.x + dx, position.z + dz, 0.5)) {
      e.patrolX = position.x + dx
      e.patrolZ = position.z + dz
      break
    }
  }
  e.patrolBack = false
  e.lastX = position.x; e.lastZ = position.z
  e.navX = 0; e.navZ = 0
  e.cooldown = 75; e.windup = 0; e.flash = 0; e.age = 0; e.sees = false
  e.burst = kind === 'heavy' ? 2 : 0
  e.yaw = normalizeZero(Math.atan2(-(world.player.x - e.x), -(world.player.z - e.z)))
  const parts = e.parts
  for (const part of [parts.chest, parts.armL, parts.armR, parts.shoulderL, parts.shoulderR]) part.color = spec.color
  parts.chest.emissive = '#000000'
  e.parts.shoulderL.w = kind === 'heavy' ? 0.36 : 0.23
  e.parts.shoulderR.w = kind === 'heavy' ? 0.36 : 0.23
  e.parts.gun.visible = kind !== 'rusher'
  effect(world, { x: e.x, y: 1, z: e.z }, spec.color, 4, ctx)
  return true
}
