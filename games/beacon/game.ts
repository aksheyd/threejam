// Beacon: a first-person 3D arena game with mouse-look controls, rigid body physics, ray picking, and animated GLB drones.
// Click to lock pointer (or move mouse), WASD to move, Space to jump, Mouse or F to fire at drones, and crates knock over.
import { defineGame, forward, group, oneOf, type Context, type Entities, type World } from 'threejam'

const ARENA = 14
const WALL_H = 3.2
const EYE_H = 0.55
const DRONE_COUNT = 6
const WHITE = '#f4f6fb'
const DARK = '#111827'

const DRONES = [
  { x: 0, y: 1.5, z: -5.5 },
  { x: -4.2, y: 1.7, z: -3.8 },
  { x: 4.2, y: 1.6, z: -3.5 },
  { x: -3.5, y: 2.1, z: 1.5 },
  { x: 3.8, y: 1.9, z: 2.2 },
  { x: 0, y: 2.2, z: -1.0 },
]

const entities = {
  camera: { lens: 'perspective' as const, fov: 1.05, x: 0, y: 1.45, z: 4.5 },
  sun: { light: 'sun' as const, yaw: -0.5, pitch: -0.95, color: '#fff1d0', power: 0.9, range: 14 },
  sky: { light: 'ambient' as const, color: '#bcd7ff', power: 0.48 },
  beacon_light: { light: 'point' as const, x: 0, y: 3.2, z: -5.5, color: '#ff9a5a', power: 1.2, range: 9 },

  floor: {
    x: 0,
    y: -0.25,
    z: 0,
    w: ARENA,
    h: 0.5,
    d: ARENA,
    shape: 'box' as const,
    color: '#2c3547',
    roughness: 0.85,
    rigidbody: 'static' as const,
    collider: 'box' as const,
    friction: 0.9,
  },
  walls: group(4, (i) => {
    const half = ARENA / 2
    const alongX = i < 2
    return {
      x: alongX ? 0 : i === 2 ? -half : half,
      y: WALL_H / 2,
      z: alongX ? (i === 0 ? -half : half) : 0,
      w: alongX ? ARENA + 0.6 : 0.6,
      h: WALL_H,
      d: alongX ? 0.6 : ARENA + 0.6,
      shape: 'box' as const,
      color: '#3b4861',
      roughness: 0.8,
      rigidbody: 'static' as const,
      collider: 'box' as const,
    }
  }),
  pillars: group(4, (i) => ({
    x: (i % 2 === 0 ? -1 : 1) * 2.8,
    y: 1.4,
    z: (i < 2 ? -1 : 1) * 2.8,
    w: 0.7,
    h: 2.8,
    d: 0.7,
    shape: 'cylinder' as const,
    color: '#4f607d',
    roughness: 0.6,
    rigidbody: 'static' as const,
    collider: 'cylinder' as const,
  })),
  crates: group(6, (i) => ({
    x: ((i % 3) - 1) * 0.9,
    y: 0.35 + Math.floor(i / 3) * 0.72,
    z: -1.8,
    w: 0.65,
    h: 0.65,
    d: 0.65,
    shape: 'box' as const,
    color: i % 2 === 0 ? '#c88b4a' : '#a97239',
    roughness: 0.75,
    rigidbody: 'dynamic' as const,
    collider: 'box' as const,
    mass: 1.2,
    friction: 0.5,
    bounce: 0.2,
  })),
  drones: group(DRONE_COUNT, (i) => ({
    model: 'drone.glb',
    animation: 'hover',
    x: DRONES[i].x,
    y: DRONES[i].y,
    z: DRONES[i].z,
    home_x: DRONES[i].x,
    home_y: DRONES[i].y,
    home_z: DRONES[i].z,
    rigidbody: 'kinematic' as const,
    collider: 'sphere' as const,
    colliderSize: { x: 0.7, y: 0.7, z: 0.7 },
    trigger: true,
  })),
  player: {
    x: 0,
    y: 0.9,
    z: 4.5,
    rigidbody: 'dynamic' as const,
    collider: 'capsule' as const,
    colliderSize: { x: 0.56, y: 1.6, z: 0.56 },
    mass: 2,
    friction: 0.1,
    bounce: 0,
    lockRotation: true,
    speed: 4.4,
    jump: 4.8,
    sensitivity: 1.6,
  },
  // Crosshair and HUD
  crosshair_h: { x: 0, y: 0, w: 0.08, h: 0.015, color: WHITE, hud: true },
  crosshair_v: { x: 0, y: 0, w: 0.015, h: 0.08, color: WHITE, hud: true },
  score: { x: -1.9, y: 1.35, text: 'DRONES 0/6', align: 'left' as const, color: WHITE, hud: true },
  shots_hud: { x: 1.9, y: 1.35, text: 'SHOTS 0', align: 'right' as const, color: WHITE, hud: true },
  panel: { y: -1.04, w: 3.1, h: 0.68, color: DARK, opacity: 0.82, hud: true },
  message: { y: -0.92, text: 'BEACON', size: 0.28, color: WHITE, hud: true },
  prompt: { y: -1.2, text: 'MOVE MOUSE TO LOOK - F OR CLICK TO FIRE - SPACE TO START', size: 0.085, color: WHITE, hud: true },
  game: { state: oneOf(['ready', 'play', 'won']), destroyed: 0, shots: 0, ticks: 0, lastHit: '' },
} satisfies Entities

