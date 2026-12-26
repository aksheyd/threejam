import { defineGame, forward, group, look, oneOf, spawn, worldToScreen, type Context, type Entities, type Key, type PartInit, type Point3, type Shape, type World } from 'threejam'
import { BLOCKS, HALF_X, HALF_Z, PICKUPS, SPAWNS, START, blocked, clearPath, clamp, distance, flowField, waypoint, wrap, type Flat } from './level.ts'
import { CONNECTIONS, CORPSE, ENEMIES, ENEMY, JOINTS, LEVEL, LIMBS, PLAYER, RAGDOLLS, jointName, tone, type EnemyKind } from './ragdoll.ts'

const SENSITIVITY = 1.1
export const WEAPON_IDS = ['pistol', 'rifle', 'shotgun'] as const
export type WeaponId = (typeof WEAPON_IDS)[number]

export const WEAPONS = {
  pistol: { name: 'PISTOL', damage: 35, magazine: 12, reserve: 60, maxReserve: 96, delay: 14, reload: 62, pellets: 1, spread: 0.008, range: 60, impulse: 3.2, auto: false },
  rifle: { name: 'RIFLE', damage: 23, magazine: 30, reserve: 90, maxReserve: 180, delay: 7, reload: 96, pellets: 1, spread: 0.018, range: 60, impulse: 3.8, auto: true },
  shotgun: { name: 'SHOTGUN', damage: 15, magazine: 6, reserve: 24, maxReserve: 48, delay: 48, reload: 108, pellets: 8, spread: 0.065, range: 28, impulse: 5.8, auto: false },
} satisfies Record<WeaponId, { name: string; damage: number; magazine: number; reserve: number; maxReserve: number; delay: number; reload: number; pellets: number; spread: number; range: number; impulse: number; auto: boolean }>

export const WAVES: readonly (readonly EnemyKind[])[] = [
  ['gunner', 'gunner', 'rusher', 'gunner', 'rusher', 'gunner'],
  ['gunner', 'rusher', 'gunner', 'rusher', 'heavy', 'gunner', 'rusher', 'gunner'],
  ['heavy', 'rusher', 'gunner', 'rusher', 'gunner', 'heavy', 'rusher', 'gunner', 'rusher'],
]
export const TOTAL_ENEMIES = WAVES.reduce((n, w) => n + w.length, 0)

const WHITE = '#f4f1e8'
const DARK = '#101722'
const ACCENT = '#ffc861'
const GRAVITY = 16
const MAX_ACTIVE = 5
const BODY_DISTANCE = 0.625

const BOX: Shape = 'box'
const box = (x: number, y: number, z: number, w: number, h: number, d: number, color: string) => ({
  x, y, z, w, h, d, color, shape: BOX,
})

const enemyParts = {
  pelvis: box(0, 1, 0, 0.38, 0.22, 0.24, '#293244'),
  chest: box(0, 1.36, 0, 0.5, 0.48, 0.3, '#e58b3c'),
  plate: { ...box(0, 1.38, -0.16, 0.25, 0.16, 0.04, '#ffcf80'), emissive: '#ffb347', emissiveIntensity: 0.5 },
  head: { x: 0, y: 1.77, z: 0, w: 0.3, h: 0.3, d: 0.3, shape: 'sphere', color: '#d9dce2' },
  visor: { ...box(0, 1.79, -0.145, 0.23, 0.07, 0.04, '#ff3d4d'), emissive: '#ff3040', emissiveIntensity: 1.2 },
  armL: box(-0.35, 1.28, 0, 0.15, 0.6, 0.16, '#e58b3c'),
  armR: box(0.35, 1.28, 0, 0.15, 0.6, 0.16, '#e58b3c'),
  legL: box(-0.12, 0.46, 0, 0.18, 0.88, 0.2, '#293244'),
  legR: box(0.12, 0.46, 0, 0.18, 0.88, 0.2, '#293244'),
  gun: box(0.3, 1.25, -0.3, 0.1, 0.13, 0.52, '#171d27'),
  shoulderL: box(-0.36, 1.55, 0, 0.23, 0.16, 0.32, '#e58b3c'),
  shoulderR: box(0.36, 1.55, 0, 0.23, 0.16, 0.32, '#e58b3c'),
} satisfies Record<string, PartInit>

type Decor = { x: number; y: number; z: number; w: number; h: number; d: number; color: string; glow: boolean }
const decor: Decor[] = []
function addDecor(x: number, y: number, z: number, w: number, h: number, d: number, color: string, glow = false): void {
  decor.push({ x, y, z, w, h, d, color, glow })
}

for (let x = -HALF_X; x <= HALF_X; x += 4) addDecor(x, 0.006, 0, 0.035, 0.012, HALF_Z * 2, '#46515d')
for (let z = -HALF_Z; z <= HALF_Z; z += 4) addDecor(0, 0.006, z, HALF_X * 2, 0.012, 0.035, '#46515d')
for (let z = -16; z <= 16; z += 2) {
  addDecor(-7.4, 0.012, z, 0.12, 0.018, 1.1, '#d4ad55')
  addDecor(7.4, 0.012, z, 0.12, 0.018, 1.1, '#d4ad55')
}
for (const b of BLOCKS) {
  if (b.kind === 'container') {
    const alongZ = b.d > b.w
    for (let k = -2; k <= 2; k++) {
      if (alongZ) addDecor(b.x, b.h / 2, b.z + k * 1.15, b.w + 0.06, b.h - 0.15, 0.09, '#334653')
      else addDecor(b.x + k * 1.15, b.h / 2, b.z, 0.09, b.h - 0.15, b.d + 0.06, '#334653')
    }
    addDecor(b.x, b.h + 0.025, b.z, b.w + 0.08, 0.05, b.d + 0.08, '#c5cbd0')
  } else if (b.kind === 'barrier') {
    addDecor(b.x, b.h - 0.15, b.z, b.w + 0.025, 0.16, b.d + 0.025, '#e0a93e')
  } else if (b.kind === 'crate') {
    addDecor(b.x, b.h / 2, b.z, b.w + 0.03, 0.14, b.d + 0.03, '#6e5337')
    addDecor(b.x, b.h + 0.015, b.z, b.w - 0.2, 0.03, b.d - 0.2, '#d8bc86')
  } else if (b.kind === 'pillar') {
    addDecor(b.x, 2.8, b.z, b.w + 0.04, 0.16, b.d + 0.04, '#66d9e8', true)
    addDecor(b.x, 0.2, b.z, b.w + 0.2, 0.4, b.d + 0.2, '#354354')
  }
}
for (let x = -14; x <= 14; x += 4) {
  for (const side of [-1, 1]) {
    addDecor(x, 2.25, side * (HALF_Z - 0.08), 0.35, 4.5, 0.2, '#344355')
    addDecor(x + 1.5, 3.5, side * (HALF_Z - 0.12), 1.4, 0.15, 0.12, '#9ce7ef', true)
  }
}
for (let z = -16; z <= 16; z += 4) {
  for (const side of [-1, 1]) {
    addDecor(side * (HALF_X - 0.08), 2.25, z, 0.2, 4.5, 0.35, '#344355')
    addDecor(side * (HALF_X - 0.12), 3.5, z + 1.5, 0.12, 0.15, 1.4, '#9ce7ef', true)
  }
}
for (const x of [-10, 0, 10]) {
  addDecor(x, 1.6, -HALF_Z + 0.05, 3.4, 3.2, 0.1, '#202a38')
  addDecor(x, 3.25, -HALF_Z + 0.12, 3.6, 0.16, 0.15, '#ff7855', true)
  addDecor(x - 1.75, 1.6, -HALF_Z + 0.12, 0.16, 3.2, 0.15, '#ff7855', true)
  addDecor(x + 1.75, 1.6, -HALF_Z + 0.12, 0.16, 3.2, 0.15, '#ff7855', true)
}
for (const side of [-1, 1]) {
  addDecor(side * 2.6, 2.4, -HALF_Z - 3, 1.2, 8, 1.2, '#3c4b60')
}
addDecor(0, 5.8, -HALF_Z - 3, 6.4, 0.8, 1.2, '#3c4b60')
addDecor(0, 7.2, -HALF_Z - 3, 0.25, 2.4, 0.25, '#66d9e8', true)

