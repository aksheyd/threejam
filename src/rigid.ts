// Rigid body state, rotation, and contact velocity solving.
import { applyImpulse, pointVelocity, type Body } from './body.ts'
import type { Stored } from './entity-fields.ts'
import type { ContactPoint, Manifold as ManifoldShape } from './manifold.ts'
import { asin, atan2, cos, sin } from './math.ts'
import type { WorldShape } from './gjk.ts'
import { matrixOf, type Mat3 } from './space.ts'

export const RIGID_ITERATIONS = 12

export const POSITION_PASSES = 16

export const POSITION_BIAS = 0.8

export const MAX_CORRECTION = 0.2

export const MAX_SPIN = 50

export const KINEMATIC_SPEED = 50

export const KINEMATIC_SPIN = 20

export const SLEEP_SPEED = 0.02

export const SLEEP_SPIN = 0.05

export const SLEEP_TICKS = 30

const TAU = 2 * Math.PI

export type Vec3 = [number, number, number]

export type WarmCache = Map<number, number[]>

interface Written {
  x: number
  y: number
  z: number
  yaw: number
  pitch: number
  angle: number
  vYaw: number
  vPitch: number
  vAngle: number
  vx: number
  vy: number
  vz: number
}

export interface BodyState extends Body {
  synced: boolean
  seen: boolean
  solid: boolean
  spawns: number
  key: string
  wxw: Written
  locked: readonly boolean[] | undefined
  asleep: boolean
  still: number
  island: BodyState
  touching: Set<number>
  disturbed: boolean
  carried: boolean
  euler: [number, number, number]
  rates: [number, number, number]
  rated: [number, number, number]
  kprev: { readonly x: number; readonly y: number; readonly z: number; readonly cx: number; readonly cy: number; readonly cz: number; readonly q: [number, number, number, number] } | undefined
}

const UNSET = Object.create(null) as BodyState

export function newBody(entity: Stored): BodyState {
  const e = entity.engine
  const b: BodyState = {
    entity,
    cx: 0, cy: 0, cz: 0, vx: 0, vy: 0, vz: 0, wx: 0, wy: 0, wz: 0,
    q: [0, 0, 0, 1],
    rot: matrixOf(e),
    ox: 0, oy: 0, oz: 0,
    invMass: 0, imx: 0, imy: 0, imz: 0,
    invILocal: [0, 0, 0],
    invI: [0, 0, 0, 0, 0, 0, 0, 0, 0],
    dynamic: false, kinematic: false, turns: false, lx: false, ly: false, lz: false,
    kvx: 0, kvy: 0, kvz: 0, kwx: 0, kwy: 0, kwz: 0,
    synced: false, seen: e.visible, solid: false, spawns: entity.spawns.count, key: '',
    wxw: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, angle: 0, vYaw: 0, vPitch: 0, vAngle: 0, vx: 0, vy: 0, vz: 0 },
    locked: undefined, asleep: false, still: 0, island: UNSET, touching: new Set(), kprev: undefined,
    disturbed: false, carried: false, euler: [e.yaw, e.pitch, e.angle], rates: [0, 0, 0], rated: [0, 0, 0],
  }
  b.island = b
  return b
}

export interface SolvePoint {
  readonly rA: Vec3
  readonly rB: Vec3
  readonly lA: Vec3
  readonly lB: Vec3
  readonly depth: number
  readonly mN: number
  readonly m1: number
  readonly m2: number
  readonly bias: number
  readonly imp: number[]
}

export interface Pair {
  readonly key: string
  readonly a: BodyState
  readonly b: BodyState
  readonly manifold: ManifoldShape
  readonly cache: WarmCache
  readonly points: readonly SolvePoint[]
  solved: boolean
  readonly nx: number
  readonly ny: number
  readonly nz: number
  readonly mu: number
  readonly t1?: Vec3
  readonly t2?: Vec3
  readonly kinematic?: boolean
}

