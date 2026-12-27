import { group, oneOf, type Entities, type PartInit, type Shape, type World } from 'threejam'
import { BLOCKS, HALF_X, HALF_Z, PICKUPS, START } from './level.ts'
import { CORPSE, ENEMY, LEVEL, LIMBS, PLAYER, RAGDOLLS, type EnemyKind } from './ragdoll.ts'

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

export const WHITE = '#f4f1e8'
const DARK = '#101722'
export const ACCENT = '#ffc861'
export const GRAVITY = 16
export const MAX_ACTIVE = 5
export const BODY_DISTANCE = 0.625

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

export const entities = {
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

export type FPS = World<typeof entities>
export type Enemy = FPS['enemies'][number]