const glove = '#263142'
const sleeve = '#496b78'
const metal = '#394352'
const steel = '#778391'

const entities = {
  camera: { lens: 'perspective', fov: 1.12, x: START.x, y: 1.62, z: START.z },
  sun: { light: 'sun', yaw: -0.65, pitch: -0.95, color: '#ffe8c7', power: 0.95, range: 24 },
  sky: { light: 'ambient', color: '#c4d9ff', power: 0.62 },

  floor: {
    x: 0, y: -0.25, z: 0, w: HALF_X * 2 + 2, h: 0.5, d: HALF_Z * 2 + 2,
    shape: 'box', color: '#596572', roughness: 0.95,
    rigidbody: 'static', collider: 'box', layer: LEVEL, friction: 0.8,
  },
  level: group(BLOCKS.length, (i) => {
    const b = BLOCKS[i]
    return {
      x: b.x, y: b.h / 2, z: b.z, w: b.w, h: b.h, d: b.d,
      shape: 'box', color: b.color, roughness: 0.8,
      rigidbody: 'static', collider: 'box', layer: LEVEL, friction: 0.8,
    }
  }),
  decor: group(decor.length, (i) => {
    const d = decor[i]
    return {
      x: d.x, y: d.y, z: d.z, w: d.w, h: d.h, d: d.d,
      shape: 'box', color: d.color, emissive: d.glow ? d.color : '#000000',
      castShadow: false,
    }
  }),

  player: {
    x: START.x, y: 0.9, z: START.z,
    rigidbody: 'kinematic', collider: 'capsule', colliderSize: { x: 0.6, y: 1.76, z: 0.6 },
    layer: PLAYER, mask: LEVEL,
    health: 100, sensitivity: SENSITIVITY, onGround: true, bob: 0,
  },

  enemies: group(6, () => ({
    x: 0, y: 0, z: 0, visible: false,
    rigidbody: 'kinematic', collider: 'capsule',
    colliderSize: { x: 0.65, y: 1.92, z: 0.65 }, colliderOffset: { x: 0, y: 0.96, z: 0 },
    layer: ENEMY, mask: 0,
    kind: oneOf(['gunner', 'rusher', 'heavy']),
    mode: oneOf(['patrol', 'chase', 'attack']),
    health: 70, maxHealth: 70,
    homeX: 0, homeZ: 0, patrolX: 0, patrolZ: 0, patrolBack: false,
    lastX: 0, lastZ: 0, cooldown: 60, windup: 0, flash: 0, age: 0,
    navX: 0, navZ: 0, sees: false, burst: 0,
    parts: enemyParts,
  })),

  corpses: group(RAGDOLLS * LIMBS.length, (i) => {
    const l = LIMBS[i % LIMBS.length]
    return {
      x: l.x, y: l.y, z: l.z, w: l.w, h: l.h, d: l.d,
      shape: l.shape, color: '#e58b3c', visible: false,
      rigidbody: 'dynamic', collider: l.shape, mass: l.mass,
      friction: 0.75, bounce: 0.05, linearDrag: 0.15, angularDrag: 0.8,
      layer: CORPSE, mask: LEVEL,
      parts: {
        visor: { ...box(0, 0.02, -0.145, 0.23, 0.07, 0.04, '#ff3d4d'), visible: i % LIMBS.length === 2 },
      },
    }
  }),
  graves: group(RAGDOLLS, () => ({ active: false, age: 0 })),

  pickups: group(PICKUPS.length, (i) => {
    const p = PICKUPS[i]
    const health = p.kind === 'health'
    const color = health ? '#55e6a5' : '#ffc861'
    return {
      x: p.x, y: 0.65, z: p.z, visible: true,
      kind: oneOf(['health', 'ammo'], p.kind), timer: 0,
      parts: {
        base: { x: 0, y: -0.6, z: 0, w: 0.9, h: 0.06, d: 0.9, shape: 'cylinder', color, emissive: color, emissiveIntensity: 0.5 },
        body: box(0, 0, 0, 0.5, 0.34, 0.32, health ? '#e8eee8' : '#4b4433'),
        markH: { ...box(0, 0, 0, health ? 0.3 : 0.52, 0.09, 0.35, color), emissive: color },
        markV: { ...box(0, 0, 0, 0.09, health ? 0.28 : 0.36, 0.35, color), emissive: color },
      },
    }
  }),

  bolts: group(24, () => ({
    x: 0, y: 0, z: 0, w: 0.18, h: 0.18, d: 0.18,
    shape: 'sphere', color: '#ff6b4a', emissive: '#ff4b2b', emissiveIntensity: 1.5,
    visible: false, castShadow: false, vx: 0, vy: 0, vz: 0, life: 0, damage: 0,
  })),
  tracers: group(16, () => ({
    x: 0, y: 0, z: 0, w: 0.009, h: 0.009, d: 1,
    shape: 'box', color: '#ffe6a3', emissive: '#ffdc80', emissiveIntensity: 1.5,
    visible: false, castShadow: false, life: 0,
  })),
  sparks: group(32, () => ({
    x: 0, y: 0, z: 0, w: 0.09, h: 0.09, d: 0.09,
    shape: 'box', color: '#ffd080', emissive: '#ffd080',
    visible: false, castShadow: false, vx: 0, vy: 0, vz: 0, life: 0,
  })),

  pistol: {
    visible: false,
    parts: {
      slide: box(0, 0, -0.08, 0.075, 0.075, 0.27, steel),
      frame: box(0, -0.05, -0.065, 0.065, 0.045, 0.23, metal),
      grip: { ...box(0, -0.13, 0.015, 0.065, 0.15, 0.085, '#202630'), pitch: -0.18 },
      barrel: box(0, 0.005, -0.22, 0.035, 0.035, 0.025, '#11151b'),
      sight: box(0, 0.045, -0.19, 0.012, 0.018, 0.025, ACCENT),
      hand: box(0, -0.13, 0.035, 0.09, 0.1, 0.1, glove),
      arm: { ...box(0.025, -0.25, 0.13, 0.11, 0.25, 0.12, sleeve), pitch: -0.4 },
      flash: { x: 0, y: 0.005, z: -0.25, w: 0.13, h: 0.13, d: 0.16, shape: 'sphere', color: '#ffda75', emissive: '#ffbf40', emissiveIntensity: 2, visible: false },
    },
  },
  rifle: {
    visible: false,
    parts: {
      body: box(0, 0, -0.08, 0.09, 0.12, 0.38, metal),
      top: box(0, 0.075, -0.1, 0.065, 0.035, 0.34, steel),
      handguard: box(0, 0, -0.34, 0.085, 0.09, 0.2, '#3f777c'),
      barrel: box(0, 0.015, -0.51, 0.05, 0.05, 0.18, '#8b96a6'),
      magazine: { ...box(0, -0.13, -0.13, 0.06, 0.17, 0.09, '#202630'), pitch: 0.18 },
      grip: { ...box(0, -0.12, 0.04, 0.065, 0.14, 0.075, '#202630'), pitch: -0.2 },
      stock: box(0, -0.015, 0.17, 0.08, 0.11, 0.15, '#3f777c'),
      sight: box(0, 0.115, -0.08, 0.055, 0.055, 0.1, '#171c24'),
      lens: { ...box(0, 0.115, -0.025, 0.035, 0.035, 0.008, '#66d9e8'), emissive: '#228899' },
      hand: box(0, -0.12, 0.05, 0.09, 0.1, 0.1, glove),
      arm: { ...box(0.025, -0.25, 0.14, 0.11, 0.25, 0.12, sleeve), pitch: -0.4 },
      support: box(-0.025, -0.065, -0.32, 0.11, 0.07, 0.1, glove),
      flash: { x: 0, y: 0.015, z: -0.59, w: 0.15, h: 0.15, d: 0.2, shape: 'sphere', color: '#ffda75', emissive: '#ffbf40', emissiveIntensity: 2, visible: false },
    },
  },
  shotgun: {
    visible: false,
    parts: {
      body: box(0, 0, -0.06, 0.105, 0.12, 0.3, metal),
      barrelL: box(-0.026, 0.025, -0.36, 0.048, 0.05, 0.38, steel),
      barrelR: box(0.026, 0.025, -0.36, 0.048, 0.05, 0.38, steel),
      tube: box(0, -0.035, -0.32, 0.055, 0.05, 0.3, '#202630'),
      pump: box(0, -0.045, -0.3, 0.12, 0.085, 0.16, '#a66b3d'),
      stock: { ...box(0, -0.035, 0.16, 0.09, 0.12, 0.2, '#a66b3d'), pitch: -0.12 },
      grip: box(0, -0.12, 0.035, 0.07, 0.13, 0.08, '#754b30'),
      hand: box(0, -0.12, 0.05, 0.095, 0.1, 0.1, glove),
      arm: { ...box(0.025, -0.25, 0.14, 0.11, 0.25, 0.12, sleeve), pitch: -0.4 },
      support: box(-0.02, -0.1, -0.3, 0.12, 0.07, 0.1, glove),
      flash: { x: 0, y: 0.025, z: -0.58, w: 0.23, h: 0.2, d: 0.24, shape: 'sphere', color: '#ffda75', emissive: '#ffbf40', emissiveIntensity: 2, visible: false },
    },
  },

  arsenal: {
    current: oneOf(WEAPON_IDS),
    pistolAmmo: WEAPONS.pistol.magazine, pistolReserve: WEAPONS.pistol.reserve,
    rifleAmmo: WEAPONS.rifle.magazine, rifleReserve: WEAPONS.rifle.reserve,
    shotgunAmmo: WEAPONS.shotgun.magazine, shotgunReserve: WEAPONS.shotgun.reserve,
    cooldown: 0, reload: 0, switching: 0, recoil: 0, flash: 0, aim: 0,
  },
  match: {
    state: oneOf(['ready', 'play', 'paused', 'won', 'lost']),
    wave: 0, spawned: 0, spawnTimer: 0, intermission: 0,
    kills: 0, score: 0, shots: 0, hits: 0, headshots: 0, ticks: 0,
    hitMarker: 0, hurt: 0, hurtAngle: 0, endTimer: 0,
    notice: '', noticeTimer: 0, triggerLock: false,
  },

  damageTop: { x: 0, y: 1.42, z: 1, w: 4, h: 0.16, color: '#e52d35', opacity: 0.4, hud: true, visible: false },
  damageBottom: { x: 0, y: -1.42, z: 1, w: 4, h: 0.16, color: '#e52d35', opacity: 0.4, hud: true, visible: false },
  damageLeft: { x: -1.94, y: 0, z: 1, w: 0.12, h: 3, color: '#e52d35', opacity: 0.4, hud: true, visible: false },
  damageRight: { x: 1.94, y: 0, z: 1, w: 0.12, h: 3, color: '#e52d35', opacity: 0.4, hud: true, visible: false },

  hudPanels: {
    hud: true, visible: false,
    parts: {
      health: { ...box(-1.43, -1.25, 2, 1.02, 0.36, 1, DARK), shape: 'square', opacity: 0.78 },
      ammo: { ...box(1.43, -1.25, 2, 1.02, 0.36, 1, DARK), shape: 'square', opacity: 0.78 },
      wave: { ...box(0, 1.27, 2, 1.65, 0.34, 1, DARK), shape: 'square', opacity: 0.78 },
      score: { ...box(-1.53, 1.32, 2, 0.82, 0.22, 1, DARK), shape: 'square', opacity: 0.72 },
      healthBack: { ...box(-1.43, -1.35, 3, 0.86, 0.045, 1, '#394454'), shape: 'square' },
      map: { ...box(1.62, 1.02, 2, 0.64, 0.8, 1, DARK), shape: 'square', opacity: 0.75 },
    },
  },
  healthBar: { x: -1.43, y: -1.35, z: 4, w: 0.86, h: 0.045, color: '#55e6a5', hud: true, visible: false },
  healthText: { x: -1.86, y: -1.18, z: 5, text: 'HEALTH 100', size: 0.085, align: 'left', color: WHITE, hud: true, visible: false },
  ammoText: { x: 1.86, y: -1.17, z: 5, text: '12 / 60', size: 0.12, align: 'right', color: WHITE, hud: true, visible: false },
  weaponText: { x: 1.86, y: -1.34, z: 5, text: '1 PISTOL', size: 0.06, align: 'right', color: ACCENT, hud: true, visible: false },
  waveText: { x: 0, y: 1.34, z: 5, text: 'WAVE 1 / 3', size: 0.09, color: WHITE, hud: true, visible: false },
  objectiveText: { x: 0, y: 1.19, z: 5, text: 'CLEAR THE OUTPOST', size: 0.055, color: ACCENT, hud: true, visible: false },
  scoreText: { x: -1.86, y: 1.32, z: 5, text: 'SCORE 0', size: 0.065, align: 'left', color: WHITE, hud: true, visible: false },
  inventoryText: { x: -1.9, y: -0.99, z: 5, align: 'left', text: '1 PISTOL   2 RIFLE   3 SHOTGUN', size: 0.052, color: WHITE, hud: true, visible: false },
  statusText: { x: 0, y: -0.3, z: 5, text: '', size: 0.065, color: WHITE, hud: true, visible: false },
  noticeText: { x: 0, y: 0.88, z: 5, text: '', size: 0.12, color: ACCENT, hud: true, visible: false },

  mapBlocks: group(BLOCKS.length - 4, (i) => {
    const b = BLOCKS[i + 4]
    return { x: 1.62 + b.x * 0.018, y: 1.02 - b.z * 0.018, z: 3, w: b.w * 0.018, h: b.d * 0.018, color: '#66778a', hud: true, visible: false }
  }),
  mapPickups: group(PICKUPS.length, (i) => ({
    x: 1.62 + PICKUPS[i].x * 0.018, y: 1.02 - PICKUPS[i].z * 0.018, z: 4,
    w: 0.025, h: 0.025, color: PICKUPS[i].kind === 'health' ? '#55e6a5' : ACCENT, hud: true, visible: false,
  })),
  mapEnemies: group(6, () => ({ x: 0, y: 0, z: 5, w: 0.035, h: 0.035, shape: 'circle', color: '#ff5b55', hud: true, visible: false })),
  mapPlayer: { x: 1.62, y: 1.02, z: 6, w: 0.045, h: 0.045, shape: 'circle', color: '#ffffff', hud: true, visible: false },

  enemyBars: group(6, () => ({
    hud: true, visible: false,
    parts: {
      back: { x: 0, y: 0, z: 3, w: 0.24, h: 0.035, shape: 'square', color: DARK },
      fill: { x: 0, y: 0, z: 4, w: 0.22, h: 0.02, shape: 'square', color: '#ff6b55' },
    },
  })),

  crosshair: {
    hud: true, visible: false,
    parts: {
      top: { x: 0, y: 0.045, z: 6, w: 0.008, h: 0.035, shape: 'square', color: WHITE },
      bottom: { x: 0, y: -0.045, z: 6, w: 0.008, h: 0.035, shape: 'square', color: WHITE },
      left: { x: -0.045, y: 0, z: 6, w: 0.035, h: 0.008, shape: 'square', color: WHITE },
      right: { x: 0.045, y: 0, z: 6, w: 0.035, h: 0.008, shape: 'square', color: WHITE },
      dot: { x: 0, y: 0, z: 6, w: 0.009, h: 0.009, shape: 'square', color: WHITE },
    },
  },
  damageDirection: { x: 0, y: 0.35, z: 7, w: 0.22, h: 0.035, color: '#ff4b4b', hud: true, visible: false },
  hitMarker: {
    hud: true, visible: false,
    parts: {
      a: { x: -0.085, y: 0.085, z: 7, w: 0.045, h: 0.012, angle: 0.785, shape: 'square', color: WHITE },
      b: { x: 0.085, y: 0.085, z: 7, w: 0.045, h: 0.012, angle: -0.785, shape: 'square', color: WHITE },
      c: { x: -0.085, y: -0.085, z: 7, w: 0.045, h: 0.012, angle: -0.785, shape: 'square', color: WHITE },
      d: { x: 0.085, y: -0.085, z: 7, w: 0.045, h: 0.012, angle: 0.785, shape: 'square', color: WHITE },
    },
  },

  menu: {
    hud: true, visible: true,
    parts: {
      shade: { x: 0, y: 0, z: 10, w: 4, h: 3, shape: 'square', color: '#080d16', opacity: 0.55 },
      panel: { x: 0, y: 0, z: 11, w: 3.15, h: 2.15, shape: 'square', color: DARK, opacity: 0.94 },
      stripe: { x: 0, y: 1.06, z: 12, w: 3.15, h: 0.035, shape: 'square', color: ACCENT },
      button: { x: 0, y: -0.77, z: 12, w: 2.65, h: 0.25, shape: 'square', color: ACCENT },
    },
  },
  menuKicker: { x: 0, y: 0.82, z: 13, text: 'THREE WAVES. ONE OUTPOST.', size: 0.065, color: ACCENT, hud: true },
  menuTitle: { x: 0, y: 0.55, z: 13, text: 'OUTPOST', size: 0.25, color: WHITE, hud: true },
  menuLine1: { x: 0, y: 0.23, z: 13, text: `ELIMINATE ALL ${TOTAL_ENEMIES} HOSTILES TO SECURE THE OUTPOST`, size: 0.066, color: WHITE, hud: true },
  menuLine2: { x: 0, y: -0.02, z: 13, text: 'WASD MOVE - MOUSE LOOK - SPACE JUMP', size: 0.058, color: '#c4cfdd', hud: true },
  menuLine3: { x: 0, y: -0.18, z: 13, text: 'CLICK FIRE - RIGHT CLICK AIM - R RELOAD', size: 0.058, color: '#c4cfdd', hud: true },
  menuLine4: { x: 0, y: -0.34, z: 13, text: '1 / 2 / 3 SWITCH WEAPON - P PAUSE', size: 0.058, color: '#c4cfdd', hud: true },
  menuLine5: { x: 0, y: -0.5, z: 13, text: 'GREEN PICKUPS RESTORE HEALTH - YELLOW PICKUPS RESTORE AMMO', size: 0.052, color: '#55e6a5', hud: true },
  menuButton: { x: 0, y: -0.77, z: 13, text: 'CLICK OR PRESS SPACE TO START', size: 0.075, color: DARK, hud: true },
} satisfies Entities