type Beacon = World<typeof entities>

function show(world: Beacon, title: string, subtitle: string): void {
  world.message.text = title
  world.prompt.text = subtitle
  world.panel.visible = true
  world.message.visible = true
  world.prompt.visible = true
}

function resetArena(world: Beacon): void {
  const { player, crates, drones, game } = world
  game.state = 'play'
  game.destroyed = 0
  game.shots = 0
  game.ticks = 0
  game.lastHit = ''
  player.x = 0
  player.y = 0.9
  player.z = 4.5
  player.vx = 0
  player.vy = 0
  player.vz = 0
  player.yaw = 0
  player.pitch = 0
  for (const [i, c] of crates.entries()) {
    c.x = ((i % 3) - 1) * 0.9
    c.y = 0.35 + Math.floor(i / 3) * 0.72
    c.z = -1.8
    c.vx = 0
    c.vy = 0
    c.vz = 0
    c.yaw = 0
    c.pitch = 0
    c.angle = 0
    c.vYaw = 0
    c.vPitch = 0
    c.vAngle = 0
  }
  for (const d of drones) {
    d.visible = true
    d.x = d.home_x
    d.y = d.home_y
    d.z = d.home_z
  }
  world.panel.visible = false
  world.message.visible = false
  world.prompt.visible = false
}

function syncCamera({ camera, player }: Beacon): void {
  camera.x = player.x
  camera.y = player.y + EYE_H
  camera.z = player.z
  camera.yaw = player.yaw
  camera.pitch = player.pitch
}

function play(world: Beacon, ctx: Context): void {
  const { player, drones, game } = world
  game.ticks += 1

  // First-person mouse-look from deterministic pointerDelta.
  const { x: lookDx, y: lookDy } = ctx.input.pointerDelta
  player.yaw -= lookDx * player.sensitivity
  player.pitch = Math.max(-1.35, Math.min(1.35, player.pitch + lookDy * player.sensitivity))

  // Camera-relative WASD movement.
  let moveX = Number(ctx.input.held('D')) - Number(ctx.input.held('A'))
  let moveZ = Number(ctx.input.held('S')) - Number(ctx.input.held('W'))
  const len = Math.sqrt(moveX * moveX + moveZ * moveZ)
  if (len > 0) {
    moveX /= len
    moveZ /= len
  }
  const sinY = Math.sin(player.yaw)
  const cosY = Math.cos(player.yaw)
  player.vx = (moveX * cosY + moveZ * sinY) * player.speed
  player.vz = (-moveX * sinY + moveZ * cosY) * player.speed

  if (player.grounded && ctx.input.pressed('Space')) {
    player.vy = player.jump
    ctx.play('jump')
  }

  syncCamera(world)

  // Patrol drones gently around their home positions.
  for (const [i, d] of drones.entries()) {
    if (!d.visible) continue
    d.x = d.home_x + Math.sin(ctx.tick * 0.025 + i * 1.3) * 0.9
    d.y = d.home_y + Math.sin(ctx.tick * 0.04 + i) * 0.2
  }

  // Fire raycast from screen center via ctx.pick!
  if (ctx.input.pressed('Mouse') || ctx.input.pressed('F')) {
    game.shots += 1
    ctx.play('shoot', { volume: 0.5, pitch: 1.15 })
    const hit = ctx.pick({ x: 0, y: 0 }, { includeTriggers: true, ignore: player, maxDistance: 30 })
    if (hit !== null) {
      game.lastHit = hit.entity
      const dm = /^drones\[(\d+)\]$/.exec(hit.entity)
      if (dm) {
        const drone = drones[Number(dm[1])]
        if (drone && drone.visible) {
          drone.visible = false
          game.destroyed += 1
          ctx.print(`drone ${game.destroyed}`)
          ctx.play('explode', { at: hit.point, range: 25 })
          if (game.destroyed >= drones.length) {
            game.state = 'won'
            player.vx = 0
            player.vz = 0
            ctx.print(`cleared in ${game.ticks} ticks`)
            ctx.play('score')
            show(world, 'ARENA CLEARED', `${game.shots} SHOTS IN ${(game.ticks / 60).toFixed(1)} S - SPACE TO PLAY AGAIN`)
          }
        }
      } else if (hit.entity.startsWith('crates[')) {
        const dir = forward(world.camera)
        ctx.applyImpulse(hit.entity, { x: dir.x * 6, y: Math.max(1.5, dir.y * 6), z: dir.z * 6 })
        ctx.play('hit', { volume: 0.5, at: hit.point, range: 20 })
      }
    }
  }
}

export default defineGame({
  title: 'Beacon',
  background: '#1a2436',
  fog: { near: 8, far: 24, color: '#1a2436' },
  gravity: -11,
  pointerLock: true,
  entities,
  start(world) {
    syncCamera(world)
  },
  update(world, ctx) {
    const { game, player } = world
    const startPressed = ctx.input.pressed('Space') || ctx.input.pressed('Mouse')
    if (game.state === 'play') {
      play(world, ctx)
    } else {
      player.vx = 0
      player.vz = 0
      if (startPressed) resetArena(world)
    }
    syncCamera(world)
    world.score.text = `DRONES ${game.destroyed}/${DRONE_COUNT}`
    world.shots_hud.text = `SHOTS ${game.shots}`
  },
})
