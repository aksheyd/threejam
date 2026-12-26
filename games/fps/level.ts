export const HALF_X = 16
export const HALF_Z = 18

export type Block = {
  x: number
  z: number
  w: number
  h: number
  d: number
  color: string
  kind: 'wall' | 'container' | 'barrier' | 'pillar' | 'crate'
}

export const BLOCKS: readonly Block[] = [
  { x: 0, z: -HALF_Z - 0.4, w: 33.6, h: 4.5, d: 0.8, color: '#52657a', kind: 'wall' },
  { x: 0, z: HALF_Z + 0.4, w: 33.6, h: 4.5, d: 0.8, color: '#52657a', kind: 'wall' },
  { x: -HALF_X - 0.4, z: 0, w: 0.8, h: 4.5, d: 36, color: '#4b5e73', kind: 'wall' },
  { x: HALF_X + 0.4, z: 0, w: 0.8, h: 4.5, d: 36, color: '#4b5e73', kind: 'wall' },

  { x: -9.5, z: 8, w: 2.6, h: 2.8, d: 6, color: '#287f86', kind: 'container' },
  { x: 9.5, z: 8, w: 2.6, h: 2.8, d: 6, color: '#b96d3d', kind: 'container' },
  { x: -3.6, z: 7.5, w: 3.2, h: 1.05, d: 0.8, color: '#b8b2a2', kind: 'barrier' },
  { x: 3.8, z: 6.5, w: 3.2, h: 1.05, d: 0.8, color: '#b8b2a2', kind: 'barrier' },

  { x: -5.5, z: 1, w: 1.5, h: 4.2, d: 1.5, color: '#71839a', kind: 'pillar' },
  { x: 5.5, z: 1, w: 1.5, h: 4.2, d: 1.5, color: '#71839a', kind: 'pillar' },
  { x: 0, z: 0.5, w: 3.6, h: 1.2, d: 1.6, color: '#c5a46a', kind: 'crate' },
  { x: -12.5, z: -1, w: 2, h: 1.3, d: 2, color: '#b08c55', kind: 'crate' },
  { x: 12.5, z: -1.5, w: 2, h: 1.3, d: 2, color: '#b08c55', kind: 'crate' },

  { x: -9, z: -6.5, w: 6, h: 2.8, d: 2.6, color: '#b96d3d', kind: 'container' },
  { x: 9, z: -7, w: 6, h: 2.8, d: 2.6, color: '#287f86', kind: 'container' },
  { x: -2.8, z: -7, w: 2.6, h: 1.05, d: 0.8, color: '#b8b2a2', kind: 'barrier' },
  { x: 3, z: -8.5, w: 2.6, h: 1.05, d: 0.8, color: '#b8b2a2', kind: 'barrier' },
  { x: -5, z: -13.5, w: 1.5, h: 4.2, d: 1.5, color: '#71839a', kind: 'pillar' },
  { x: 5, z: -13.5, w: 1.5, h: 4.2, d: 1.5, color: '#71839a', kind: 'pillar' },
  { x: 0, z: -14.5, w: 3, h: 1.4, d: 1.4, color: '#c5a46a', kind: 'crate' },
  { x: -13.5, z: 14, w: 1.6, h: 1.2, d: 1.6, color: '#b08c55', kind: 'crate' },
  { x: 13.5, z: 14, w: 1.6, h: 1.2, d: 1.6, color: '#b08c55', kind: 'crate' },
]

export const START = { x: 0, z: 14 }
export const SPAWNS = [
  { x: -1.8, z: 2.8 },
  { x: 2.4, z: 2.2 },
  { x: -12.5, z: -12 },
  { x: 12.5, z: -12 },
  { x: -7.5, z: -15.5 },
  { x: 7.5, z: -15.5 },
  { x: -14, z: 3 },
  { x: 14, z: 3 },
  { x: 0, z: -11.5 },
]

export const PICKUPS = [
  { x: -6.5, z: 12, kind: 'health' },
  { x: 6.5, z: 12, kind: 'ammo' },
  { x: -13.5, z: -5, kind: 'health' },
  { x: 13.5, z: -5, kind: 'ammo' },
  { x: -2.5, z: -3.5, kind: 'ammo' },
  { x: 3, z: -3.5, kind: 'health' },
  { x: 0, z: -16.5, kind: 'health' },
  { x: -13.5, z: 10, kind: 'ammo' },
  { x: 13.5, z: 10, kind: 'health' },
] as const

export type Flat = { readonly x: number; readonly z: number }

export function distance(a: Flat, b: Flat): number {
  const x = a.x - b.x
  const z = a.z - b.z
  return Math.sqrt(x * x + z * z)
}