for (const weapon of [entities.pistol, entities.rifle, entities.shotgun]) {
  for (const part of Object.values(weapon.parts)) {
    const k = 0.52
    part.x = (part.x ?? 0) * k
    part.y = (part.y ?? 0) * k
    part.z = (part.z ?? 0) * k
    part.w = (part.w ?? 1) * k
    part.h = (part.h ?? 1) * k
    part.d = (part.d ?? 1) * k
  }
  weapon.parts.flash.w *= 0.7
  weapon.parts.flash.h *= 0.7
  weapon.parts.flash.d *= 0.6
  weapon.parts.arm.y -= 0.08
  weapon.parts.arm.h += 0.16
}
for (const [flash, barrel] of [
  [entities.pistol.parts.flash, entities.pistol.parts.barrel],
  [entities.rifle.parts.flash, entities.rifle.parts.barrel],
] as const) {
  flash.x = barrel.x
  flash.y = barrel.y
  flash.z = barrel.z - barrel.d / 2
}
entities.shotgun.parts.flash.x = (entities.shotgun.parts.barrelL.x + entities.shotgun.parts.barrelR.x) / 2
entities.shotgun.parts.flash.y = entities.shotgun.parts.barrelL.y
entities.shotgun.parts.flash.z = entities.shotgun.parts.barrelL.z - entities.shotgun.parts.barrelL.d / 2

