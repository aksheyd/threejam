import type { Context } from 'threejam'
import { distance, wrap } from './level.ts'
import { WEAPON_IDS, WEAPONS, WAVES, MAX_ACTIVE, type FPS } from './scene.ts'
import { ammo, setAmmo, notify } from './shared.ts'
import { spawnEnemy } from './enemies.ts'

function supply(world: FPS, amount: number): void {
  for (const id of WEAPON_IDS) {
    const current = ammo(world, id)
    const spec = WEAPONS[id]
    setAmmo(world, id, current.loaded, Math.min(spec.maxReserve, current.reserve + Math.ceil(spec.magazine * amount)))
  }
}

export function updateWaves(world: FPS, ctx: Context): void {
  const m = world.match
  const active = world.enemies.filter((e) => e.visible).length
  const wave = WAVES[m.wave - 1]
  if (m.intermission > 0) {
    m.intermission--
    if (m.intermission === 0) {
      m.wave++
      m.spawned = 0
      m.spawnTimer = 1
      notify(world, `WAVE ${m.wave}`, 150)
    }
    return
  }
  if (m.spawned < wave.length) {
    m.spawnTimer--
    if (m.spawnTimer <= 0 && active < MAX_ACTIVE) {
      if (spawnEnemy(world, ctx, wave[m.spawned])) {
        m.spawned++
        m.spawnTimer = m.wave === 1 && m.spawned < 2 ? 1 : 100
      }
    }
    return
  }
  if (active > 0) return
  for (const b of world.bolts) b.visible = false
  if (m.wave >= WAVES.length) {
    m.state = 'won'
    m.endTimer = 0
    m.score += Math.ceil(world.player.health) * 5
    world.player.vx = 0; world.player.vz = 0
    ctx.play('score', { volume: 0.6 })
  } else {
    m.intermission = 180
    m.score += 250
    world.player.health = Math.min(100, world.player.health + 20)
    supply(world, 1)
    notify(world, 'WAVE CLEARED - SUPPLIES RECEIVED', 180)
    ctx.play('score', { volume: 0.4 })
  }
}

export function updatePickups(world: FPS, ctx: Context): void {
  const p = world.player
  for (const pickup of world.pickups) {
    if (!pickup.visible) {
      pickup.timer--
      if (pickup.timer <= 0) {
        pickup.visible = true
        pickup.timer = 0
      }
      continue
    }
    pickup.yaw = wrap(pickup.yaw + ctx.dt * 1.8)
    if (distance(p, pickup) > 1.05 || Math.abs(p.y - 0.9) > 1.5) continue
    if (pickup.kind === 'health') {
      if (p.health >= 100) continue
      p.health = Math.min(100, p.health + 35)
      notify(world, '+35 HEALTH', 80)
    } else {
      const needed = WEAPON_IDS.some((id) => ammo(world, id).reserve < WEAPONS[id].maxReserve)
      if (!needed) continue
      supply(world, 1.5)
      notify(world, '+ AMMO', 80)
    }
    pickup.visible = false
    pickup.timer = 900
    ctx.play('coin', { volume: 0.35 })
  }
}