// Inverse of the body's moments about its collider's center, in its own frame.
export function inverseInertia(s: WorldShape, m: number): [number, number, number] {
  let ix: number
  let iy: number
  let iz: number
  switch (s.kind) {
    case 'box': {
      const w = 2 * s.hx
      const h = 2 * s.hy
      const d = 2 * s.hz
      ix = (m / 12) * (h * h + d * d)
      iy = (m / 12) * (w * w + d * d)
      iz = (m / 12) * (w * w + h * h)
      break
    }
    case 'sphere':
      ix = iy = iz = 0.4 * m * s.r * s.r
      break
    case 'cylinder': {
      const H = 2 * s.halfH
      iy = 0.5 * m * s.r * s.r
      ix = iz = (m / 12) * (3 * s.r * s.r + H * H)
      break
    }
    case 'capsule': {
      const r = s.r
      const len = 2 * s.halfSeg
      const vc = Math.PI * r * r * len
      const vs = (4 / 3) * Math.PI * r * r * r
      const mc = vc + vs > 0 ? (m * vc) / (vc + vs) : 0
      const ms = m - mc
      iy = (mc * r * r) / 2 + 0.4 * ms * r * r
      ix = iz = mc * ((r * r) / 4 + (len * len) / 12) + ms * (0.4 * r * r + (len * len) / 4 + (3 * r * len) / 8)
      break
    }
  }
  const least = 1e-6 * m
  return [1 / Math.max(ix, least), 1 / Math.max(iy, least), 1 / Math.max(iz, least)]
}

// The world angular velocity of the Euler rates: vYaw about y, vPitch about the yawed x, vAngle about the yawed and pitched z.
export function ratesToWorld(e: { readonly yaw: number; readonly pitch: number; readonly vYaw: number; readonly vPitch: number; readonly vAngle: number }): Vec3 {
  const cy = cos(e.yaw)
  const sy = sin(e.yaw)
  const cp = cos(e.pitch)
  const sp = sin(e.pitch)
  return [
    e.vPitch * cy + e.vAngle * sy * cp,
    e.vYaw - e.vAngle * sp,
    0 - e.vPitch * sy + e.vAngle * cy * cp,
  ]
}

// The Euler rates of a world angular velocity, the inverse of ratesToWorld.
export function worldToRates(e: { readonly yaw: number; readonly pitch: number }, wx: number, wy: number, wz: number): Vec3 {
  const cy = cos(e.yaw)
  const sy = sin(e.yaw)
  const cp = cos(e.pitch)
  const sp = sin(e.pitch)
  // In the yawed frame, y is vYaw, x is vPitch, and the rest is vAngle.
  const lx = wx * cy - wz * sy
  const lz = wx * sy + wz * cy
  if (Math.abs(cp) < GIMBAL) return [wy, lx, 0]
  const va = lz / cp
  return [wy + va * sp, lx, va]
}

// Below this cosine of the pitch, yaw and angle turn about nearly the same line.
const GIMBAL = 1e-3

// Below this cosine of the pitch, locked bodies treat yaw and angle as one line, so a contact's turn stays bounded.
const LOCK_GIMBAL = 0.2

function nearest(v: number, to: number): number {
  return v + TAU * Math.round((to - v) / TAU)
}

// The yaw, pitch, and angle of a rotation, of the two equivalent forms the one nearest the previous angles.
export function physicsTurn(m: Mat3, prev: { readonly yaw: number; readonly pitch: number; readonly angle: number }): { readonly yaw: number; readonly pitch: number; readonly angle: number } {
  const pitch = asin(Math.max(-1, Math.min(1, 0 - m[5])))
  let yaw: number
  let angle: number
  if (1 - m[5] * m[5] < GIMBAL * GIMBAL) {
    yaw = atan2(0 - m[6], m[0])
    angle = 0
  } else {
    yaw = atan2(m[2], m[8])
    angle = atan2(m[3], m[4])
  }
  const one = { yaw: nearest(yaw, prev.yaw), pitch: nearest(pitch, prev.pitch), angle: nearest(angle, prev.angle) }
  const two = { yaw: nearest(yaw + Math.PI, prev.yaw), pitch: nearest(Math.PI - pitch, prev.pitch), angle: nearest(angle + Math.PI, prev.angle) }
  const far = (t: { readonly yaw: number; readonly pitch: number; readonly angle: number }) => Math.abs(t.yaw - prev.yaw) + Math.abs(t.pitch - prev.pitch) + Math.abs(t.angle - prev.angle)
  return far(two) + 1e-9 < far(one) ? two : one
}

// The Euler axes of yaw, pitch, and angle as columns of A, A⁻¹, and which rates may change.
export function eulerBasis(yaw: number, pitch: number, locked: readonly boolean[]): [number[], number[], boolean[]] {
  const cy = cos(yaw)
  const sy = sin(yaw)
  const cp = cos(pitch)
  const sp = sin(pitch)
  const free = [!locked[0], !locked[1], !locked[2]]
  if (Math.abs(cp) < LOCK_GIMBAL) {
    // Yaw and angle turn about one line here; the free one of them takes the turn about it.
    if (free[0] && free[2]) free[2] = false
    return [
      [0, cy, 0, 1, 0, 0 - sp, 0, 0 - sy, 0],
      free[2] ? [0, 0, 0, cy, 0, 0 - sy, 0, 0 - 1 / sp, 0] : [0, 1, 0, cy, 0, 0 - sy, 0, 0, 0],
      free,
    ]
  }
  return [
    [0, cy, sy * cp, 1, 0, 0 - sp, 0, 0 - sy, cy * cp],
    [(sy * sp) / cp, 1, (cy * sp) / cp, cy, 0, 0 - sy, sy / cp, 0, cy / cp],
    free,
  ]
}

