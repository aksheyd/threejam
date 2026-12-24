// Skyhop, in 3D. W, A, S, and D or the arrows run, and Space jumps, from island to island to the flag. Gems on the way score, and three falls end the game.
import { defineGame, group, look, oneOf, type Context, type Entities, type World } from 'threejam'

// Each island is a box whose top is grass. sway is how far it swings to each side.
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
const WHITE = '#ffffff'
const DARK = '#1b2440'

const entities = {
  // The camera follows the player from behind and above, and update turns it with look.
  camera: { lens: 'perspective', fov: 0.9, x: 0, y: 2.6, z: 4.6, follow: 0.1 },
  // Nearly overhead, so the player's shadow shows where a jump will land.
  sun: { light: 'sun', yaw: -0.35, pitch: -1.25, color: '#fff3d6', power: 0.85 },
  sky: { light: 'ambient', color: '#cfe6ff', power: 0.5 },
  clouds: group(8, (i) => ({
    x: (i % 2 === 0 ? -1 : 1) * (5 + i % 3), y: (i * 3) % 5 - 3, z: -4 * i,
    parts: {
      left: { shape: 'sphere', x: -0.85, w: 1.4, h: 0.8, d: 1.2 },
      middle: { shape: 'sphere', y: 0.25, w: 1.6, h: 1.4, d: 1.5 },
      right: { shape: 'sphere', x: 0.85, w: 1.6, h: 1, d: 1.4 },
    },
  })),
  islands: group(ISLANDS.length, (i) => {
    const { x, top, z, w, d, sway } = ISLANDS[i]
    return {
      x, y: top - THICK / 2, z, w, h: THICK, d, shape: 'box', color: i === ISLANDS.length - 1 ? '#f2c14e' : '#63b74a', home_x: x, sway,
      parts: { rock: { y: -0.6, w: w * 0.96, h: 0.9, d: d * 0.96, shape: 'cone', angle: Math.PI, color: '#8a6a4f' } },
    }
  }),
  gems: group(GEMS, (i) => ({ x: ISLANDS[i + 1].x, y: ISLANDS[i + 1].top + 0.4, z: ISLANDS[i + 1].z, w: 0.2, h: 0.2, d: 0.2, shape: 'box', angle: Math.PI / 4, color: '#ff4f8b' })),
  flag: {
    x: 0, y: 1.2, z: -14,
    parts: {
      pole: { y: 0.6, w: 0.06, h: 1.2, d: 0.06, shape: 'cylinder', color: WHITE },
      cloth: { x: 0.27, y: 1, w: 0.5, h: 0.32, d: 0.03, shape: 'box', color: '#e2453c' },
    },
  },
  // Its place is between its feet, and yaw is the way it faces. on is the island it stands on, or -1 in the air.
  player: {
    x: 0, y: 0, z: 0.4, vy: 0, on: 0, last: 0, radius: 0.13, height: 0.5, speed: 2.2, jump: 3.7, gravity: 9, stride: 0,
    parts: {
      body: { y: 0.24, w: 0.26, h: 0.24, d: 0.2, shape: 'box', color: '#3f7de0' },
      head: { y: 0.45, w: 0.22, h: 0.18, d: 0.2, shape: 'box', color: '#f4f4f8' },
      visor: { y: 0.46, z: -0.1, w: 0.17, h: 0.07, d: 0.03, shape: 'box', color: DARK },
      left_foot: { x: -0.07, y: 0.06, w: 0.09, h: 0.12, d: 0.12, shape: 'box', color: DARK },
      right_foot: { x: 0.07, y: 0.06, w: 0.09, h: 0.12, d: 0.12, shape: 'box', color: DARK },
    },
  },
  score: { x: -1.9, y: 1.36, text: 'GEMS 0', align: 'left', color: DARK, hud: true },
  lives: { x: 1.9, y: 1.36, text: 'LIVES 3', align: 'right', color: DARK, hud: true },
  panel: { y: -1.04, w: 3.2, h: 0.72, color: DARK, opacity: 0.85, hud: true },
  message: { y: -0.92, text: 'SKYHOP', size: 0.28, color: WHITE, hud: true },
  prompt: { y: -1.22, text: 'PRESS SPACE TO START', size: 0.1, color: WHITE, hud: true },
  game: { state: oneOf(['ready', 'play', 'won', 'over']), gems: 0, lives: 3, start_lives: 3, ticks: 0, fall_below: -3 },
} satisfies Entities

type Skyhop = World<typeof entities>
type Island = Skyhop['islands'][number]

