import { look, spawn, type Context, type Entity, type Point3 } from 'threejam'
import { CONNECTIONS, LIMBS, RAGDOLLS, jointName } from './ragdoll.ts'
import { GRAVITY, type FPS, type WeaponId } from './scene.ts'

// The browser stores -0 as 0, so the game stores every zero as 0 to keep both states identical.
export const normalizeZero = (n: number): number => n + 0

export function local(origin: Point3 & { yaw: number; pitch: number }, p: Point3): Point3 {
  const cy = Math.cos(origin.yaw), sy = Math.sin(origin.yaw)
  const cp = Math.cos(origin.pitch), sp = Math.sin(origin.pitch)
  const y = p.y * cp - p.z * sp
  const z = p.y * sp + p.z * cp
  return { x: normalizeZero(origin.x + cy * p.x + sy * z), y: normalizeZero(origin.y + y), z: normalizeZero(origin.z - sy * p.x + cy * z) }
}

export function ammo(world: FPS, id: WeaponId = world.arsenal.current): { loaded: number; reserve: number } {
  const a = world.arsenal
  return { loaded: a[`${id}Ammo`], reserve: a[`${id}Reserve`] }
}

export function setAmmo(world: FPS, id: WeaponId, loaded: number, reserve: number): void {
  const a = world.arsenal
  a[`${id}Ammo`] = loaded
  a[`${id}Reserve`] = reserve
}

export function notify(world: FPS, text: string, ticks = 120): void {
  world.match.notice = text
  world.match.noticeTimer = ticks
}

export function clearCorpse(world: FPS, ctx: Context, slot: number): void {
  for (let i = 0; i < CONNECTIONS.length; i++) ctx.joints[jointName(slot, i)].enabled = false
  for (let i = 0; i < LIMBS.length; i++) {
    const b = world.corpses[slot * LIMBS.length + i]
    b.visible = false
    b.vx = 0; b.vy = 0; b.vz = 0
    b.vYaw = 0; b.vPitch = 0; b.vAngle = 0
  }
  world.graves[slot].active = false
  world.graves[slot].age = 0
}

// Uses a hidden member, or reuses the first one when every member is visible.
function recycle<T extends Entity>(pool: readonly T[]): T | undefined {
  const free = spawn(pool)
  if (free !== undefined) return free
  if (pool.length === 0) return undefined
  pool[0].visible = false
  return spawn(pool)
}

export function effect(world: FPS, point: Point3, color: string, count: number, ctx: Context): void {
  for (let i = 0; i < count; i++) {
    const s = recycle(world.sparks)
    if (s === undefined) return
    s.x = normalizeZero(point.x); s.y = normalizeZero(point.y); s.z = normalizeZero(point.z)
    s.color = color; s.emissive = color
    s.vx = normalizeZero((ctx.random() - 0.5) * 4)
    s.vy = 1 + ctx.random() * 3
    s.vz = normalizeZero((ctx.random() - 0.5) * 4)
    s.life = 16 + Math.floor(ctx.random() * 12)
  }
}

export function tracer(world: FPS, from: Point3, to: Point3, color: string): void {
  const t = recycle(world.tracers)
  if (t === undefined) return
  const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z
  const len = Math.sqrt(dx * dx + dy * dy + dz * dz)
  if (len < 0.05) {
    t.visible = false
    return
  }
  const begin = Math.max(0.15, 1 - 8 / len)
  const start = {
    x: from.x + dx * begin,
    y: from.y + dy * begin,
    z: from.z + dz * begin,
  }
  t.x = normalizeZero((start.x + to.x) / 2)
  t.y = normalizeZero((start.y + to.y) / 2)
  t.z = normalizeZero((start.z + to.z) / 2)
  t.d = len * (1 - begin)
  t.color = color
  t.emissive = color
  look(t, to)
  t.yaw = normalizeZero(t.yaw); t.pitch = normalizeZero(t.pitch)
  t.life = 4
}

export function updateEffects(world: FPS, ctx: Context): void {
  for (const t of world.tracers) {
    if (t.visible && --t.life <= 0) t.visible = false
  }
  for (const s of world.sparks) {
    if (!s.visible) continue
    s.life--
    if (s.life <= 0) {
      s.visible = false
      continue
    }
    s.vy = normalizeZero(s.vy - GRAVITY * ctx.dt)
    s.x = normalizeZero(s.x + s.vx * ctx.dt)
    s.y = normalizeZero(s.y + s.vy * ctx.dt)
    s.z = normalizeZero(s.z + s.vz * ctx.dt)
    if (s.y < 0.04) {
      s.y = 0.04
      s.vy = 0
    }
  }
  for (let i = 0; i < RAGDOLLS; i++) {
    const g = world.graves[i]
    if (!g.active) continue
    g.age++
    if (g.age > 900) clearCorpse(world, ctx, i)
  }
}