export function tangents(nx: number, ny: number, nz: number): [Vec3, Vec3] {
  const ax = Math.abs(nx)
  const ay = Math.abs(ny)
  const az = Math.abs(nz)
  let t: Vec3
  if (ax <= ay && ax <= az) t = [0, nz, 0 - ny]
  else if (ay <= az) t = [0 - nz, 0, nx]
  else t = [ny, 0 - nx, 0]
  const len = Math.sqrt(t[0] * t[0] + t[1] * t[1] + t[2] * t[2])
  const t1: Vec3 = [t[0] / len, t[1] / len, t[2] / len]
  const t2: Vec3 = [ny * t1[2] - nz * t1[1], nz * t1[0] - nx * t1[2], nx * t1[1] - ny * t1[0]]
  return [t1, t2]
}

export function toLocal(m: Mat3, v: Vec3): Vec3 {
  return [m[0] * v[0] + m[3] * v[1] + m[6] * v[2], m[1] * v[0] + m[4] * v[1] + m[7] * v[2], m[2] * v[0] + m[5] * v[1] + m[8] * v[2]]
}

export function toWorld(m: Mat3, v: Vec3): Vec3 {
  return [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]]
}

export function deepest(m: ManifoldShape): ContactPoint {
  let best = m.points[0]
  for (const p of m.points) if (p.depth > best.depth) best = p
  return best
}

export function warmContacts(p: Pair): void {
  const t1 = p.t1
  const t2 = p.t2
  if (t1 === undefined || t2 === undefined) return
  for (const c of p.points) {
    const [jn, j1, j2] = c.imp
    if (jn === 0 && j1 === 0 && j2 === 0) continue
    const jx = p.nx * jn + t1[0] * j1 + t2[0] * j2
    const jy = p.ny * jn + t1[1] * j1 + t2[1] * j2
    const jz = p.nz * jn + t1[2] * j1 + t2[2] * j2
    applyImpulse(p.a, jx, jy, jz, c.rA[0], c.rA[1], c.rA[2])
    applyImpulse(p.b, 0 - jx, 0 - jy, 0 - jz, c.rB[0], c.rB[1], c.rB[2])
  }
}

const va = [0, 0, 0]

const vb = [0, 0, 0]

function relative(p: Pair, c: SolvePoint): void {
  const k = p.kinematic === true
  pointVelocity(p.a, c.rA[0], c.rA[1], c.rA[2], va, k)
  pointVelocity(p.b, c.rB[0], c.rB[1], c.rB[2], vb, k)
}

function push(p: Pair, c: SolvePoint, jx: number, jy: number, jz: number): void {
  applyImpulse(p.a, jx, jy, jz, c.rA[0], c.rA[1], c.rA[2])
  applyImpulse(p.b, 0 - jx, 0 - jy, 0 - jz, c.rB[0], c.rB[1], c.rB[2])
}

// Solves a pair's two normal impulses together when the points are apart enough, as Box2D's block solver does.
function blockNormals(p: Pair, i: number, j: number): void {
  const c1 = p.points[i]
  const c2 = p.points[j]
  const nx = p.nx
  const ny = p.ny
  const nz = p.nz
  relative(p, c1)
  const v1 = (va[0] - vb[0]) * nx + (va[1] - vb[1]) * ny + (va[2] - vb[2]) * nz - c1.bias
  relative(p, c2)
  const v2 = (va[0] - vb[0]) * nx + (va[1] - vb[1]) * ny + (va[2] - vb[2]) * nz - c2.bias
  const a11 = c1.mN > 0 ? 1 / c1.mN : 0
  const a22 = c2.mN > 0 ? 1 / c2.mN : 0
  const a12 = coupling(p.a, nx, ny, nz, c1.rA, c2.rA) + coupling(p.b, nx, ny, nz, c1.rB, c2.rB)
  const a = c1.imp[0]
  const b = c2.imp[0]
  // The velocities without the current impulses.
  const b1 = v1 - (a11 * a + a12 * b)
  const b2 = v2 - (a12 * a + a22 * b)
  const det = a11 * a22 - a12 * a12
  let x1 = 0
  let x2 = 0
  const both = det > 1e-12 * a11 * a22
  if (both) {
    x1 = (a12 * b2 - a22 * b1) / det
    x2 = (a12 * b1 - a11 * b2) / det
  }
  if (both && x1 >= 0 && x2 >= 0) {
    // Both push.
  } else if (a11 > 0 && 0 - b1 / a11 >= 0 && b2 + a12 * (0 - b1 / a11) >= 0) {
    x1 = 0 - b1 / a11
    x2 = 0
  } else if (a22 > 0 && 0 - b2 / a22 >= 0 && b1 + a12 * (0 - b2 / a22) >= 0) {
    x1 = 0
    x2 = 0 - b2 / a22
  } else {
    x1 = 0
    x2 = 0
  }
  c1.imp[0] = x1
  c2.imp[0] = x2
  push(p, c1, nx * (x1 - a), ny * (x1 - a), nz * (x1 - a))
  push(p, c2, nx * (x2 - b), ny * (x2 - b), nz * (x2 - b))
}

