import type { Context } from 'threejam'
import { clamp, distance, wrap } from './level.ts'
import { LEVEL } from './ragdoll.ts'
import { GRAVITY, BODY_DISTANCE, type FPS, type Enemy } from './scene.ts'
import { normalizeZero } from './shared.ts'

export function syncCamera(world: FPS): void {
  const { camera: c, player: p } = world
  c.x = p.x
  c.y = p.y + 0.72
  c.z = p.z
  c.yaw = p.yaw
  c.pitch = p.pitch
}

export function movePlayer(world: FPS, ctx: Context): void {
  const p = world.player
  const input = ctx.input
  const sensitivity = p.sensitivity * (1 - world.arsenal.aim * 0.35)
  p.yaw = wrap(p.yaw - input.pointerDelta.x * sensitivity)
  p.pitch = normalizeZero(clamp(p.pitch + input.pointerDelta.y * sensitivity, -1.4, 1.4))

  let x = Number(input.held('D')) - Number(input.held('A'))
  let z = Number(input.held('S')) - Number(input.held('W'))
  const len = Math.sqrt(x * x + z * z)
  if (len > 0) {
    x /= len
    z /= len
  }
  const speed = input.held('MouseRight') ? 3.2 : 5
  const s = Math.sin(p.yaw), c = Math.cos(p.yaw)
  p.vx = normalizeZero((x * c + z * s) * speed)
  p.vz = normalizeZero((-x * s + z * c) * speed)

  if (p.onGround && input.pressed('Space')) {
    p.vy = 6.3
    p.onGround = false
    ctx.play('jump', { volume: 0.25 })
  }
  p.vy = normalizeZero(p.vy - GRAVITY * ctx.dt)
  let dx = p.vx * ctx.dt
  let dz = p.vz * ctx.dt
  for (const e of world.enemies) {
    if (!e.visible || p.y - 0.88 >= e.y + 1.92 || p.y + 0.88 <= e.y) continue
    const rx = p.x - e.x
    const rz = p.z - e.z
    const inward = rx * dx + rz * dz
    if (inward >= 0) continue
    const a = dx * dx + dz * dz
    const c = rx * rx + rz * rz - BODY_DISTANCE * BODY_DISTANCE
    let t = 0
    if (c > 0) {
      const discriminant = inward * inward - a * c
      if (discriminant < 0) continue
      t = (-inward - Math.sqrt(discriminant)) / a
      if (t >= 1) continue
      t = Math.max(0, t)
    }
    const nx = rx + dx * t
    const nz = rz + dz * t
    const n = Math.sqrt(nx * nx + nz * nz)
    if (n < 1e-9) {
      dx = 0
      dz = 0
      continue
    }
    const ux = nx / n
    const uz = nz / n
    const restX = dx * (1 - t)
    const restZ = dz * (1 - t)
    const into = Math.min(0, restX * ux + restZ * uz)
    dx = dx * t + restX - into * ux
    dz = dz * t + restZ - into * uz
  }
  const startX = p.x
  const startZ = p.z
  ctx.moveAndSlide(p, { x: dx, y: 0, z: dz }, { mask: LEVEL })

  const enemies = world.enemies.filter((e) => e.visible && p.y - 0.88 < e.y + 1.92 && p.y + 0.88 > e.y)
  const minimum = (e: Enemy): number => Math.min(BODY_DISTANCE, distance({ x: startX, z: startZ }, e))
  for (let iteration = 0; iteration < 4; iteration++) {
    let corrected = false
    for (const e of enemies) {
      const d = distance(p, e)
      const limit = minimum(e)
      if (d >= limit - 1e-9) continue
      let ux = d > 1e-9 ? (p.x - e.x) / d : 0
      let uz = d > 1e-9 ? (p.z - e.z) / d : 0
      if (d <= 1e-9) {
        const sd = distance({ x: startX, z: startZ }, e)
        ux = sd > 1e-9 ? (startX - e.x) / sd : 0
        uz = sd > 1e-9 ? (startZ - e.z) / sd : 1
      }
      ctx.moveAndSlide(p, { x: ux * (limit - d), y: 0, z: uz * (limit - d) }, { mask: LEVEL })
      corrected = true
    }
    if (!corrected) break
  }
  if (enemies.some((e) => distance(p, e) < minimum(e) - 1e-6)) {
    p.x = startX
    p.z = startZ
  }
  const vertical = ctx.moveAndSlide(p, { x: 0, y: p.vy * ctx.dt, z: 0 }, { mask: LEVEL })
  p.onGround = false
  for (const hit of vertical.hits) {
    if (hit.normal.y > 0.5 && p.vy <= 0) {
      p.onGround = true
      p.vy = 0
    } else if (hit.normal.y < -0.5 && p.vy > 0) {
      p.vy = 0
    }
  }
  if (p.y < 0.88) {
    p.y = 0.88
    p.vy = 0
    p.onGround = true
  }
  if (len > 0 && p.onGround) p.bob += ctx.dt * 10
  p.x = normalizeZero(p.x); p.y = normalizeZero(p.y); p.z = normalizeZero(p.z)
  syncCamera(world)
}
