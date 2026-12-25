// A rigid body's solver state and the impulses that change it.
import type { Stored } from './entities.ts'
import type { Mat3 } from './space.ts'

export type M3 = number[]

export interface Body {
  readonly entity: Stored
  // World center of mass, velocities, and orientation as a row-major rotation.
  cx: number
  cy: number
  cz: number
  vx: number
  vy: number
  vz: number
  wx: number
  wy: number
  wz: number
  q: [number, number, number, number]
  rot: Mat3
  // The center of mass in the entity's frame.
  ox: number
  oy: number
  oz: number
  invMass: number
  // Linear inverse mass per world axis, zero on locked axes.
  imx: number
  imy: number
  imz: number
  invILocal: [number, number, number]
  invI: M3
  dynamic: boolean
  // Whether the body can turn at all.
  turns: boolean
  lx: boolean
  ly: boolean
  lz: boolean
  // Kinematic velocities the contacts use.
  kvx: number
  kvy: number
  kvz: number
  kwx: number
  kwy: number
  kwz: number
}

export const ZERO_M3: readonly number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0]

// The inverse inertia in the world: R · diag(inv) · Rᵀ.
export function worldInertia(b: Body, locked: readonly (readonly [number, number, number])[]): void {
  const r = b.rot
  const [ix, iy, iz] = b.invILocal
  const m = b.invI
  if (!b.turns) {
    m.fill(0)
    return
  }
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      m[i * 3 + j] = r[i * 3] * ix * r[j * 3] + r[i * 3 + 1] * iy * r[j * 3 + 1] + r[i * 3 + 2] * iz * r[j * 3 + 2]
    }
  }
  if (locked.length === 0) return
  // Remove the locked directions, one after another: P = I - d dᵀ.
  for (const d of locked) {
    const p = [1 - d[0] * d[0], 0 - d[0] * d[1], 0 - d[0] * d[2], 0 - d[1] * d[0], 1 - d[1] * d[1], 0 - d[1] * d[2], 0 - d[2] * d[0], 0 - d[2] * d[1], 1 - d[2] * d[2]]
    const t = [0, 0, 0, 0, 0, 0, 0, 0, 0]
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) t[i * 3 + j] = p[i * 3] * m[j] + p[i * 3 + 1] * m[3 + j] + p[i * 3 + 2] * m[6 + j]
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) m[i * 3 + j] = t[i * 3] * p[j] + t[i * 3 + 1] * p[3 + j] + t[i * 3 + 2] * p[6 + j]
  }
}

export function mulM3(m: readonly number[], x: number, y: number, z: number, out: number[]): number[] {
  out[0] = m[0] * x + m[1] * y + m[2] * z
  out[1] = m[3] * x + m[4] * y + m[5] * z
  out[2] = m[6] * x + m[7] * y + m[8] * z
  return out
}

const tmp = [0, 0, 0]

// Adds an impulse at an offset from the center of mass.
export function applyImpulse(b: Body, jx: number, jy: number, jz: number, rx: number, ry: number, rz: number): void {
  b.vx += jx * b.imx
  b.vy += jy * b.imy
  b.vz += jz * b.imz
  if (!b.turns) return
  const tx = ry * jz - rz * jy
  const ty = rz * jx - rx * jz
  const tz = rx * jy - ry * jx
  mulM3(b.invI, tx, ty, tz, tmp)
  b.wx += tmp[0]
  b.wy += tmp[1]
  b.wz += tmp[2]
}

export function applyAngular(b: Body, jx: number, jy: number, jz: number): void {
  if (!b.turns) return
  mulM3(b.invI, jx, jy, jz, tmp)
  b.wx += tmp[0]
  b.wy += tmp[1]
  b.wz += tmp[2]
}

// Velocity of the body at an offset from its center of mass, kinematic motion included.
export function pointVelocity(b: Body, rx: number, ry: number, rz: number, out: number[], kinematic: boolean): number[] {
  let vx = b.vx
  let vy = b.vy
  let vz = b.vz
  let wx = b.wx
  let wy = b.wy
  let wz = b.wz
  if (kinematic) {
    vx += b.kvx
    vy += b.kvy
    vz += b.kvz
    wx += b.kwx
    wy += b.kwy
    wz += b.kwz
  }
  out[0] = vx + wy * rz - wz * ry
  out[1] = vy + wz * rx - wx * rz
  out[2] = vz + wx * ry - wy * rx
  return out
}

// The inverse effective mass of one body along a direction at an offset.
export function effective(b: Body, nx: number, ny: number, nz: number, rx: number, ry: number, rz: number): number {
  let k = nx * nx * b.imx + ny * ny * b.imy + nz * nz * b.imz
  if (!b.turns) return k
  const tx = ry * nz - rz * ny
  const ty = rz * nx - rx * nz
  const tz = rx * ny - ry * nx
  mulM3(b.invI, tx, ty, tz, tmp)
  const cx = tmp[1] * rz - tmp[2] * ry
  const cy = tmp[2] * rx - tmp[0] * rz
  const cz = tmp[0] * ry - tmp[1] * rx
  k += cx * nx + cy * ny + cz * nz
  return k
}

export function angularEffective(b: Body, nx: number, ny: number, nz: number): number {
  if (!b.turns) return 0
  mulM3(b.invI, nx, ny, nz, tmp)
  return tmp[0] * nx + tmp[1] * ny + tmp[2] * nz
}