// The browser stores -0 as 0, so the game stores every zero as 0 to keep both states identical.
const normalizeZero = (n: number): number => n + 0

type FPS = World<typeof entities>
type Enemy = FPS['enemies'][number]

function local(origin: Point3 & { yaw: number; pitch: number }, p: Point3): Point3 {
  const cy = Math.cos(origin.yaw), sy = Math.sin(origin.yaw)
  const cp = Math.cos(origin.pitch), sp = Math.sin(origin.pitch)
  const y = p.y * cp - p.z * sp
  const z = p.y * sp + p.z * cp
  return { x: normalizeZero(origin.x + cy * p.x + sy * z), y: normalizeZero(origin.y + y), z: normalizeZero(origin.z - sy * p.x + cy * z) }
}

function ammo(world: FPS, id: WeaponId = world.arsenal.current): { loaded: number; reserve: number } {
  const a = world.arsenal
  return { loaded: a[`${id}Ammo`], reserve: a[`${id}Reserve`] }
}

function setAmmo(world: FPS, id: WeaponId, loaded: number, reserve: number): void {
  const a = world.arsenal
  a[`${id}Ammo`] = loaded
  a[`${id}Reserve`] = reserve
}

function notify(world: FPS, text: string, ticks = 120): void {
  world.match.notice = text
  world.match.noticeTimer = ticks
}

