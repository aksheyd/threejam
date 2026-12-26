import type { Joints, Point3 } from 'threejam'

export const LEVEL = 1
export const PLAYER = 2
export const ENEMY = 4
export const CORPSE = 8

export const RAGDOLLS = 6

type Limb = {
  x: number
  y: number
  z: number
  w: number
  h: number
  d: number
  mass: number
  tone: 'armor' | 'dark' | 'light'
  shape: 'box' | 'sphere'
}

export const LIMBS: readonly Limb[] = [
  { x: 0, y: 1.0, z: 0, w: 0.38, h: 0.22, d: 0.24, mass: 4, tone: 'dark', shape: 'box' },
  { x: 0, y: 1.36, z: 0, w: 0.5, h: 0.48, d: 0.3, mass: 4, tone: 'armor', shape: 'box' },
  { x: 0, y: 1.77, z: 0, w: 0.3, h: 0.3, d: 0.3, mass: 1.5, tone: 'light', shape: 'sphere' },
  { x: -0.34, y: 1.43, z: 0, w: 0.15, h: 0.32, d: 0.16, mass: 1, tone: 'armor', shape: 'box' },
  { x: -0.36, y: 1.11, z: 0, w: 0.13, h: 0.3, d: 0.14, mass: 1, tone: 'dark', shape: 'box' },
  { x: 0.34, y: 1.43, z: 0, w: 0.15, h: 0.32, d: 0.16, mass: 1, tone: 'armor', shape: 'box' },
  { x: 0.36, y: 1.11, z: 0, w: 0.13, h: 0.3, d: 0.14, mass: 1, tone: 'dark', shape: 'box' },
  { x: -0.12, y: 0.69, z: 0, w: 0.18, h: 0.4, d: 0.2, mass: 1.5, tone: 'dark', shape: 'box' },
  { x: -0.12, y: 0.25, z: 0, w: 0.16, h: 0.46, d: 0.2, mass: 1, tone: 'armor', shape: 'box' },
  { x: 0.12, y: 0.69, z: 0, w: 0.18, h: 0.4, d: 0.2, mass: 1.5, tone: 'dark', shape: 'box' },
  { x: 0.12, y: 0.25, z: 0, w: 0.16, h: 0.46, d: 0.2, mass: 1, tone: 'armor', shape: 'box' },
]

const LINKS = [
  { a: 0, b: 1, x: 0, y: 1.11, swing: 0.5 },
  { a: 1, b: 2, x: 0, y: 1.61, swing: 0.6 },
  { a: 1, b: 3, x: -0.3, y: 1.57, swing: 1.4 },
  { a: 3, b: 4, x: -0.35, y: 1.27, swing: 1.2 },
  { a: 1, b: 5, x: 0.3, y: 1.57, swing: 1.4 },
  { a: 5, b: 6, x: 0.35, y: 1.27, swing: 1.2 },
  { a: 0, b: 7, x: -0.12, y: 0.9, swing: 1.0 },
  { a: 7, b: 8, x: -0.12, y: 0.48, swing: 1.1 },
  { a: 0, b: 9, x: 0.12, y: 0.9, swing: 1.0 },
  { a: 9, b: 10, x: 0.12, y: 0.48, swing: 1.1 },
]

export const CONNECTIONS = LINKS.map((l) => {
  const a = LIMBS[l.a]
  const b = LIMBS[l.b]
  const anchorA: Point3 = { x: l.x - a.x, y: l.y - a.y, z: -a.z }
  const anchorB: Point3 = { x: l.x - b.x, y: l.y - b.y, z: -b.z }
  return { a: l.a, b: l.b, anchorA, anchorB, swing: l.swing }
})

export function jointName(slot: number, link: number): string {
  return `corpse${slot}_${link}`
}

const joints: Record<string, Joints[string]> = {}
for (let slot = 0; slot < RAGDOLLS; slot++) {
  for (const [i, c] of CONNECTIONS.entries()) {
    joints[jointName(slot, i)] = {
      kind: 'ball',
      a: `corpses[${slot * LIMBS.length + c.a}]`,
      b: `corpses[${slot * LIMBS.length + c.b}]`,
      anchorA: c.anchorA,
      anchorB: c.anchorB,
      swing: c.swing,
      twist: [-0.5, 0.5],
      enabled: false,
    }
  }
}
export const JOINTS: Joints = joints

export type EnemyKind = 'gunner' | 'rusher' | 'heavy'

export const ENEMIES = {
  gunner: { name: 'GUNNER', health: 90, speed: 2.5, color: '#e58b3c', score: 100 },
  rusher: { name: 'RUSHER', health: 65, speed: 4.1, color: '#d94f5c', score: 100 },
  heavy: { name: 'HEAVY', health: 180, speed: 1.8, color: '#9b72d6', score: 250 },
} satisfies Record<EnemyKind, { name: string; health: number; speed: number; color: string; score: number }>

export function tone(kind: EnemyKind, t: Limb['tone']): string {
  switch (t) {
    case 'armor':
      return ENEMIES[kind].color
    case 'dark':
      return '#293244'
    case 'light':
      return '#d9dce2'
    default: {
      const never: never = t
      return never
    }
  }
}
