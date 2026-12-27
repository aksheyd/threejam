import { defineGame, type Context, type Key } from 'threejam'
import { START } from './level.ts'
import { JOINTS, LIMBS, RAGDOLLS } from './ragdoll.ts'
import { WEAPON_IDS, WEAPONS, GRAVITY, entities, type FPS } from './scene.ts'
import { setAmmo, notify, clearCorpse, updateEffects } from './shared.ts'
import { syncCamera, movePlayer } from './player.ts'
import { updateEnemies, updateBolts } from './enemies.ts'
import { syncWeapons, updateWeapons } from './weapons.ts'
import { updateWaves, updatePickups } from './waves.ts'
import { hud } from './hud.ts'
export { WEAPON_IDS, WEAPONS, WAVES, TOTAL_ENEMIES, type WeaponId } from './scene.ts'

function reset(world: FPS, ctx: Context): void {
  const { player: p, match: m, arsenal: a } = world
  p.x = START.x; p.y = 0.9; p.z = START.z
  p.yaw = 0; p.pitch = 0
  p.vx = 0; p.vy = 0; p.vz = 0
  p.health = 100; p.onGround = true; p.bob = 0
  for (const e of world.enemies) e.visible = false
  for (let i = 0; i < RAGDOLLS; i++) clearCorpse(world, ctx, i)
  for (const e of [...world.bolts, ...world.tracers, ...world.sparks]) e.visible = false
  for (const pickup of world.pickups) {
    pickup.visible = true
    pickup.timer = 0
  }
  a.current = 'pistol'
  for (const id of WEAPON_IDS) setAmmo(world, id, WEAPONS[id].magazine, WEAPONS[id].reserve)
  a.cooldown = 0; a.reload = 0; a.switching = 0; a.recoil = 0; a.flash = 0; a.aim = 0
  m.state = 'play'
  m.wave = 1; m.spawned = 0; m.spawnTimer = 1; m.intermission = 0
  m.kills = 0; m.score = 0; m.shots = 0; m.hits = 0; m.headshots = 0; m.ticks = 0
  m.hitMarker = 0; m.hurt = 0; m.hurtAngle = 0; m.endTimer = 0
  m.triggerLock = true
  notify(world, 'WAVE 1', 150)
  world.camera.fov = 1.12
}

function pause(world: FPS, paused: boolean): void {
  for (let slot = 0; slot < RAGDOLLS; slot++) {
    if (!world.graves[slot].active) continue
    for (let i = 0; i < LIMBS.length; i++) {
      world.corpses[slot * LIMBS.length + i].rigidbody = paused ? 'kinematic' : 'dynamic'
    }
  }
}

const CONTROLS: readonly Key[] = ['W', 'A', 'S', 'D', 'Space', '1', '2', '3', 'R', 'P']

export default defineGame({
  title: 'Outpost',
  background: '#26384d',
  fog: { near: 28, far: 75, color: '#26384d' },
  gravity: -GRAVITY,
  pointerLock: true,
  entities,
  joints: JOINTS,
  start(world) {
    syncCamera(world)
    syncWeapons(world)
    hud(world)
  },
  update(world, ctx) {
    const m = world.match
    const input = ctx.input
    for (const key of CONTROLS) input.held(key)
    if (m.state === 'ready') {
      if (input.pressed('Space') || input.pressed('Mouse')) {
        reset(world, ctx)
        ctx.play('blip', { volume: 0.3 })
      }
    } else if (m.state === 'won' || m.state === 'lost') {
      m.endTimer++
      updateEffects(world, ctx)
      if (m.endTimer > 30 && (input.pressed('Mouse') || input.pressed('Space'))) reset(world, ctx)
    } else if (m.state === 'paused') {
      if (input.pressed('R')) {
        pause(world, false)
        reset(world, ctx)
      } else if (input.pressed('P')) {
        m.state = 'play'
        pause(world, false)
        m.triggerLock = input.held('Mouse')
      }
    } else if (input.pressed('P')) {
      m.state = 'paused'
      pause(world, true)
    } else {
      m.ticks++
      m.hitMarker = Math.max(0, m.hitMarker - 1)
      m.hurt = Math.max(0, m.hurt - 1)
      m.noticeTimer = Math.max(0, m.noticeTimer - 1)
      updateEffects(world, ctx)
      movePlayer(world, ctx)
      updateWeapons(world, ctx)
      updateEnemies(world, ctx)
      if (m.state === 'play') updateBolts(world, ctx)
      if (m.state === 'play') updatePickups(world, ctx)
      if (m.state === 'play') updateWaves(world, ctx)
    }
    syncCamera(world)
    syncWeapons(world)
    hud(world)
  },
})