// How much an impulse at r1 changes the velocity along n at r2.
function coupling(body: BodyState, nx: number, ny: number, nz: number, r1: Vec3, r2: Vec3): number {
  let k = nx * nx * body.imx + ny * ny * body.imy + nz * nz * body.imz
  if (!body.turns) return k
  const m = body.invI
  const tx = r1[1] * nz - r1[2] * ny
  const ty = r1[2] * nx - r1[0] * nz
  const tz = r1[0] * ny - r1[1] * nx
  const ux = m[0] * tx + m[1] * ty + m[2] * tz
  const uy = m[3] * tx + m[4] * ty + m[5] * tz
  const uz = m[6] * tx + m[7] * ty + m[8] * tz
  k += (uy * r2[2] - uz * r2[1]) * nx + (uz * r2[0] - ux * r2[2]) * ny + (ux * r2[1] - uy * r2[0]) * nz
  return k
}

export function solveContactVelocity(p: Pair, friction: boolean): void {
  if (friction) {
    solveContactFriction(p)
    return
  }
  const nx = p.nx
  const ny = p.ny
  const nz = p.nz
  const points = p.points
  const apart = !friction && points.length === 2 && (points[0].rA[0] - points[1].rA[0]) * (points[0].rA[0] - points[1].rA[0]) + (points[0].rA[1] - points[1].rA[1]) * (points[0].rA[1] - points[1].rA[1]) + (points[0].rA[2] - points[1].rA[2]) * (points[0].rA[2] - points[1].rA[2]) > 1e-8
  if (apart && points[0].mN > 0 && points[1].mN > 0) blockNormals(p, 0, 1)
  else if (!friction && points.length === 4 && points.every((c) => c.mN > 0)) {
    blockNormals(p, 0, 2)
    blockNormals(p, 1, 3)
  } else {
    for (const c of points) {
      relative(p, c)
      const vn = (va[0] - vb[0]) * nx + (va[1] - vb[1]) * ny + (va[2] - vb[2]) * nz - c.bias
      const old = c.imp[0]
      const next = Math.max(0, old - c.mN * vn)
      c.imp[0] = next
      const d = next - old
      push(p, c, nx * d, ny * d, nz * d)
    }
  }
}

function solveContactFriction(p: Pair): void {
  const t1 = p.t1
  const t2 = p.t2
  if (t1 === undefined || t2 === undefined || p.mu <= 0) return
  for (const c of p.points) {
    relative(p, c)
    const v1 = (va[0] - vb[0]) * t1[0] + (va[1] - vb[1]) * t1[1] + (va[2] - vb[2]) * t1[2]
    const v2 = (va[0] - vb[0]) * t2[0] + (va[1] - vb[1]) * t2[1] + (va[2] - vb[2]) * t2[2]
    const o1 = c.imp[1]
    const o2 = c.imp[2]
    let n1 = o1 - c.m1 * v1
    let n2 = o2 - c.m2 * v2
    const most = p.mu * c.imp[0]
    const len = Math.sqrt(n1 * n1 + n2 * n2)
    if (len > most) {
      const s = len > 0 ? most / len : 0
      n1 *= s
      n2 *= s
    }
    c.imp[1] = n1
    c.imp[2] = n2
    const d1 = n1 - o1
    const d2 = n2 - o2
    push(p, c, t1[0] * d1 + t2[0] * d2, t1[1] * d1 + t2[1] * d2, t1[2] * d1 + t2[2] * d2)
  }
}