function show(world: Skyhop, message: string, prompt: string): void {
  world.message.text = message
  world.prompt.text = prompt
  for (const shown of [world.panel, world.message, world.prompt]) shown.visible = true
}

// Puts the player back on the last island it stood on.
function place({ player, islands }: Skyhop, on: number): void {
  const island = islands[on]
  player.x = island.x
  player.y = island.y + island.h / 2
  player.z = island.z
  player.vy = 0
  player.yaw = 0
  player.on = on
  player.last = on
}

function begin(world: Skyhop): void {
  const { game } = world
  game.state = 'play'
  game.gems = 0
  game.lives = game.start_lives
  game.ticks = 0
  for (const gem of world.gems) gem.visible = true
  for (const shown of [world.panel, world.message, world.prompt]) shown.visible = false
  place(world, 0)
}

// How far the player's footprint, a square margin wide to each side, reaches into the island's along x and z, if it does.
function overlap(player: Skyhop['player'], island: Island, margin: number): { x: number; z: number } | undefined {
  const x = island.w / 2 + margin - Math.abs(player.x - island.x)
  const z = island.d / 2 + margin - Math.abs(player.z - island.z)
  return x > 0 && z > 0 ? { x, z } : undefined
}

function move(world: Skyhop, ctx: Context): void {
  const { player, islands } = world
  const { held } = ctx.input
  let dx = (held('Right') || held('D') ? 1 : 0) - (held('Left') || held('A') ? 1 : 0)
  let dz = (held('Down') || held('S') ? 1 : 0) - (held('Up') || held('W') ? 1 : 0)
  if (dx !== 0 && dz !== 0) {
    dx *= Math.SQRT1_2
    dz *= Math.SQRT1_2
  }
  const running = dx !== 0 || dz !== 0
  if (running) {
    player.x += dx * player.speed * ctx.dt
    player.z += dz * player.speed * ctx.dt
    player.yaw = Math.atan2(-dx, -dz)
  }
  player.stride = running && player.on >= 0 ? player.stride + ctx.dt * 14 : 0
  player.parts.left_foot.z = Math.sin(player.stride) * 0.08
  player.parts.right_foot.z = -Math.sin(player.stride) * 0.08

  if (player.on >= 0 && ctx.input.pressed('Space')) {
    player.vy = player.jump
    ctx.play('jump')
  }
  const before = player.y
  player.vy -= player.gravity * ctx.dt
  player.y += player.vy * ctx.dt
  const landed = player.on < 0
  player.on = -1
  for (const [i, island] of islands.entries()) {
    const top = island.y + island.h / 2
    if (player.vy <= 0 && before >= top - 1e-6 && player.y <= top && overlap(player, island, player.radius / 2)) {
      player.y = top
      player.vy = 0
      player.on = i
      player.last = i
      if (landed) ctx.play('blip', { volume: 0.4, pitch: 0.6 })
      continue
    }
    // Beside or under the island, so its sides push the player out the nearer way.
    const inside = player.y < top - 1e-6 && player.y + player.height > top - island.h ? overlap(player, island, player.radius) : undefined
    if (inside === undefined) continue
    if (inside.x < inside.z) player.x += player.x < island.x ? -inside.x : inside.x
    else player.z += player.z < island.z ? -inside.z : inside.z
  }
}

function play(world: Skyhop, ctx: Context): void {
  const { player, islands, gems, game } = world
  game.ticks += 1
  move(world, ctx)
  for (const gem of gems) {
    if (!gem.visible) continue
    const [x, y, z] = [gem.x - player.x, gem.y - (player.y + player.height / 2), gem.z - player.z]
    if (x * x + y * y + z * z > 0.13) continue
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
    ctx.play('lose')
    show(world, 'GAME OVER', 'PRESS SPACE TO TRY AGAIN')
  } else if (player.on === islands.length - 1) {
    game.state = 'won'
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
  entities,
  start: follow,
  update(world, ctx) {
    const { islands, gems, player, game } = world
    // Islands swing whatever the state is, carrying what's on them.
    for (const [i, island] of islands.entries()) {
      if (island.sway === 0) continue
      const x = island.home_x + island.sway * Math.sin(ctx.tick * 0.025 + i)
      if (player.on === i) player.x += x - island.x
      if (i > 0 && i <= gems.length) gems[i - 1].x = x
      island.x = x
    }
    for (const gem of gems) gem.yaw = ctx.tick * 0.05

    if (game.state === 'play') play(world, ctx)
    else if (ctx.input.pressed('Space')) begin(world)
    world.score.text = `GEMS ${game.gems}`
    world.lives.text = `LIVES ${game.lives}`

    follow(world)
  },
})
