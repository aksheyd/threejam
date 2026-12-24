// Skyhop, in 3D using ThreeJam's rigid body physics, triggers, and an animated GLB character.
// W, A, S, and D run, and Space jumps, from island to island to the flag. Gems on the way score, and three falls end the game.
import { defineGame, group, look, oneOf, type Context, type Entities, type World } from 'threejam'

const ISLANDS = [
  { x: 0, top: 0, z: 0, w: 2, d: 2, sway: 0 },
  { x: 0, top: 0, z: -2.6, w: 1.4, d: 1.4, sway: 0 },
  { x: 1.2, top: 0.3, z: -4.7, w: 1.2, d: 1.2, sway: 0 },
  { x: 0, top: 0.5, z: -6.8, w: 1.3, d: 1.2, sway: 0.8 },
  { x: -1.2, top: 0.8, z: -8.9, w: 1.2, d: 1.2, sway: 0 },
  { x: 0, top: 1, z: -11, w: 1.3, d: 1.2, sway: 0.9 },
  { x: 0, top: 1.2, z: -13.4, w: 2.2, d: 2.2, sway: 0 },
]
const THICK = 0.3
const GEMS = ISLANDS.length - 2
const PLAYER_H = 0.5
const WHITE = '#ffffff'
const DARK = '#1b2440'

const entities = {
  camera: { lens: 'perspective', fov: 0.9, x: 0, y: 2.6, z: 4.6, follow: 0.1 },
  sun: { light: 'sun', yaw: -0.35, pitch: -1.25, color: '#fff3d6', power: 0.85 },
  sky: { light: 'ambient', color: '#cfe6ff', power: 0.5 },
  clouds: group(8, (i) => ({
    x: (i % 2 === 0 ? -1 : 1) * (5 + i % 3),
    y: (i * 3) % 5 - 3,
    z: 0 - 4 * i,
    parts: {
      left: { shape: 'sphere', x: -0.85, w: 1.4, h: 0.8, d: 1.2 },
      middle: { shape: 'sphere', y: 0.25, w: 1.6, h: 1.4, d: 1.5 },
      right: { shape: 'sphere', x: 0.85, w: 1.6, h: 1, d: 1.4 },
    },
  })),
  islands: group(ISLANDS.length, (i) => {
    const { x, top, z, w, d, sway } = ISLANDS[i]
    return {
      x,
      y: top - THICK / 2,
      z,
      w,
      h: THICK,
      d,
      shape: 'box' as const,
      color: i === ISLANDS.length - 1 ? '#f2c14e' : '#63b74a',
      rigidbody: sway === 0 ? ('static' as const) : ('kinematic' as const),
      collider: 'box' as const,
      friction: 0.8,
      bounce: 0,
      home_x: x,
      sway,
      parts: { rock: { y: -0.6, w: w * 0.96, h: 0.9, d: d * 0.96, shape: 'cone' as const, angle: Math.PI, color: '#8a6a4f' } },
    }
  }),
  gems: group(GEMS, (i) => ({
    x: ISLANDS[i + 1].x,
    y: ISLANDS[i + 1].top + 0.4,
    z: ISLANDS[i + 1].z,
    w: 0.2,
    h: 0.2,
    d: 0.2,
    shape: 'box' as const,
    angle: Math.PI / 4,
    color: '#ff4f8b',
    emissive: '#660022',
    collider: 'sphere' as const,
    colliderSize: { x: 0.45, y: 0.45, z: 0.45 },
    trigger: true,
  })),
  flag: {
    x: 0,
    y: 1.2,
    z: -14,
    parts: {
      pole: { y: 0.6, w: 0.06, h: 1.2, d: 0.06, shape: 'cylinder' as const, color: WHITE },
      cloth: { x: 0.27, y: 1, w: 0.5, h: 0.32, d: 0.03, shape: 'box' as const, color: '#e2453c' },
    },
  },
  player: {
    model: 'hero.glb',
    animation: 'idle',
    x: 0,
    y: 0,
    z: 0.4,
    rigidbody: 'dynamic' as const,
    collider: 'box' as const,
    colliderSize: { x: 0.24, y: PLAYER_H, z: 0.24 },
    colliderOffset: { x: 0, y: PLAYER_H / 2, z: 0 },
    mass: 1,
    friction: 0.2,
    bounce: 0,
    lockRotation: true,
    last: 0,
    speed: 2.2,
    jump: 3.8,
  },
  score: { x: -1.9, y: 1.36, text: 'GEMS 0', align: 'left' as const, color: DARK, hud: true },
  lives: { x: 1.9, y: 1.36, text: 'LIVES 3', align: 'right' as const, color: DARK, hud: true },
  panel: { y: -1.04, w: 3.2, h: 0.72, color: DARK, opacity: 0.85, hud: true },
  message: { y: -0.92, text: 'SKYHOP', size: 0.28, color: WHITE, hud: true },
  prompt: { y: -1.22, text: 'PRESS SPACE TO START', size: 0.1, color: WHITE, hud: true },
  game: { state: oneOf(['ready', 'play', 'won', 'over']), gems: 0, lives: 3, start_lives: 3, ticks: 0, fall_below: -3 },
} satisfies Entities

