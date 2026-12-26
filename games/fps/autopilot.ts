import type { Driver, EntitiesOf, Key } from 'threejam'
import type game from './game.ts'
import { BLOCKS, clamp, clearPath, distance, waypoint, wrap } from './level.ts'

function visible(a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): boolean {
  const steps = Math.ceil(distance(a, b) / 0.25)
  for (let i = 1; i < steps; i++) {
    const t = i / steps
    const x = a.x + (b.x - a.x) * t
    const y = a.y + (b.y - a.y) * t
    const z = a.z + (b.z - a.z) * t
    for (const block of BLOCKS) {
      if (y < block.h && Math.abs(x - block.x) < block.w / 2 && Math.abs(z - block.z) < block.d / 2) return false
    }
  }
  return true
}

const autopilot: Driver<EntitiesOf<typeof game>> = ({ world, keys, tick }) => {
  const { player: p, match: m, arsenal: a, camera: c } = world
  const tap = (key: Key): Key[] => keys.includes(key) ? [] : [key]
  if (m.state === 'ready') return tap('Space')
  if (m.state !== 'play') return []

  const enemies = world.enemies.filter((e) => e.visible)
  let target = enemies[0]
  let best = Infinity
  let targetVisible = false
  for (const e of enemies) {
    const seen = visible(c, { x: e.x, y: e.y + 1.3, z: e.z })
    const score = distance(p, e) + (seen ? 0 : 30) - (e.kind === 'rusher' ? 3 : 0)
    if (score < best) {
      best = score
      target = e
      targetVisible = seen
    }
  }

  let destination: { x: number; z: number } | undefined
  let seeking = false
  if (p.health < 60) {
    let nearest = 14
    for (const pickup of world.pickups) {
      if (!pickup.visible || pickup.kind !== 'health') continue
      const d = distance(p, pickup)
      if (d < nearest) {
        nearest = d
        destination = pickup
        seeking = true
      }
    }
  }
  const total = a.pistolAmmo + a.pistolReserve + a.rifleAmmo + a.rifleReserve + a.shotgunAmmo + a.shotgunReserve
  if (!seeking && total < 15) {
    let nearest = Infinity
    for (const pickup of world.pickups) {
      if (!pickup.visible || pickup.kind !== 'ammo') continue
      const d = distance(p, pickup)
      if (d < nearest) {
        nearest = d
        destination = pickup
        seeking = true
      }
    }
  }

  const out: Key[] = []
  let yaw = p.yaw
  let pitch = 0
  if (target !== undefined) {
    const d = distance(p, target)
    let weapon: 1 | 2 | 3 = 1
    if (d < 5 && a.shotgunAmmo + a.shotgunReserve > 0) weapon = 3
    else if (a.rifleAmmo + a.rifleReserve > 0) weapon = 2
    else if (a.shotgunAmmo + a.shotgunReserve > 0) weapon = 3
    const wanted = weapon === 1 ? 'pistol' : weapon === 2 ? 'rifle' : 'shotgun'
    if (a.current !== wanted) out.push(...tap(weapon === 1 ? '1' : weapon === 2 ? '2' : '3'))

    const aimY = target.y + 1.3
    const wantYaw = Math.atan2(-(target.x - c.x), -(target.z - c.z))
    const wantPitch = Math.atan2(aimY - c.y, Math.max(0.01, distance(target, c)))
    yaw = p.yaw + clamp(wrap(wantYaw - p.yaw), -0.22, 0.22)
    pitch = p.pitch + clamp(wantPitch - p.pitch, -0.15, 0.15)

    const aligned = Math.abs(wrap(wantYaw - yaw)) < 0.045 && Math.abs(wantPitch - pitch) < 0.055
    if (targetVisible && aligned && a.current === wanted && a.reload === 0) {
      if (a.current === 'rifle') out.push('Mouse')
      else out.push(...tap('Mouse'))
    }
    if (!seeking) {
      if (!targetVisible || d > 9) destination = target
      else if (d < 3) {
        const away = { x: p.x + (p.x - target.x) / Math.max(d, 0.01) * 2, z: p.z + (p.z - target.z) / Math.max(d, 0.01) * 2 }
        if (clearPath(p, away)) destination = away
      }
    }
  }

  let moveX = 0
  let moveZ = 0
  if (destination !== undefined) {
    const next = waypoint(p, destination)
    const d = distance(p, next)
    if (d > 0.05) {
      moveX = (next.x - p.x) / d
      moveZ = (next.z - p.z) / d
    }
    if (target === undefined) yaw = Math.atan2(-moveX, -moveZ)
  } else if (target !== undefined && targetVisible) {
    const side = Math.floor(tick / 45) % 2 === 0 ? 1 : -1
    const rx = Math.cos(yaw) * side
    const rz = -Math.sin(yaw) * side
    if (clearPath(p, { x: p.x + rx, z: p.z + rz })) {
      moveX = rx
      moveZ = rz
    }
  }

  const s = Math.sin(yaw), co = Math.cos(yaw)
  const right = moveX * co - moveZ * s
  const back = moveX * s + moveZ * co
  if (right > 0.35) out.push('D')
  else if (right < -0.35) out.push('A')
  if (back > 0.35) out.push('S')
  else if (back < -0.35) out.push('W')

  return { keys: out, pointerDelta: { x: -wrap(yaw - p.yaw) / p.sensitivity, y: (pitch - p.pitch) / p.sensitivity } }
}

export default autopilot
