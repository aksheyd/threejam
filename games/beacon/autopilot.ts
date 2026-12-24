// First-person autopilot for Beacon: aims with pointerDelta at each visible drone and fires F to clear the arena.
import { worldToScreen, type Driver, type EntitiesOf, type Key } from 'threejam'
import type beacon from './game.ts'

const autopilot: Driver<EntitiesOf<typeof beacon>> = ({ world, keys, tick }) => {
  const { camera, drones, game } = world
  const tap = (key: Key): Key[] => (keys.includes(key) ? [] : [key])
  if (game.state === 'ready') return tap('Space')
  if (game.state !== 'play') return []
  const target = drones.find((d) => d.visible)
  if (target === undefined) return []

  // Compute yaw/pitch error to target and turn via pointerDelta.
  const dx = target.x - camera.x
  const dy = target.y - camera.y
  const dz = target.z - camera.z
  const level = Math.sqrt(dx * dx + dz * dz)
  const wantYaw = Math.atan2(-dx, -dz)
  const wantPitch = Math.atan2(dy, level)
  let dYaw = wantYaw - camera.yaw
  while (dYaw > Math.PI) dYaw -= 2 * Math.PI
  while (dYaw < -Math.PI) dYaw += 2 * Math.PI
  const dPitch = wantPitch - camera.pitch

  const stepYaw = Math.max(-0.18, Math.min(0.18, dYaw))
  const stepPitch = Math.max(-0.12, Math.min(0.12, dPitch))
  const pointerDelta = { x: -stepYaw / world.player.sensitivity, y: stepPitch / world.player.sensitivity }

  const proj = worldToScreen(camera, target)
  const aligned = proj !== null && Math.abs(proj.x) < 0.05 && Math.abs(proj.y) < 0.05
  const fire = aligned && tick % 8 === 0 ? tap('F') : []
  return { keys: fire, pointerDelta }
}

export default autopilot