type Skyhop = World<typeof entities>

function islandIndexOf(name: string): number {
  const m = /^islands\[(\d+)\]$/.exec(name)
  return m ? Number(m[1]) : -1
}

function show(world: Skyhop, message: string, prompt: string): void {
  world.message.text = message
  world.prompt.text = prompt
  for (const shown of [world.panel, world.message, world.prompt]) shown.visible = true
}

function place({ player, islands }: Skyhop, on: number): void {
  const island = islands[on]
  player.x = island.x
  player.y = island.y + island.h / 2
  player.z = island.z
  player.vx = 0
  player.vy = 0
  player.vz = 0
  player.yaw = 0
  player.last = on
  player.animation = 'idle'
}

function begin(world: Skyhop): void {
  const { game, player } = world
  game.state = 'play'
  game.gems = 0
  game.lives = game.start_lives
  game.ticks = 0
  player.gravityScale = 1
  for (const gem of world.gems) gem.visible = true
  for (const shown of [world.panel, world.message, world.prompt]) shown.visible = false
  place(world, 0)
}

function play(world: Skyhop, ctx: Context): void {
  const { player, islands, gems, game } = world
  game.ticks += 1

  // Read landing & ground island from engine physics contacts.
  for (const c of ctx.contacts) {
    if (c.phase !== 'enter') continue
    const other = c.a === 'player' ? c.b : c.b === 'player' ? c.a : ''
    if (islandIndexOf(other) >= 0 && player.groundedOn === other) ctx.play('blip', { volume: 0.4, pitch: 0.6 })
  }
  const on = player.grounded ? islandIndexOf(player.groundedOn) : -1
  if (on >= 0) player.last = on

  const { held } = ctx.input
  let dx = Number(held('D')) - Number(held('A'))
  let dz = Number(held('S')) - Number(held('W'))
  if (dx !== 0 && dz !== 0) {
    dx *= Math.SQRT1_2
    dz *= Math.SQRT1_2
  }
  const running = dx !== 0 || dz !== 0
  player.vx = dx * player.speed
  player.vz = dz * player.speed
  if (running) player.yaw = Math.atan2(-dx, -dz)

  if (player.grounded && ctx.input.pressed('Space')) {
    player.vy = player.jump
    ctx.play('jump')
  }

  // Animate GLB character according to movement and grounded state.
  player.animation = !player.grounded ? 'jump' : running ? 'run' : 'idle'

  // Collect gems from engine trigger events.
  for (const ev of ctx.triggers) {
    if (ev.phase !== 'enter' || ev.other !== 'player') continue
    const gm = /^gems\[(\d+)\]$/.exec(ev.trigger)
    if (!gm) continue
    const gem = gems[Number(gm[1])]
    if (!gem || !gem.visible) continue
    gem.visible = false
    game.gems += 1
    ctx.print(`gem ${game.gems}`)
    ctx.play('coin')
  }

  if (player.y < game.fall_below) {
    game.lives -= 1
    ctx.print(`fell, ${game.lives} left`)
    if (game.lives > 0) {
      ctx.play('hit')
      place(world, player.last)
      return
    }
    game.state = 'over'
    player.vx = 0
    player.vy = 0
    player.vz = 0
    player.gravityScale = 0
    ctx.play('lose')
    show(world, 'GAME OVER', 'PRESS SPACE TO TRY AGAIN')
  } else if (on === islands.length - 1) {
    game.state = 'won'
    player.vx = 0
    player.vy = 0
    player.vz = 0
    player.animation = 'idle'
    ctx.print(`won with ${game.gems} gems at tick ${ctx.tick}`)
    ctx.play('score')
    show(world, 'YOU MADE IT', `${game.gems}/${gems.length} GEMS IN ${(game.ticks / 60).toFixed(1)} S - SPACE TO RETRY`)
  }
}

function follow({ camera, player }: Skyhop): void {
  camera.x += (player.x * 0.7 - camera.x) * camera.follow
  camera.y += (Math.max(player.y, -0.5) + 2.6 - camera.y) * camera.follow
  camera.z += (player.z + 4.2 - camera.z) * camera.follow
  look(camera, { x: player.x, y: camera.y - 2.2, z: player.z - 1 })
}

export default defineGame({
  title: 'Skyhop',
  background: '#86c5f0',
  gravity: -9.5,
  entities,
  start(world) {
    world.player.gravityScale = 0
    follow(world)
  },
  update(world, ctx) {
    const { islands, gems, player, game } = world
    for (const [i, island] of islands.entries()) {
      if (island.sway === 0) continue
      island.rigidbody = 'kinematic'
      const x = island.home_x + island.sway * Math.sin(ctx.tick * 0.025 + i)
      if (i > 0 && i <= gems.length) gems[i - 1].x = x
      island.x = x
    }
    for (const gem of gems) gem.yaw = ctx.tick * 0.05

    if (game.state === 'play') {
      play(world, ctx)
    } else {
      player.vx = 0
      player.vz = 0
      if (ctx.input.pressed('Space')) begin(world)
    }
    world.score.text = `GEMS ${game.gems}`
    world.lives.text = `LIVES ${game.lives}`
    follow(world)
  },
})
