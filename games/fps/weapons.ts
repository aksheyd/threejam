import { forward, type Context } from 'threejam'
import { clamp, distance } from './level.ts'
import { CORPSE, ENEMY, LEVEL } from './ragdoll.ts'
import { WEAPONS, WHITE, type FPS, type WeaponId } from './scene.ts'
import { normalizeZero, local, ammo, setAmmo, notify, effect, tracer } from './shared.ts'
import { alert, damageEnemy } from './enemies.ts'

function weaponModel(world: FPS) {
  switch (world.arsenal.current) {
    case 'pistol': return world.pistol
    case 'rifle': return world.rifle
    case 'shotgun': return world.shotgun
    default: {
      const never: never = world.arsenal.current
      return never
    }
  }
}

export function syncWeapons(world: FPS): void {
  const a = world.arsenal
  const p = world.player
  const playing = world.match.state === 'play' || world.match.state === 'paused'
  world.pistol.visible = playing && a.current === 'pistol'
  world.rifle.visible = playing && a.current === 'rifle'
  world.shotgun.visible = playing && a.current === 'shotgun'
  const w = weaponModel(world)
  const moving = Math.sqrt(p.vx * p.vx + p.vz * p.vz) > 0.1 && p.onGround
  const bob = moving ? 1 - a.aim * 0.8 : 0
  const reloading = a.reload > 0 ? Math.sin(Math.PI * (1 - a.reload / WEAPONS[a.current].reload)) : 0
  const lowering = a.switching / 12
  const offset = {
    x: 0.19 * (1 - a.aim) + Math.sin(p.bob) * 0.008 * bob,
    y: -0.155 + a.aim * 0.085 + Math.abs(Math.cos(p.bob)) * 0.008 * bob - reloading * 0.13 - lowering * 0.2,
    z: -0.62 + a.recoil * 0.04,
  }
  const pos = local(world.camera, offset)
  w.x = pos.x; w.y = pos.y; w.z = pos.z
  w.yaw = normalizeZero(p.yaw + 0.10 * (1 - a.aim))
  w.pitch = normalizeZero(p.pitch + a.recoil * 0.12 - reloading * 0.45)
  w.angle = normalizeZero(reloading * 0.4)
  world.pistol.parts.flash.visible = a.flash > 0
  world.rifle.parts.flash.visible = a.flash > 0
  world.shotgun.parts.flash.visible = a.flash > 0
}

export function reload(world: FPS, ctx: Context): void {
  const a = world.arsenal
  const current = ammo(world)
  if (a.reload > 0 || current.loaded >= WEAPONS[a.current].magazine || current.reserve <= 0) return
  a.reload = WEAPONS[a.current].reload
  ctx.play('blip', { volume: 0.22, pitch: 0.65 })
}

function select(world: FPS, ctx: Context, id: WeaponId): void {
  const a = world.arsenal
  if (a.current === id) return
  a.current = id
  a.reload = 0
  a.switching = 12
  a.cooldown = Math.max(a.cooldown, 12)
  a.recoil = 0
  a.flash = 0
  a.aim = 0
  ctx.play('blip', { volume: 0.2, pitch: 1.2 })
}