function clearCorpse(world: FPS, ctx: Context, slot: number): void {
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

function syncCamera(world: FPS): void {
  const { camera: c, player: p } = world
  c.x = p.x
  c.y = p.y + 0.72
  c.z = p.z
  c.yaw = p.yaw
  c.pitch = p.pitch
}

function movePlayer(world: FPS, ctx: Context): void {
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

function effect(world: FPS, point: Point3, color: string, count: number, ctx: Context): void {
  for (let i = 0; i < count; i++) {
    let s = spawn(world.sparks)
    if (s === undefined) {
      world.sparks[0].visible = false
      s = spawn(world.sparks)
    }
    if (s === undefined) return
    s.x = normalizeZero(point.x); s.y = normalizeZero(point.y); s.z = normalizeZero(point.z)
    s.color = color; s.emissive = color
    s.vx = normalizeZero((ctx.random() - 0.5) * 4)
    s.vy = 1 + ctx.random() * 3
    s.vz = normalizeZero((ctx.random() - 0.5) * 4)
    s.life = 16 + Math.floor(ctx.random() * 12)
  }
}

function tracer(world: FPS, from: Point3, to: Point3, color: string): void {
  let t = spawn(world.tracers)
  if (t === undefined) {
    world.tracers[0].visible = false
    t = spawn(world.tracers)
  }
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

function syncWeapons(world: FPS): void {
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

function makeCorpse(world: FPS, ctx: Context, e: Enemy, direction: Point3, impulse: number): void {
  let slot = world.graves.findIndex((g) => !g.active)
  if (slot < 0) {
    slot = 0
    for (let i = 1; i < RAGDOLLS; i++) if (world.graves[i].age > world.graves[slot].age) slot = i
  }
  clearCorpse(world, ctx, slot)
  const c = Math.cos(e.yaw), s = Math.sin(e.yaw)
  for (let i = 0; i < LIMBS.length; i++) {
    const l = LIMBS[i]
    const b = world.corpses[slot * LIMBS.length + i]
    b.x = normalizeZero(e.x + c * l.x + s * l.z)
    b.y = normalizeZero(e.y + l.y)
    b.z = normalizeZero(e.z - s * l.x + c * l.z)
    b.yaw = e.yaw; b.pitch = 0; b.angle = 0
    b.color = tone(e.kind, l.tone)
    b.rigidbody = 'dynamic'
    b.visible = true
  }
  for (let i = 0; i < CONNECTIONS.length; i++) {
    const j = ctx.joints[jointName(slot, i)]
    j.relink()
    j.enabled = true
  }
  for (let i = 0; i < LIMBS.length; i++) {
    const l = LIMBS[i]
    const b = world.corpses[slot * LIMBS.length + i]
    const strength = impulse * (i <= 2 ? 1.25 : 0.65) * l.mass
    ctx.applyImpulse(b, { x: direction.x * strength, y: Math.max(0, direction.y) * strength + l.mass * 1.2, z: direction.z * strength })
  }
  const chest = world.corpses[slot * LIMBS.length + 1]
  ctx.applyImpulse(chest, { x: direction.x * 5, y: 1, z: direction.z * 5 }, { x: chest.x, y: chest.y + 0.2, z: chest.z })
  world.graves[slot].active = true
  world.graves[slot].age = 0
}

function alert(e: Enemy, target: Flat): void {
  if (e.mode === 'patrol') e.mode = 'chase'
  e.lastX = target.x
  e.lastZ = target.z
}

function damageEnemy(world: FPS, ctx: Context, e: Enemy, damage: number, direction: Point3, impulse: number, head: boolean): void {
  if (!e.visible) return
  e.health = normalizeZero(e.health - damage)
  e.flash = 6
  alert(e, world.player)
  if (e.health > 0) return
  e.health = 0
  e.visible = false
  const m = world.match
  m.kills++
  m.score += ENEMIES[e.kind].score + (head ? 50 : 0)
  makeCorpse(world, ctx, e, direction, impulse)
  ctx.play('explode', { volume: 0.18, pitch: 1.5, at: { x: e.x, y: 1, z: e.z }, range: 40 })
}

function reload(world: FPS, ctx: Context): void {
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

function updateWeapons(world: FPS, ctx: Context): void {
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

function lineOfSight(ctx: Context, from: Point3, to: Point3): boolean {
  const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z
  const len = Math.sqrt(dx * dx + dy * dy + dz * dz)
  if (len < 0.001) return true
  return ctx.raycast(from, { x: dx / len, y: dy / len, z: dz / len }, { maxDistance: len, mask: LEVEL }) === null
}

function damagePlayer(world: FPS, ctx: Context, damage: number, from: Flat): void {
  const p = world.player
  const m = world.match
  if (m.state !== 'play') return
  p.health = Math.max(0, p.health - damage)
  m.hurt = 24
  m.hurtAngle = wrap(Math.atan2(-(from.x - p.x), -(from.z - p.z)) - p.yaw)
  ctx.play('hit', { volume: 0.5, pitch: 0.65 })
  if (p.health === 0) {
    m.state = 'lost'
    m.endTimer = 0
    p.vx = 0; p.vz = 0
    ctx.play('lose', { volume: 0.5 })
  }
}

function enemyMove(world: FPS, ctx: Context, e: Enemy, dx: number, dz: number, speed: number): boolean {
  const len = Math.sqrt(dx * dx + dz * dz)
  if (len < 0.0001) return false
  let mx = dx / len, mz = dz / len
  for (const other of world.enemies) {
    if (other === e || !other.visible) continue
    const ox = e.x - other.x, oz = e.z - other.z
    const d = Math.sqrt(ox * ox + oz * oz)
    if (d > 0.001 && d < 0.85) {
      mx += (ox / d) * (0.85 - d) * 1.8
      mz += (oz / d) * (0.85 - d) * 1.8
    }
  }
  const pd = distance(e, world.player)
  if (pd > 0.001 && pd < 0.85) {
    mx += ((e.x - world.player.x) / pd) * 1.5
    mz += ((e.z - world.player.z) / pd) * 1.5
  }
  const ml = Math.sqrt(mx * mx + mz * mz)
  if (ml < 0.0001) return false
  const step = Math.min(speed * ctx.dt, len)
  mx = (mx / ml) * step
  mz = (mz / ml) * step
  const beforeX = e.x, beforeZ = e.z
  const p = world.player
  const free = (x: number, z: number): boolean => {
    if (blocked(x, z, 0.32)) return false
    if (p.y - 0.88 >= e.y + 1.92 || p.y + 0.88 <= e.y) return true
    const next = distance(p, { x, z })
    return next >= BODY_DISTANCE || next >= pd
  }
  if (free(e.x + mx, e.z + mz)) {
    e.x = normalizeZero(e.x + mx)
    e.z = normalizeZero(e.z + mz)
  } else if (free(e.x + mx, e.z)) {
    e.x = normalizeZero(e.x + mx)
  } else if (free(e.x, e.z + mz)) {
    e.z = normalizeZero(e.z + mz)
  }
  return e.x !== beforeX || e.z !== beforeZ
}

function shootBolt(world: FPS, ctx: Context, e: Enemy): void {
  const p = world.player
  const from = { x: e.x, y: e.y + 1.35, z: e.z }
  const to = { x: p.x, y: p.y + 0.35, z: p.z }
  if (!lineOfSight(ctx, from, to)) return
  let b = spawn(world.bolts)
  if (b === undefined) return
  const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z
  const len = Math.sqrt(dx * dx + dy * dy + dz * dz)
  if (len < 0.001) {
    b.visible = false
    return
  }
  const speed = e.kind === 'heavy' ? 15 : 13
  b.x = from.x; b.y = from.y; b.z = from.z
  b.vx = normalizeZero(dx / len * speed); b.vy = normalizeZero(dy / len * speed); b.vz = normalizeZero(dz / len * speed)
  b.life = 180
  b.damage = e.kind === 'heavy' ? 11 : 9
  b.color = e.kind === 'heavy' ? '#c58cff' : '#ff6b4a'
  b.emissive = b.color
  ctx.play('shoot', { volume: 0.3, pitch: e.kind === 'heavy' ? 0.4 : 0.55, at: from, range: 45 })
}

function updateEnemies(world: FPS, ctx: Context): void {
  const p = world.player
  let field: Int16Array | undefined
  for (const [i, e] of world.enemies.entries()) {
    if (!e.visible) continue
    e.age++
    e.cooldown = Math.max(0, e.cooldown - 1)
    e.flash = Math.max(0, e.flash - 1)
    const spec = ENEMIES[e.kind]
    const d = distance(e, p)
    const eye = { x: e.x, y: e.y + 1.35, z: e.z }
    e.sees = d < 40 && lineOfSight(ctx, eye, { x: p.x, y: p.y + 0.35, z: p.z })
    if (e.mode === 'patrol') {
      if ((e.sees && d < 19) || d < 3.5 || e.age > 600) alert(e, p)
    } else if (e.sees) {
      e.lastX = p.x
      e.lastZ = p.z
    }

    let moved = false
    if (e.mode === 'patrol') {
      const target = e.patrolBack ? { x: e.homeX, z: e.homeZ } : { x: e.patrolX, z: e.patrolZ }
      if (distance(e, target) < 0.3) e.patrolBack = !e.patrolBack
      const dx = target.x - e.x, dz = target.z - e.z
      moved = enemyMove(world, ctx, e, dx, dz, spec.speed * 0.4)
      if (moved) e.yaw = normalizeZero(Math.atan2(-dx, -dz))
    } else {
      const melee = e.kind === 'rusher'
      const range = melee ? 1.45 : e.kind === 'heavy' ? 12 : 10
      const inRange = e.sees && d <= range
      if (inRange) {
        e.mode = 'attack'
        if (!melee) {
          const side = Math.floor((e.age + i * 47) / 100) % 2 === 0 ? 1 : -1
          const dx = (p.x - e.x) / Math.max(d, 0.001)
          const dz = (p.z - e.z) / Math.max(d, 0.001)
          if (d < 4) moved = enemyMove(world, ctx, e, -dx, -dz, spec.speed * 0.6)
          else moved = enemyMove(world, ctx, e, -dz * side, dx * side, spec.speed * 0.35)
        }
      } else {
        e.mode = 'chase'
        const target = { x: e.lastX, z: e.lastZ }
        if ((e.age + i) % 12 === 0 || (e.navX === 0 && e.navZ === 0) || distance(e, { x: e.navX, z: e.navZ }) < 0.25) {
          const next = e.sees && clearPath(e, target) ? target : waypoint(e, p, field ??= flowField(p))
          e.navX = next.x
          e.navZ = next.z
        }
        moved = enemyMove(world, ctx, e, e.navX - e.x, e.navZ - e.z, spec.speed)
      }
      const facing = e.sees || inRange ? p : { x: e.navX, z: e.navZ }
      const want = Math.atan2(-(facing.x - e.x), -(facing.z - e.z))
      e.yaw = wrap(e.yaw + clamp(wrap(want - e.yaw), -0.18, 0.18))

      if (e.windup > 0) {
        e.windup--
        if (e.windup === 0) {
          if (melee) {
            if (d < 1.9 && lineOfSight(ctx, eye, { x: p.x, y: p.y + 0.35, z: p.z })) {
              damagePlayer(world, ctx, 12, e)
            }
            e.cooldown = 55
          } else {
            shootBolt(world, ctx, e)
            if (e.kind === 'heavy' && e.burst > 0) {
              e.burst--
              e.cooldown = 12
            } else {
              e.cooldown = e.kind === 'heavy' ? 110 : 85 + Math.floor(ctx.random() * 35)
              if (e.kind === 'heavy') e.burst = 2
            }
          }
        }
      } else if (e.cooldown === 0 && e.sees && d <= (melee ? 1.65 : 30)) {
        e.windup = melee ? 22 : e.kind === 'heavy' && e.burst < 2 ? 1 : 30
      }
    }

    const swing = moved ? Math.sin(e.age * (e.kind === 'rusher' ? 0.25 : 0.17)) * 0.45 : 0
    e.parts.legL.pitch = normalizeZero(swing)
    e.parts.legR.pitch = normalizeZero(-swing)
    if (e.kind === 'rusher') {
      e.parts.armL.pitch = e.windup > 0 ? 1.5 : normalizeZero(-swing)
      e.parts.armR.pitch = e.windup > 0 ? 1.5 : normalizeZero(swing)
    } else {
      e.parts.armL.pitch = 1.25
      e.parts.armR.pitch = 1.25
    }
    for (const arm of [e.parts.armL, e.parts.armR]) {
      arm.y = 1.58 - Math.cos(arm.pitch) * 0.3
      arm.z = normalizeZero(-Math.sin(arm.pitch) * 0.3)
    }
    e.parts.chest.emissive = e.flash > 0 ? '#ffffff' : '#000000'
    e.parts.chest.emissiveIntensity = e.flash > 0 ? 0.65 : 1
    e.parts.visor.color = e.windup > 0 ? '#fff2a8' : '#ff3d4d'
    e.parts.visor.emissive = e.parts.visor.color
    if (world.match.state !== 'play') return
  }
}

function updateBolts(world: FPS, ctx: Context): void {
  const p = world.player
  for (const b of world.bolts) {
    if (!b.visible) continue
    const dx = b.vx * ctx.dt, dy = b.vy * ctx.dt, dz = b.vz * ctx.dt
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz)
    const wall = ctx.raycast(b, { x: dx, y: dy, z: dz }, { maxDistance: len, mask: LEVEL })
    const px = p.x - b.x, py = clamp(b.y + dy, p.y - 0.8, p.y + 0.8) - b.y, pz = p.z - b.z
    const t = len > 0 ? clamp((px * dx + py * dy + pz * dz) / (len * len), 0, 1) : 0
    const cx = b.x + dx * t, cy = b.y + dy * t, cz = b.z + dz * t
    const horizontal = Math.sqrt((cx - p.x) * (cx - p.x) + (cz - p.z) * (cz - p.z))
    const hitPlayer = horizontal < 0.4 && cy > p.y - 0.95 && cy < p.y + 0.95 && (wall === null || wall.distance >= len * t)
    if (hitPlayer) {
      b.visible = false
      damagePlayer(world, ctx, b.damage, { x: b.x - b.vx, z: b.z - b.vz })
    } else if (wall !== null) {
      b.visible = false
      effect(world, wall.point, b.color, 2, ctx)
    } else {
      b.x = normalizeZero(b.x + dx); b.y = normalizeZero(b.y + dy); b.z = normalizeZero(b.z + dz)
      b.life--
      if (b.life <= 0) b.visible = false
    }
  }
}

function spawnEnemy(world: FPS, ctx: Context, kind: EnemyKind): boolean {
  const e = world.enemies.find((enemy) => !enemy.visible)
  if (e === undefined) return false
  const m = world.match
  let position: Flat | undefined
  if (m.wave === 1 && m.spawned < 2) {
    position = SPAWNS[m.spawned]
  } else {
    const offset = Math.floor(ctx.random() * (SPAWNS.length - 2))
    for (let i = 0; i < SPAWNS.length - 2; i++) {
      const candidate = SPAWNS[2 + ((offset + i) % (SPAWNS.length - 2))]
      if (distance(candidate, world.player) < 7) continue
      if (world.enemies.some((other) => other.visible && distance(other, candidate) < 1.2)) continue
      position = candidate
      break
    }
    if (position === undefined) {
      let farthest = -1
      for (const candidate of SPAWNS) {
        const d = distance(candidate, world.player)
        if (d > farthest) {
          farthest = d
          position = candidate
        }
      }
    }
  }
  if (position === undefined) return false
  const spec = ENEMIES[kind]
  e.visible = true
  e.x = position.x; e.y = 0; e.z = position.z
  e.kind = kind
  e.mode = 'patrol'
  e.health = spec.health; e.maxHealth = spec.health
  e.homeX = position.x; e.homeZ = position.z
  e.patrolX = position.x; e.patrolZ = position.z
  for (const [dx, dz] of [[1.5, 0], [-1.5, 0], [0, 1.5], [0, -1.5]]) {
    if (!blocked(position.x + dx, position.z + dz, 0.5)) {
      e.patrolX = position.x + dx
      e.patrolZ = position.z + dz
      break
    }
  }
  e.patrolBack = false
  e.lastX = position.x; e.lastZ = position.z
  e.navX = 0; e.navZ = 0
  e.cooldown = 75; e.windup = 0; e.flash = 0; e.age = 0; e.sees = false
  e.burst = kind === 'heavy' ? 2 : 0
  e.yaw = normalizeZero(Math.atan2(-(world.player.x - e.x), -(world.player.z - e.z)))
  const parts = e.parts
  for (const part of [parts.chest, parts.armL, parts.armR, parts.shoulderL, parts.shoulderR]) part.color = spec.color
  parts.chest.emissive = '#000000'
  e.parts.shoulderL.w = kind === 'heavy' ? 0.36 : 0.23
  e.parts.shoulderR.w = kind === 'heavy' ? 0.36 : 0.23
  e.parts.gun.visible = kind !== 'rusher'
  effect(world, { x: e.x, y: 1, z: e.z }, spec.color, 4, ctx)
  return true
}

function supply(world: FPS, amount: number): void {
  for (const id of WEAPON_IDS) {
    const current = ammo(world, id)
    const spec = WEAPONS[id]
    setAmmo(world, id, current.loaded, Math.min(spec.maxReserve, current.reserve + Math.ceil(spec.magazine * amount)))
  }
}

function updateWaves(world: FPS, ctx: Context): void {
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

function updatePickups(world: FPS, ctx: Context): void {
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

function updateEffects(world: FPS, ctx: Context): void {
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

function timeText(ticks: number): string {
  const seconds = Math.floor(ticks / 60)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function hud(world: FPS): void {
  const { match: m, player: p, arsenal: a } = world
  const playing = m.state === 'play'
  const show = playing || m.state === 'paused'
  for (const item of [world.hudPanels, world.healthBar, world.healthText, world.ammoText, world.weaponText, world.waveText, world.objectiveText, world.scoreText, world.inventoryText, world.mapPlayer]) {
    item.visible = show
  }
  for (const b of world.mapBlocks) b.visible = show
  for (const [i, b] of world.mapPickups.entries()) b.visible = show && world.pickups[i].visible
  for (const [i, b] of world.mapEnemies.entries()) {
    const e = world.enemies[i]
    b.visible = show && e.visible
    b.x = 1.62 + e.x * 0.018
    b.y = 1.02 - e.z * 0.018
    const bar = world.enemyBars[i]
    const screen = worldToScreen(world.camera, { x: e.x, y: e.y + 2.15, z: e.z })
    bar.visible = playing && e.visible && e.sees && screen !== null && Math.abs(screen.x) < 1.85 && screen.y < 1.05 && screen.y > -1
    if (screen !== null) {
      bar.x = normalizeZero(screen.x)
      bar.y = normalizeZero(screen.y)
      bar.parts.fill.w = Math.max(0.001, 0.22 * e.health / e.maxHealth)
      bar.parts.fill.x = normalizeZero(-0.11 + bar.parts.fill.w / 2)
    }
  }
  world.mapPlayer.x = 1.62 + p.x * 0.018
  world.mapPlayer.y = 1.02 - p.z * 0.018

  world.healthText.text = `HEALTH ${Math.ceil(p.health)}`
  const fraction = p.health / 100
  world.healthBar.w = Math.max(0.001, 0.86 * fraction)
  world.healthBar.x = normalizeZero(-1.86 + world.healthBar.w / 2)
  world.healthBar.color = p.health > 50 ? '#55e6a5' : p.health > 25 ? ACCENT : '#ff5b55'
  const current = ammo(world)
  world.ammoText.text = `${current.loaded} / ${current.reserve}`
  world.ammoText.color = current.loaded === 0 ? '#ff5b55' : WHITE
  world.weaponText.text = `${WEAPON_IDS.indexOf(a.current) + 1} ${WEAPONS[a.current].name}`
  world.waveText.text = `WAVE ${Math.max(1, m.wave)} / ${WAVES.length}`
  const waveIndex = Math.max(1, m.wave) - 1
  const previous = WAVES.slice(0, waveIndex).reduce((n, w) => n + w.length, 0)
  const left = Math.max(0, WAVES[waveIndex].length + previous - m.kills)
  world.objectiveText.text = m.intermission > 0 ? `NEXT WAVE IN ${Math.ceil(m.intermission / 60)}` : `CLEAR THE OUTPOST - ${left} LEFT`
  world.scoreText.text = `SCORE ${m.score}`
  world.inventoryText.text = WEAPON_IDS.map((id, i) => `${i + 1} ${WEAPONS[id].name}`).join('  ')
  world.statusText.visible = playing && a.reload > 0
  world.statusText.text = a.reload > 0 ? 'RELOADING...' : ''
  world.noticeText.visible = playing && m.noticeTimer > 0
  world.noticeText.text = m.notice

  world.crosshair.visible = playing
  const gap = 0.045 + a.recoil * 0.035 - a.aim * 0.018 + (a.current === 'shotgun' ? 0.025 : 0)
  world.crosshair.parts.top.y = gap
  world.crosshair.parts.bottom.y = normalizeZero(-gap)
  world.crosshair.parts.left.x = normalizeZero(-gap)
  world.crosshair.parts.right.x = gap
  world.hitMarker.visible = playing && m.hitMarker > 0
  world.damageDirection.visible = playing && m.hurt > 0
  world.damageDirection.x = normalizeZero(-Math.sin(m.hurtAngle) * 0.35)
  world.damageDirection.y = normalizeZero(Math.cos(m.hurtAngle) * 0.35)
  world.damageDirection.angle = m.hurtAngle
  for (const edge of [world.damageTop, world.damageBottom, world.damageLeft, world.damageRight]) {
    edge.visible = playing && m.hurt > 0
    edge.opacity = 0.12 + 0.3 * (m.hurt / 24)
  }

  const menu = !playing
  world.menu.visible = menu
  for (const text of [world.menuKicker, world.menuTitle, world.menuLine1, world.menuLine2, world.menuLine3, world.menuLine4, world.menuLine5, world.menuButton]) text.visible = menu
  if (!menu) return

  world.menuLine2.text = 'WASD MOVE - MOUSE LOOK - SPACE JUMP'
  world.menuLine3.text = 'CLICK FIRE - RIGHT CLICK AIM - R RELOAD'
  world.menuLine4.text = '1 / 2 / 3 SWITCH WEAPON - P PAUSE'
  world.menuLine5.text = 'GREEN: HEALTH   YELLOW: AMMO'
  world.menuTitle.size = 0.25
  switch (m.state) {
    case 'ready':
      world.menuKicker.text = 'THREE WAVES. ONE OUTPOST.'
      world.menuTitle.text = 'OUTPOST'
      world.menuTitle.color = WHITE
      world.menuLine1.text = `ELIMINATE ALL ${TOTAL_ENEMIES} HOSTILES TO SECURE THE OUTPOST`
      world.menuButton.text = 'CLICK OR PRESS SPACE TO START'
      break
    case 'paused':
      world.menuKicker.text = 'OUTPOST'
      world.menuTitle.text = 'PAUSED'
      world.menuTitle.color = WHITE
      world.menuLine1.text = `WAVE ${m.wave} - ${m.kills} / ${TOTAL_ENEMIES} HOSTILES ELIMINATED`
      world.menuLine5.text = 'R RESTARTS THE GAME'
      world.menuButton.text = 'PRESS P TO RESUME'
      break
    case 'won':
    case 'lost': {
      const won = m.state === 'won'
      world.menuKicker.text = won ? 'ALL THREE WAVES CLEARED' : `FALLEN ON WAVE ${m.wave}`
      world.menuTitle.text = won ? 'OUTPOST SECURED' : 'OUTPOST OVERRUN'
      world.menuTitle.size = 0.17
      world.menuTitle.color = won ? '#55e6a5' : '#ff6b65'
      world.menuLine1.text = `SCORE ${m.score}   TIME ${timeText(m.ticks)}`
      world.menuLine2.text = `${m.kills} / ${TOTAL_ENEMIES} HOSTILES ELIMINATED`
      world.menuLine3.text = `ACCURACY ${m.shots === 0 ? 0 : Math.round((m.hits / m.shots) * 100)}%`
      world.menuLine4.text = `HEADSHOTS ${m.headshots}`
      world.menuLine5.text = ''
      world.menuButton.text = 'CLICK OR PRESS SPACE TO PLAY AGAIN'
      break
    }
    case 'play':
      break
    default: {
      const never: never = m.state
      return never
    }
  }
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