export function wrap(a: number): number {
  while (a > Math.PI) a -= 2 * Math.PI
  while (a < -Math.PI) a += 2 * Math.PI
  return a
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v))
}

export function blocked(x: number, z: number, radius = 0.45): boolean {
  if (Math.abs(x) > HALF_X - radius || Math.abs(z) > HALF_Z - radius) return true
  for (const b of BLOCKS) {
    if (b.kind === 'wall') continue
    const dx = Math.max(Math.abs(x - b.x) - b.w / 2, 0)
    const dz = Math.max(Math.abs(z - b.z) - b.d / 2, 0)
    if (dx * dx + dz * dz < radius * radius) return true
  }
  return false
}

export function clearPath(a: Flat, b: Flat, radius = 0.45): boolean {
  const len = distance(a, b)
  const steps = Math.max(1, Math.ceil(len / 0.3))
  for (let i = 1; i <= steps; i++) {
    const t = i / steps
    if (blocked(a.x + (b.x - a.x) * t, a.z + (b.z - a.z) * t, radius)) return false
  }
  return true
}

const COLS = HALF_X * 2
const ROWS = HALF_Z * 2
const NAV: boolean[] = []
for (let row = 0; row < ROWS; row++) {
  for (let col = 0; col < COLS; col++) NAV.push(!blocked(col - HALF_X + 0.5, row - HALF_Z + 0.5, 0.5))
}

function center(i: number): Flat {
  return { x: (i % COLS) - HALF_X + 0.5, z: Math.floor(i / COLS) - HALF_Z + 0.5 }
}

function cell(p: Flat): number {
  const col = clamp(Math.floor(p.x + HALF_X), 0, COLS - 1)
  const row = clamp(Math.floor(p.z + HALF_Z), 0, ROWS - 1)
  const i = row * COLS + col
  if (NAV[i]) return i
  let best = i
  let bestDistance = Infinity
  for (let r = Math.max(0, row - 3); r <= Math.min(ROWS - 1, row + 3); r++) {
    for (let c = Math.max(0, col - 3); c <= Math.min(COLS - 1, col + 3); c++) {
      const j = r * COLS + c
      if (!NAV[j]) continue
      const d = distance(p, center(j))
      if (d < bestDistance) {
        best = j
        bestDistance = d
      }
    }
  }
  return best
}

const STEPS = [
  [1, 0], [-1, 0], [0, 1], [0, -1],
  [1, 1], [1, -1], [-1, 1], [-1, -1],
] as const

export function flowField(target: Flat): Int16Array {
  const field = new Int16Array(COLS * ROWS).fill(-1)
  const start = cell(target)
  const queue = new Int16Array(COLS * ROWS)
  let head = 0
  let tail = 0
  queue[tail++] = start
  field[start] = 0
  while (head < tail) {
    const i = queue[head++]
    const col = i % COLS
    const row = Math.floor(i / COLS)
    for (const [dc, dr] of STEPS) {
      const c = col + dc
      const r = row + dr
      if (c < 0 || c >= COLS || r < 0 || r >= ROWS) continue
      const j = r * COLS + c
      if (!NAV[j] || field[j] !== -1) continue
      if (dc !== 0 && dr !== 0 && (!NAV[row * COLS + c] || !NAV[r * COLS + col])) continue
      field[j] = field[i] + 1
      queue[tail++] = j
    }
  }
  return field
}

export function waypoint(from: Flat, target: Flat, field?: Int16Array): Flat {
  if (clearPath(from, target)) return { x: target.x, z: target.z }
  const f = field ?? flowField(target)
  let i = cell(from)
  let best: Flat = center(i)
  for (let n = 0; n < 12; n++) {
    if (f[i] <= 0) break
    const col = i % COLS
    const row = Math.floor(i / COLS)
    let next = -1
    let score = Infinity
    for (const [dc, dr] of STEPS) {
      const c = col + dc
      const r = row + dr
      if (c < 0 || c >= COLS || r < 0 || r >= ROWS) continue
      const j = r * COLS + c
      if (f[j] < 0 || f[j] >= f[i]) continue
      if (dc !== 0 && dr !== 0 && (!NAV[row * COLS + c] || !NAV[r * COLS + col])) continue
      const s = f[j] * 2 + distance(center(j), from) * 0.1
      if (s < score) {
        score = s
        next = j
      }
    }
    if (next < 0) break
    i = next
    const p = center(i)
    if (n === 0 || clearPath(from, p, 0.38)) best = p
    else break
  }
  return best
}