function fire(world: FPS, ctx: Context): void {
  const a = world.arsenal
  const m = world.match
  const id = a.current
  const spec = WEAPONS[id]
  const current = ammo(world)
  setAmmo(world, id, current.loaded - 1, current.reserve)
  a.cooldown = spec.delay
  a.recoil = id === 'shotgun' ? 1 : id === 'pistol' ? 0.65 : 0.45
  a.flash = 4
  m.shots++
  ctx.play('shoot', { volume: id === 'shotgun' ? 0.65 : 0.42, pitch: id === 'pistol' ? 1.15 : id === 'rifle' ? 0.8 : 0.45 })
  if (id === 'shotgun') ctx.play('explode', { volume: 0.22, pitch: 1.8 })
  syncWeapons(world)
  const w = weaponModel(world)
  const flash = w.parts.flash
  const muzzle = local(w, flash)
  const origin = { x: world.camera.x, y: world.camera.y, z: world.camera.z }
  let hitAny = false
  let killed = false
  let headshot = false

  for (const e of world.enemies) {
    if (e.visible && distance(e, world.player) < 22) alert(e, world.player)
  }

  for (let i = 0; i < spec.pellets; i++) {
    const spread = spec.spread * (1 - a.aim * 0.55)
    const yaw = world.camera.yaw + (ctx.random() * 2 - 1) * spread
    const pitch = world.camera.pitch + (ctx.random() * 2 - 1) * spread
    const direction = forward({ yaw, pitch })
    const hit = ctx.raycast(origin, direction, { maxDistance: spec.range, mask: LEVEL | ENEMY | CORPSE })
    const reach = hit === null ? spec.range : hit.distance
    const end = hit === null
      ? { x: origin.x + direction.x * reach, y: origin.y + direction.y * reach, z: origin.z + direction.z * reach }
      : hit.point
    tracer(world, muzzle, end, id === 'shotgun' ? '#ffc36b' : '#ffe9ad')
    if (hit === null) continue
    const enemyMatch = /^enemies\[(\d+)\]$/.exec(hit.entity)
    if (enemyMatch) {
      const e = world.enemies[Number(enemyMatch[1])]
      const head = hit.point.y - e.y > 1.6
      const falloff = id === 'shotgun' ? clamp(1.15 - reach / 25, 0.35, 1) : 1
      damageEnemy(world, ctx, e, spec.damage * falloff * (head ? 2 : 1), direction, spec.impulse, head)
      headshot ||= head
      hitAny = true
      killed ||= !e.visible
      effect(world, hit.point, '#ff9b54', id === 'shotgun' ? 1 : 4, ctx)
    } else {
      const corpseMatch = /^corpses\[(\d+)\]$/.exec(hit.entity)
      if (corpseMatch) {
        const b = world.corpses[Number(corpseMatch[1])]
        ctx.applyImpulse(b, { x: direction.x * 2, y: direction.y * 2 + 0.3, z: direction.z * 2 }, hit.point)
      }
      effect(world, { x: hit.point.x + hit.normal.x * 0.03, y: hit.point.y + hit.normal.y * 0.03, z: hit.point.z + hit.normal.z * 0.03 }, '#d8e2ed', id === 'shotgun' ? 1 : 3, ctx)
    }
  }
  if (headshot) m.headshots++
  if (hitAny) {
    m.hits++
    m.hitMarker = 8
    for (const part of Object.values(world.hitMarker.parts)) part.color = killed ? '#ff5b55' : WHITE
    ctx.play('hit', { volume: 0.25, pitch: killed ? 0.8 : 1.3 })
  }
}

export function updateWeapons(world: FPS, ctx: Context): void {
  const a = world.arsenal
  const m = world.match
  const input = ctx.input
  a.cooldown = Math.max(0, a.cooldown - 1)
  a.switching = Math.max(0, a.switching - 1)
  a.flash = Math.max(0, a.flash - 1)
  a.recoil = Math.max(0, a.recoil - 0.12)

  if (input.pressed('1')) select(world, ctx, 'pistol')
  else if (input.pressed('2')) select(world, ctx, 'rifle')
  else if (input.pressed('3')) select(world, ctx, 'shotgun')

  if (a.reload > 0) {
    a.reload--
    if (a.reload === 0) {
      const current = ammo(world)
      const take = Math.min(WEAPONS[a.current].magazine - current.loaded, current.reserve)
      setAmmo(world, a.current, current.loaded + take, current.reserve - take)
      ctx.play('blip', { volume: 0.25, pitch: 1.5 })
    }
  }
  if (input.pressed('R')) reload(world, ctx)

  const aiming = input.held('MouseRight') && a.reload === 0
  a.aim = clamp(a.aim + (aiming ? 0.2 : -0.2), 0, 1)
  world.camera.fov = 1.12 - a.aim * 0.28

  const mouse = input.held('Mouse')
  if (m.triggerLock && !mouse) m.triggerLock = false
  const spec = WEAPONS[a.current]
  const trigger = !m.triggerLock && (spec.auto ? mouse : input.pressed('Mouse'))
  if (trigger && a.cooldown === 0 && a.reload === 0 && a.switching === 0) {
    const current = ammo(world)
    if (current.loaded > 0) fire(world, ctx)
    else if (current.reserve > 0) reload(world, ctx)
    else {
      a.cooldown = 20
      ctx.play('blip', { volume: 0.2, pitch: 0.4 })
      notify(world, 'OUT OF AMMO - SWITCH WEAPON', 70)
    }
  }
  if (ammo(world).loaded === 0 && a.reload === 0 && a.switching === 0 && ammo(world).reserve > 0) reload(world, ctx)
}
