// Joints between rigid bodies: fixed, hinge, ball, and distance, solved with the contacts.
import { angularEffective, applyAngular, applyImpulse, effective, pointVelocity, type Body } from './body.ts'
import { GameError, show } from './errors.ts'
import { atan2 } from './math.ts'
import type { Mat3 } from './space.ts'
import type { JointInit, Point3 } from './types.ts'

type JointKind = JointInit['kind']

export const MAX_JOINTS = 256

type Vec = [number, number, number]
type Q = [number, number, number, number]

export interface Joint<B extends Body = Body> {
  readonly name: string
  readonly init: JointInit
  readonly a: B
  readonly b: B | undefined
  enabled: boolean
  motorSpeed: number
  motorTorque: number
  // Anchors in each body's frame, from its center of mass; for the world, a world point.
  la: Vec
  lb: Vec
  // Hinge or ball axis in each body's frame.
  axisA: Vec
  axisB: Vec
  // Rotation of b relative to a at rest: conj(qa) * qb.
  rest: Q
  // Two directions across the hinge axis in a's frame.
  sideA: Vec
  length: number
  min: number
  max: number
  // Accumulated impulses: linear x, y, z, angular rows 0..2, limits 0..1, motor, then the distance axis.
  cache: number[]
  // The world axes of the angular rows, for warm starting.
  axes: number[]
  reaction: Vec
  angle: number
  swing: number
  twist: number
  // Whether the bodies' poses have been captured.
  linked: boolean
}

const vec = (x: number, y: number, z: number): Vec => [x, y, z]

function rotate(m: Mat3, x: number, y: number, z: number, out: Vec): Vec {
  out[0] = m[0] * x + m[1] * y + m[2] * z
  out[1] = m[3] * x + m[4] * y + m[5] * z
  out[2] = m[6] * x + m[7] * y + m[8] * z
  return out
}

function unrotate(m: Mat3, x: number, y: number, z: number): Vec {
  return [m[0] * x + m[3] * y + m[6] * z, m[1] * x + m[4] * y + m[7] * z, m[2] * x + m[5] * y + m[8] * z]
}

const IDENTITY: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1]
const IQ: Q = [0, 0, 0, 1]

function rotOf(b: Body | undefined): Mat3 {
  return b === undefined ? IDENTITY : b.rot
}

function quatOfBody(b: Body | undefined): Q {
  return b === undefined ? IQ : b.q
}

// World position of an anchor.
function anchorWorld(b: Body | undefined, l: Vec, out: Vec): Vec {
  if (b === undefined) {
    out[0] = l[0]
    out[1] = l[1]
    out[2] = l[2]
    return out
  }
  rotate(b.rot, l[0], l[1], l[2], out)
  out[0] += b.cx
  out[1] += b.cy
  out[2] += b.cz
  return out
}

function localAnchor(b: Body | undefined, x: number, y: number, z: number): Vec {
  return b === undefined ? [x, y, z] : unrotate(b.rot, x - b.cx, y - b.cy, z - b.cz)
}

function originOf(b: Body | undefined): Vec {
  if (b === undefined) return [0, 0, 0]
  const e = b.entity.engine
  return [e.x, e.y, e.z]
}

// A point given in an entity's own frame from its origin, in the world.
function fromEntity(b: Body | undefined, p: Point3): Vec {
  if (b === undefined) return [p.x, p.y, p.z]
  const o = originOf(b)
  const w = rotate(b.rot, p.x, p.y, p.z, [0, 0, 0])
  return [o[0] + w[0], o[1] + w[1], o[2] + w[2]]
}

// A direction across a unit axis, the same for the same axis every time.
function across(x: number, y: number, z: number): Vec {
  const ax = Math.abs(x)
  const ay = Math.abs(y)
  const az = Math.abs(z)
  let hx = 0
  let hy = 0
  let hz = 0
  if (ax <= ay && ax <= az) hx = 1
  else if (ay <= az) hy = 1
  else hz = 1
  const cx = y * hz - z * hy
  const cy = z * hx - x * hz
  const cz = x * hy - y * hx
  const len = Math.sqrt(cx * cx + cy * cy + cz * cz)
  return [cx / len, cy / len, cz / len]
}

function normalize(v: Vec): Vec | undefined {
  const len = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])
  if (len < 1e-9) return undefined
  if (Number.isFinite(len)) return [v[0] / len, v[1] / len, v[2] / len]
  const most = Math.max(Math.abs(v[0]), Math.abs(v[1]), Math.abs(v[2]))
  if (!Number.isFinite(most)) return undefined
  const x = v[0] / most
  const y = v[1] / most
  const z = v[2] / most
  const scaled = Math.sqrt(x * x + y * y + z * z)
  return [x / scaled, y / scaled, z / scaled]
}

function mulQ(a: Q, b: Q): Q {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ]
}

function conjQ(a: Q): Q {
  return [0 - a[0], 0 - a[1], 0 - a[2], a[3]]
}

// The error of the current relative rotation from rest, in a's frame, as rel * conj(rest).
function relError(j: Joint): Q {
  const a = quatOfBody(j.a)
  const b = quatOfBody(j.b)
  const ax = 0 - a[0], ay = 0 - a[1], az = 0 - a[2], aw = a[3]
  const rx = aw * b[0] + ax * b[3] + ay * b[2] - az * b[1]
  const ry = aw * b[1] - ax * b[2] + ay * b[3] + az * b[0]
  const rz = aw * b[2] + ax * b[1] - ay * b[0] + az * b[3]
  const rw = aw * b[3] - ax * b[0] - ay * b[1] - az * b[2]
  const rest = j.rest
  const sx = 0 - rest[0], sy = 0 - rest[1], sz = 0 - rest[2], sw = rest[3]
  const x = rw * sx + rx * sw + ry * sz - rz * sy
  const y = rw * sy - rx * sz + ry * sw + rz * sx
  const z = rw * sz + rx * sy - ry * sx + rz * sw
  const w = rw * sw - rx * sx - ry * sy - rz * sz
  return w < 0 ? [0 - x, 0 - y, 0 - z, 0 - w] : [x, y, z, w]
}

// Takes the bodies' current poses as the joint's rest pose.
export function capture(j: Joint): void {
  const init = j.init
  const a = j.a
  const b = j.b
  const oa = originOf(a)
  const ob = b === undefined ? oa : originOf(b)
  const mid: Vec = b === undefined ? oa : [(oa[0] + ob[0]) * 0.5, (oa[1] + ob[1]) * 0.5, (oa[2] + ob[2]) * 0.5]
  const given = init.anchor === undefined ? undefined : vec(init.anchor.x, init.anchor.y, init.anchor.z)
  const fallbackA = given ?? (init.kind === 'distance' ? oa : mid)
  const fallbackB = given ?? (init.kind === 'distance' ? ob : mid)
  const wa = init.anchorA === undefined ? fallbackA : fromEntity(a, init.anchorA)
  const wb = init.anchorB === undefined ? fallbackB : fromEntity(b, init.anchorB)
  j.la = localAnchor(a, wa[0], wa[1], wa[2])
  j.lb = localAnchor(b, wb[0], wb[1], wb[2])
  j.rest = mulQ(conjQ(quatOfBody(a)), quatOfBody(b))
  if (init.kind === 'hinge' || init.kind === 'ball') {
    let axis: Vec | undefined
    if (init.axis !== undefined) axis = normalize([init.axis.x, init.axis.y, init.axis.z])
    else if (init.kind === 'hinge') axis = [0, 0, 1]
    else axis = normalize([ob[0] - oa[0], ob[1] - oa[1], ob[2] - oa[2]]) ?? normalize([wb[0] - wa[0], wb[1] - wa[1], wb[2] - wa[2]])
    if (axis === undefined) throw new GameError(`joint "${j.name}" has no axis; a and b share a place, so give it an axis`)
    j.axisA = unrotate(rotOf(a), axis[0], axis[1], axis[2])
    j.axisB = unrotate(rotOf(b), axis[0], axis[1], axis[2])
    const s = across(axis[0], axis[1], axis[2])
    j.sideA = unrotate(rotOf(a), s[0], s[1], s[2])
  }
  if (init.kind === 'distance') {
    const start = Math.sqrt((wa[0] - wb[0]) * (wa[0] - wb[0]) + (wa[1] - wb[1]) * (wa[1] - wb[1]) + (wa[2] - wb[2]) * (wa[2] - wb[2]))
    j.length = init.length ?? start
    j.min = init.min ?? (init.length === undefined && init.max !== undefined ? Math.min(start, init.max) : j.length)
    j.max = init.max ?? (init.length === undefined && init.min !== undefined ? Math.max(start, init.min) : j.length)
    if (j.min > j.max) [j.min, j.max] = [j.max, j.min]
  }
  j.cache.fill(0)
  j.reaction = [0, 0, 0]
  j.linked = true
  measure(j)
}

// Updates the hinge angle, or the ball's swing and twist.
export function measure(j: Joint): void {
  const init = j.init
  if (init.kind === 'hinge') {
    const e = relError(j)
    const [x, y, z] = j.axisA
    const along = e[0] * x + e[1] * y + e[2] * z
    j.angle = 2 * atan2(along, e[3])
    if (j.angle > Math.PI) j.angle -= 2 * Math.PI
    if (j.angle < -Math.PI) j.angle += 2 * Math.PI
    // The error is b's turn relative to a; the angle is a's turn relative to b.
    j.angle = 0 - j.angle
  } else if (init.kind === 'ball') {
    const e = relError(j)
    const [x, y, z] = j.axisA
    const along = e[0] * x + e[1] * y + e[2] * z
    const tlen = Math.sqrt(along * along + e[3] * e[3])
    j.twist = 0 - 2 * atan2(along, e[3])
    // Past a half turn of swing the twist is undefined, so it reads 0.
    if (tlen <= 1e-9) {
      j.twist = 0
      j.swing = Math.PI
      return
    }
    const twistQ: Q = [(x * along) / tlen, (y * along) / tlen, (z * along) / tlen, e[3] / tlen]
    const s = mulQ(e, conjQ(twistQ))
    j.swing = 2 * atan2(Math.sqrt(s[0] * s[0] + s[1] * s[1] + s[2] * s[2]), Math.abs(s[3]))
  }
}

export interface Prepared {
  readonly rA: Vec
  readonly rB: Vec
  readonly pA: Vec
  readonly pB: Vec
}

// World anchors and their offsets from each center of mass.
export function anchors(j: Joint, out?: Prepared): Prepared {
  const pA = anchorWorld(j.a, j.la, out === undefined ? [0, 0, 0] : out.pA)
  const pB = anchorWorld(j.b, j.lb, out === undefined ? [0, 0, 0] : out.pB)
  const rA: Vec = out === undefined ? [0, 0, 0] : out.rA
  const rB: Vec = out === undefined ? [0, 0, 0] : out.rB
  rA[0] = pA[0] - j.a.cx
  rA[1] = pA[1] - j.a.cy
  rA[2] = pA[2] - j.a.cz
  rB[0] = j.b === undefined ? 0 : pB[0] - j.b.cx
  rB[1] = j.b === undefined ? 0 : pB[1] - j.b.cy
  rB[2] = j.b === undefined ? 0 : pB[2] - j.b.cz
  return out ?? { rA, rB, pA, pB }
}

const va = [0, 0, 0]
const vb = [0, 0, 0]

function velocityA(j: Joint, r: Vec): number[] {
  return pointVelocity(j.a, r[0], r[1], r[2], va, j.a.kinematic)
}

function velocityB(j: Joint, r: Vec): number[] {
  if (j.b === undefined) {
    vb[0] = 0
    vb[1] = 0
    vb[2] = 0
    return vb
  }
  return pointVelocity(j.b, r[0], r[1], r[2], vb, j.b.kinematic)
}

function angularVelocity(b: Body | undefined, out: number[]): number[] {
  if (b === undefined) {
    out[0] = 0
    out[1] = 0
    out[2] = 0
    return out
  }
  out[0] = b.wx
  out[1] = b.wy
  out[2] = b.wz
  if (b.kinematic) {
    out[0] += b.kwx
    out[1] += b.kwy
    out[2] += b.kwz
  }
  return out
}

function impulsePair(j: Joint, rA: Vec, rB: Vec, jx: number, jy: number, jz: number): void {
  applyImpulse(j.a, jx, jy, jz, rA[0], rA[1], rA[2])
  if (j.b !== undefined) applyImpulse(j.b, 0 - jx, 0 - jy, 0 - jz, rB[0], rB[1], rB[2])
}

function angularPair(j: Joint, jx: number, jy: number, jz: number): void {
  applyAngular(j.a, jx, jy, jz)
  if (j.b !== undefined) applyAngular(j.b, 0 - jx, 0 - jy, 0 - jz)
}

// The 3×3 effective mass of the anchor pair, with locked linear axes left out.
function blockK(j: Joint, rA: Vec, rB: Vec, k: number[]): void {
  blockBody(j.a, rA, k)
  if (j.b !== undefined) blockBody(j.b, rB, k)
}

function blockBody(body: Body, r: Vec, k: number[]): void {
  k[0] += body.imx
  k[4] += body.imy
  k[8] += body.imz
  if (!body.turns) return
  const m = body.invI
  const x = r[0], y = r[1], z = r[2]
  for (let i = 0; i < 3; i++) {
    const ex = i === 0 ? 1 : 0
    const ey = i === 1 ? 1 : 0
    const ez = i === 2 ? 1 : 0
    // r × e
    const tx = y * ez - z * ey
    const ty = z * ex - x * ez
    const tz = x * ey - y * ex
    const ux = m[0] * tx + m[1] * ty + m[2] * tz
    const uy = m[3] * tx + m[4] * ty + m[5] * tz
    const uz = m[6] * tx + m[7] * ty + m[8] * tz
    // (I⁻¹ (r × e)) × r
    k[i] += uy * z - uz * y
    k[3 + i] += uz * x - ux * z
    k[6 + i] += ux * y - uy * x
  }
}

// Inverts the block on the axes that can move; axes that cannot move get no impulse.
function invertBlock(k: readonly number[], out: number[]): boolean {
  // Heavy bodies have very small inverse masses; scale such a block so its axes still count as free.
  const largest = Math.max(k[0], k[4], k[8])
  const factor = largest > 0 && largest < 1e-6 ? 1 / largest : 1
  if (factor !== 1) {
    if (!invertBlock(k.map((v) => v * factor), out)) return false
    for (let i = 0; i < 9; i++) out[i] *= factor
    return out.every((v) => Number.isFinite(v))
  }
  const free0 = k[0] > 1e-12
  const free1 = k[4] > 1e-12
  const free2 = k[8] > 1e-12
  let a = k[0], b = k[1], c = k[2]
  let d = k[3], e = k[4], f = k[5]
  let g = k[6], h = k[7], i = k[8]
  if (!free0) {
    a = 1
    b = c = d = g = 0
  }
  if (!free1) {
    e = 1
    b = d = f = h = 0
  }
  if (!free2) {
    i = 1
    c = f = g = h = 0
  }
  const c00 = e * i - f * h
  const c01 = f * g - d * i
  const c02 = d * h - e * g
  const det = a * c00 + b * c01 + c * c02
  const scale = Math.abs(a) + Math.abs(e) + Math.abs(i)
  if (!Number.isFinite(det) || Math.abs(det) < 1e-9 * scale * scale * scale || Math.abs(det) < 1e-18) return false
  const inv = 1 / det
  out[0] = c00 * inv
  out[1] = (c * h - b * i) * inv
  out[2] = (b * f - c * e) * inv
  out[3] = c01 * inv
  out[4] = (a * i - c * g) * inv
  out[5] = (c * d - a * f) * inv
  out[6] = c02 * inv
  out[7] = (b * g - a * h) * inv
  out[8] = (a * e - b * d) * inv
  if (!free0) {
    out[0] = out[1] = out[2] = 0
    out[3] = out[6] = 0
  }
  if (!free1) {
    out[3] = out[4] = out[5] = 0
    out[1] = out[7] = 0
  }
  if (!free2) {
    out[6] = out[7] = out[8] = 0
    out[2] = out[5] = 0
  }
  for (let t = 0; t < 9; t++) if (!Number.isFinite(out[t])) return false
  return true
}

interface Rows {
  readonly p: Prepared
  readonly invK: number[] | undefined
}

const K = [0, 0, 0, 0, 0, 0, 0, 0, 0]

export function prepare(j: Joint): Rows {
  const p = anchors(j)
  K.fill(0)
  blockK(j, p.rA, p.rB, K)
  const invK = [0, 0, 0, 0, 0, 0, 0, 0, 0]
  return { p, invK: invertBlock(K, invK) ? invK : undefined }
}

// A rigid distance joint of length zero holds its two anchors at one point, in every direction.
export function holdsPoint(j: Joint): boolean {
  return j.init.kind === 'distance' && j.min === 0 && j.max === 0 && (j.init.stiffness ?? 1) === 1
}

// Warm starts the joint's cached impulses.
export function warmStart(j: Joint, rows: Rows): void {
  const c = j.cache
  const { rA, rB } = rows.p
  if (j.init.kind === 'distance' && !holdsPoint(j)) {
    if (c[0] !== 0) impulsePair(j, rA, rB, c[0] * c[9], c[0] * c[10], c[0] * c[11])
  } else if (c[0] !== 0 || c[1] !== 0 || c[2] !== 0) impulsePair(j, rA, rB, c[0], c[1], c[2])
  const [ax, ay, az] = angularCache(j)
  if (ax !== 0 || ay !== 0 || az !== 0) angularPair(j, ax, ay, az)
}

// The cached angular rows, as a world vector, from the axes of the last solve.
function angularCache(j: Joint): Vec {
  const out: Vec = [0, 0, 0]
  for (let i = 0; i < 6; i++) {
    const v = j.cache[3 + i]
    if (v === 0) continue
    out[0] += v * j.axes[i * 3]
    out[1] += v * j.axes[i * 3 + 1]
    out[2] += v * j.axes[i * 3 + 2]
  }
  return out
}

// Solves one angular row: changes the relative angular velocity of a over b by -c * λ, clamped to [lo, hi].
function angularRow(j: Joint, slot: number, nx: number, ny: number, nz: number, bias: number, lo: number, hi: number): void {
  const k = angularEffective(j.a, nx, ny, nz) + (j.b === undefined ? 0 : angularEffective(j.b, nx, ny, nz))
  const index = 3 + slot
  j.axes[slot * 3] = nx
  j.axes[slot * 3 + 1] = ny
  j.axes[slot * 3 + 2] = nz
  if (!(k > 0)) {
    j.cache[index] = 0
    return
  }
  const wa = angularVelocity(j.a, va)
  const wb = angularVelocity(j.b, vb)
  const c = (wa[0] - wb[0]) * nx + (wa[1] - wb[1]) * ny + (wa[2] - wb[2]) * nz
  const old = j.cache[index]
  let lambda = 0 - (c + bias) / k
  const next = Math.min(hi, Math.max(lo, old + lambda))
  lambda = next - old
  j.cache[index] = next
  angularPair(j, nx * lambda, ny * lambda, nz * lambda)
}

// One pass of the joint's velocity rows.
export function solveVelocity(j: Joint, rows: Rows, dt: number): void {
  const init = j.init
  const { rA, rB, pA, pB } = rows.p
  const inf = Number.POSITIVE_INFINITY
  if (init.kind === 'distance' && !holdsPoint(j)) {
    const d = vec(pA[0] - pB[0], pA[1] - pB[1], pA[2] - pB[2])
    const len = Math.sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2])
    const n = len > 1e-9 ? vec(d[0] / len, d[1] / len, d[2] / len) : vec(1, 0, 0)
    const k = effective(j.a, n[0], n[1], n[2], rA[0], rA[1], rA[2]) + (j.b === undefined ? 0 : effective(j.b, n[0], n[1], n[2], rB[0], rB[1], rB[2]))
    if (!(k > 0)) return
    const a = velocityA(j, rA)
    const b = velocityB(j, rB)
    const c = (a[0] - b[0]) * n[0] + (a[1] - b[1]) * n[1] + (a[2] - b[2]) * n[2]
    // Slack: the length may grow up to max and shrink down to min within this step.
    const toMax = Math.max(0, j.max - len) / dt
    const toMin = Math.max(0, len - j.min) / dt
    const soft = init.stiffness ?? 1
    const old = j.cache[0]
    let next = old
    // A soft joint is a damped spring: gamma and bias are fixed for the substep, so more iterations settle on the same impulse.
    let gamma = 0
    let bias = 0
    if (soft < 1) {
      const omega = 2 * Math.PI * 8 * soft * soft + 2 * Math.PI * 0.5 * soft
      const mass = 1 / k
      const spring = mass * omega * omega
      const damper = 2 * 0.7 * mass * omega
      gamma = omega > 0 ? 1 / (dt * (damper + dt * spring)) : 0
      const err = len > j.max ? len - j.max : len < j.min ? len - j.min : 0
      bias = err * dt * spring * gamma
    }
    const kk = k + gamma
    const pull = 0 - (c + bias + gamma * old) / kk
    if (soft <= 0) next = 0
    else if (len >= j.max && len <= j.min) next = old + pull
    else if (len >= j.max) next = Math.min(0, old + pull)
    else if (len <= j.min) next = Math.max(0, old + pull)
    else if (c > toMax) next = Math.min(0, old + (toMax - c) / k)
    else if (c < 0 - toMin) next = Math.max(0, old + (0 - toMin - c) / k)
    else next = 0
    const lambda = next - old
    j.cache[0] = next
    j.cache[9] = n[0]
    j.cache[10] = n[1]
    j.cache[11] = n[2]
    impulsePair(j, rA, rB, n[0] * lambda, n[1] * lambda, n[2] * lambda)
    return
  }

  // Angular rows first.
  if (init.kind === 'fixed') {
    angularRow(j, 0, 1, 0, 0, 0, 0 - inf, inf)
    angularRow(j, 1, 0, 1, 0, 0, 0 - inf, inf)
    angularRow(j, 2, 0, 0, 1, 0, 0 - inf, inf)
  } else if (init.kind === 'hinge') {
    const ax = rotate(rotOf(j.a), j.axisA[0], j.axisA[1], j.axisA[2], [0, 0, 0])
    const s = rotate(rotOf(j.a), j.sideA[0], j.sideA[1], j.sideA[2], [0, 0, 0])
    const t: Vec = [ax[1] * s[2] - ax[2] * s[1], ax[2] * s[0] - ax[0] * s[2], ax[0] * s[1] - ax[1] * s[0]]
    angularRow(j, 0, s[0], s[1], s[2], 0, 0 - inf, inf)
    angularRow(j, 1, t[0], t[1], t[2], 0, 0 - inf, inf)
    if (init.limit !== undefined) {
      const angle = j.angle
      const [lo, hi] = init.limit
      // Limits hold a's turn about the axis relative to b within [lo, hi].
      limitRow(j, 3, ax, angle, lo, hi, dt)
    } else {
      j.cache[6] = 0
    }
    if (init.motor !== undefined || j.motorTorque > 0) {
      const most = Math.max(0, j.motorTorque) * dt
      // The motor drives a's turn relative to b.
      motorRow(j, ax, j.motorSpeed, most)
    }
  } else if (init.kind === 'ball') {
    const axA = rotate(rotOf(j.a), j.axisA[0], j.axisA[1], j.axisA[2], [0, 0, 0])
    const axB = rotate(rotOf(j.b), j.axisB[0], j.axisB[1], j.axisB[2], [0, 0, 0])
    if (init.swing !== undefined) {
      // The swing row stops a's axis turning further from b's.
      let nx = axB[1] * axA[2] - axB[2] * axA[1]
      let ny = axB[2] * axA[0] - axB[0] * axA[2]
      let nz = axB[0] * axA[1] - axB[1] * axA[0]
      const len = Math.sqrt(nx * nx + ny * ny + nz * nz)
      if (len > 1e-9) {
        nx /= len
        ny /= len
        nz /= len
        limitRow(j, 3, [nx, ny, nz], j.swing, 0 - inf, init.swing, dt)
      } else {
        j.cache[6] = 0
      }
    }
    if (init.twist !== undefined && j.swing < Math.PI - 1e-3) {
      const mid = normalize([axA[0] + axB[0], axA[1] + axB[1], axA[2] + axB[2]]) ?? axA
      limitRow(j, 4, mid, j.twist, init.twist[0], init.twist[1], dt)
    } else {
      j.cache[7] = 0
    }
  }

  // The point row.
  const a = velocityA(j, rA)
  const b = velocityB(j, rB)
  const cx = a[0] - b[0]
  const cy = a[1] - b[1]
  const cz = a[2] - b[2]
  const c = j.cache
  if (rows.invK !== undefined) {
    const m = rows.invK
    const jx = 0 - (m[0] * cx + m[1] * cy + m[2] * cz)
    const jy = 0 - (m[3] * cx + m[4] * cy + m[5] * cz)
    const jz = 0 - (m[6] * cx + m[7] * cy + m[8] * cz)
    if (Number.isFinite(jx + jy + jz)) {
      c[0] += jx
      c[1] += jy
      c[2] += jz
      impulsePair(j, rA, rB, jx, jy, jz)
    }
    return
  }
  for (let axis = 0; axis < 3; axis++) {
    const n = AXES[axis]
    const k = effective(j.a, n[0], n[1], n[2], rA[0], rA[1], rA[2]) + (j.b === undefined ? 0 : effective(j.b, n[0], n[1], n[2], rB[0], rB[1], rB[2]))
    if (!(k > 0)) continue
    const u = velocityA(j, rA)
    const w = velocityB(j, rB)
    const d = (u[0] - w[0]) * n[0] + (u[1] - w[1]) * n[1] + (u[2] - w[2]) * n[2]
    const lambda = 0 - d / k
    c[axis] += lambda
    impulsePair(j, rA, rB, n[0] * lambda, n[1] * lambda, n[2] * lambda)
  }
}

// A limit on a's turn about an axis relative to b: pushes back when the turn would pass lo or hi this step.
function limitRow(j: Joint, slot: number, n: Vec, value: number, lo: number, hi: number, dt: number): void {
  const k = angularEffective(j.a, n[0], n[1], n[2]) + (j.b === undefined ? 0 : angularEffective(j.b, n[0], n[1], n[2]))
  j.axes[slot * 3] = n[0]
  j.axes[slot * 3 + 1] = n[1]
  j.axes[slot * 3 + 2] = n[2]
  const index = 3 + slot
  if (!(k > 0)) {
    j.cache[index] = 0
    return
  }
  const wa = angularVelocity(j.a, va)
  const wb = angularVelocity(j.b, vb)
  const c = (wa[0] - wb[0]) * n[0] + (wa[1] - wb[1]) * n[1] + (wa[2] - wb[2]) * n[2]
  const old = j.cache[index]
  // The turn the bodies may still make this step before reaching each limit.
  const toHi = Math.max(0, hi - value) / dt
  const toLo = Math.max(0, value - lo) / dt
  let next = old
  if (value >= hi) {
    next = Math.min(0, old + (0 - c) / k)
  } else if (value <= lo) {
    next = Math.max(0, old + (0 - c) / k)
  } else if (c > toHi) {
    next = Math.min(0, old + (toHi - c) / k)
  } else if (c < 0 - toLo) {
    next = Math.max(0, old + (0 - toLo - c) / k)
  } else {
    // Within the range, let go.
    next = 0
  }
  j.cache[index] = next
  const lambda = next - old
  angularPair(j, n[0] * lambda, n[1] * lambda, n[2] * lambda)
}

function motorRow(j: Joint, n: Vec, speed: number, most: number): void {
  const k = angularEffective(j.a, n[0], n[1], n[2]) + (j.b === undefined ? 0 : angularEffective(j.b, n[0], n[1], n[2]))
  j.axes[15] = n[0]
  j.axes[16] = n[1]
  j.axes[17] = n[2]
  if (!(k > 0) || most <= 0) {
    j.cache[8] = 0
    return
  }
  const wa = angularVelocity(j.a, va)
  const wb = angularVelocity(j.b, vb)
  const c = (wa[0] - wb[0]) * n[0] + (wa[1] - wb[1]) * n[1] + (wa[2] - wb[2]) * n[2]
  const old = j.cache[8]
  const next = Math.min(most, Math.max(0 - most, old + (speed - c) / k))
  j.cache[8] = next
  const lambda = next - old
  angularPair(j, n[0] * lambda, n[1] * lambda, n[2] * lambda)
}

// Moves positions so that an impulse's effect lands on poses: dx = J * invMass, turn = I⁻¹ (r × J).
export function moveBy(b: Body | undefined, jx: number, jy: number, jz: number, r: Vec, turn: (b: Body, x: number, y: number, z: number) => void): void {
  if (b === undefined || !b.dynamic) return
  b.cx += jx * b.imx
  b.cy += jy * b.imy
  b.cz += jz * b.imz
  if (!b.turns) return
  const tx = r[1] * jz - r[2] * jy
  const ty = r[2] * jx - r[0] * jz
  const tz = r[0] * jy - r[1] * jx
  const m = b.invI
  turn(b, m[0] * tx + m[1] * ty + m[2] * tz, m[3] * tx + m[4] * ty + m[5] * tz, m[6] * tx + m[7] * ty + m[8] * tz)
}

function turnBy(b: Body | undefined, jx: number, jy: number, jz: number, turn: (b: Body, x: number, y: number, z: number) => void): void {
  if (b === undefined || !b.dynamic || !b.turns) return
  const m = b.invI
  turn(b, m[0] * jx + m[1] * jy + m[2] * jz, m[3] * jx + m[4] * jy + m[5] * jz, m[6] * jx + m[7] * jy + m[8] * jz)
}

const positionA: Vec = [0, 0, 0]
const positionB: Vec = [0, 0, 0]
const positionS: Vec = [0, 0, 0]
const positionT: Vec = [0, 0, 0]
const positionInverse = [0, 0, 0, 0, 0, 0, 0, 0, 0]
const positionAnchors: Prepared = { rA: [0, 0, 0], rB: [0, 0, 0], pA: [0, 0, 0], pB: [0, 0, 0] }
const AXES: readonly Vec[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]

function clampPositionAngle(v: number): number {
  return Math.max(-0.5, Math.min(0.5, v))
}

// One pass of the joint's position rows, pushing poses straight back toward the joint's hold.
export function solvePosition(j: Joint, bias: number, maxMove: number, turn: (b: Body, x: number, y: number, z: number) => void): void {
  const init = j.init
  measure(j)
  // Angular first.
  if (init.kind === 'fixed') {
    const e = relError(j)
    // Error of b relative to a in a's frame; turn a toward b.
    const w = rotate(rotOf(j.a), 2 * e[0], 2 * e[1], 2 * e[2], positionA)
    for (let axis = 0; axis < 3; axis++) {
      const n = AXES[axis]
      const err = clampPositionAngle(w[0] * n[0] + w[1] * n[1] + w[2] * n[2]) * bias
      const k = angularEffective(j.a, n[0], n[1], n[2]) + (j.b === undefined ? 0 : angularEffective(j.b, n[0], n[1], n[2]))
      if (!(k > 0) || err === 0) continue
      const lambda = err / k
      turnBy(j.a, n[0] * lambda, n[1] * lambda, n[2] * lambda, turn)
      turnBy(j.b, 0 - n[0] * lambda, 0 - n[1] * lambda, 0 - n[2] * lambda, turn)
    }
  } else if (init.kind === 'hinge') {
    const axA = rotate(rotOf(j.a), j.axisA[0], j.axisA[1], j.axisA[2], positionA)
    const axB = rotate(rotOf(j.b), j.axisB[0], j.axisB[1], j.axisB[2], positionB)
    const s = rotate(rotOf(j.a), j.sideA[0], j.sideA[1], j.sideA[2], positionS)
    const t = positionT
    t[0] = axA[1] * s[2] - axA[2] * s[1]
    t[1] = axA[2] * s[0] - axA[0] * s[2]
    t[2] = axA[0] * s[1] - axA[1] * s[0]
    // b's axis off a's, as a turn of a toward it.
    const ex = axA[1] * axB[2] - axA[2] * axB[1]
    const ey = axA[2] * axB[0] - axA[0] * axB[2]
    const ez = axA[0] * axB[1] - axA[1] * axB[0]
    for (let axis = 0; axis < 2; axis++) {
      const n = axis === 0 ? s : t
      const err = clampPositionAngle(ex * n[0] + ey * n[1] + ez * n[2]) * bias
      const k = angularEffective(j.a, n[0], n[1], n[2]) + (j.b === undefined ? 0 : angularEffective(j.b, n[0], n[1], n[2]))
      if (!(k > 0) || err === 0) continue
      const lambda = err / k
      turnBy(j.a, n[0] * lambda, n[1] * lambda, n[2] * lambda, turn)
      turnBy(j.b, 0 - n[0] * lambda, 0 - n[1] * lambda, 0 - n[2] * lambda, turn)
    }
    if (init.limit !== undefined) {
      const [lo, hi] = init.limit
      const over = j.angle > hi ? hi - j.angle : j.angle < lo ? lo - j.angle : 0
      if (over !== 0) positionTurn(j, axA, clampPositionAngle(over) * bias, turn)
    }
  } else if (init.kind === 'ball') {
    const axA = rotate(rotOf(j.a), j.axisA[0], j.axisA[1], j.axisA[2], positionA)
    const axB = rotate(rotOf(j.b), j.axisB[0], j.axisB[1], j.axisB[2], positionB)
    if (init.swing !== undefined && j.swing > init.swing) {
      const n = normalize([axB[1] * axA[2] - axB[2] * axA[1], axB[2] * axA[0] - axB[0] * axA[2], axB[0] * axA[1] - axB[1] * axA[0]])
      if (n !== undefined) positionTurn(j, n, clampPositionAngle(init.swing - j.swing) * bias, turn)
    }
    if (init.twist !== undefined && j.swing < Math.PI - 1e-3) {
      const over = j.twist > init.twist[1] ? init.twist[1] - j.twist : j.twist < init.twist[0] ? init.twist[0] - j.twist : 0
      const mid = normalize([axA[0] + axB[0], axA[1] + axB[1], axA[2] + axB[2]])
      if (over !== 0 && mid !== undefined) positionTurn(j, mid, clampPositionAngle(over) * bias, turn)
    }
  }

  const { rA, rB, pA, pB } = anchors(j, positionAnchors)
  let ex = pA[0] - pB[0]
  let ey = pA[1] - pB[1]
  let ez = pA[2] - pB[2]
  if (init.kind === 'distance' && !holdsPoint(j)) {
    const len = Math.sqrt(ex * ex + ey * ey + ez * ez)
    const n = len > 1e-9 ? vec(ex / len, ey / len, ez / len) : vec(1, 0, 0)
    const err = len > j.max ? j.max - len : len < j.min ? j.min - len : 0
    if (err === 0 || (init.stiffness ?? 1) < 1) return
    const soft = bias
    const c = Math.max(0 - maxMove, Math.min(maxMove, err * soft))
    const k = effective(j.a, n[0], n[1], n[2], rA[0], rA[1], rA[2]) + (j.b === undefined ? 0 : effective(j.b, n[0], n[1], n[2], rB[0], rB[1], rB[2]))
    if (!(k > 0)) return
    const lambda = c / k
    moveBy(j.a, n[0] * lambda, n[1] * lambda, n[2] * lambda, rA, turn)
    moveBy(j.b, 0 - n[0] * lambda, 0 - n[1] * lambda, 0 - n[2] * lambda, rB, turn)
    return
  }
  ex = 0 - ex
  ey = 0 - ey
  ez = 0 - ez
  const len = Math.sqrt(ex * ex + ey * ey + ez * ez)
  const scale = len * bias > maxMove ? maxMove / len : bias
  ex *= scale
  ey *= scale
  ez *= scale
  K.fill(0)
  blockK(j, rA, rB, K)
  const invK = positionInverse
  if (invertBlock(K, invK)) {
    const jx = invK[0] * ex + invK[1] * ey + invK[2] * ez
    const jy = invK[3] * ex + invK[4] * ey + invK[5] * ez
    const jz = invK[6] * ex + invK[7] * ey + invK[8] * ez
    if (!Number.isFinite(jx + jy + jz)) return
    moveBy(j.a, jx, jy, jz, rA, turn)
    moveBy(j.b, 0 - jx, 0 - jy, 0 - jz, rB, turn)
    return
  }
  for (let axis = 0; axis < 3; axis++) {
    const n = AXES[axis]
    const err = ex * n[0] + ey * n[1] + ez * n[2]
    const k = effective(j.a, n[0], n[1], n[2], rA[0], rA[1], rA[2]) + (j.b === undefined ? 0 : effective(j.b, n[0], n[1], n[2], rB[0], rB[1], rB[2]))
    if (!(k > 0)) continue
    const lambda = err / k
    moveBy(j.a, n[0] * lambda, n[1] * lambda, n[2] * lambda, rA, turn)
    moveBy(j.b, 0 - n[0] * lambda, 0 - n[1] * lambda, 0 - n[2] * lambda, rB, turn)
  }
}

function positionTurn(j: Joint, n: Vec, err: number, turn: (b: Body, x: number, y: number, z: number) => void): void {
  const k = angularEffective(j.a, n[0], n[1], n[2]) + (j.b === undefined ? 0 : angularEffective(j.b, n[0], n[1], n[2]))
  if (!(k > 0) || err === 0) return
  const lambda = err / k
  turnBy(j.a, n[0] * lambda, n[1] * lambda, n[2] * lambda, turn)
  turnBy(j.b, 0 - n[0] * lambda, 0 - n[1] * lambda, 0 - n[2] * lambda, turn)
}

// The problem with a joint's declaration, or undefined.
export function jointProblem(name: string, value: unknown): string | undefined {
  const where = `joint "${name}"`
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return `${where} must be an object, got ${show(value)}`
  const v = value as Record<string, unknown>
  const kinds: readonly JointKind[] = ['fixed', 'hinge', 'ball', 'distance']
  if (typeof v.kind !== 'string' || !kinds.some((k) => k === v.kind)) return `${where}: kind must be "fixed", "hinge", "ball", or "distance", got ${show(v.kind)}`
  if (typeof v.a !== 'string') return `${where}: a must be an entity name, got ${show(v.a)}`
  if (v.b !== undefined && typeof v.b !== 'string') return `${where}: b must be an entity name, got ${show(v.b)}`
  if (v.a === v.b) return `${where}: a and b are both "${v.a}"`
  const vec3 = (field: string): string | undefined => {
    const p = v[field]
    if (p === undefined) return undefined
    if (typeof p !== 'object' || p === null) return `${where}: ${field} must be { x, y, z }, got ${show(p)}`
    const q = p as Record<string, unknown>
    for (const k of ['x', 'y', 'z']) if (typeof q[k] !== 'number' || !Number.isFinite(q[k])) return `${where}: ${field} must be { x, y, z } of finite numbers, got ${show(p)}`
    return undefined
  }
  for (const field of ['anchor', 'anchorA', 'anchorB', 'axis']) {
    const p = vec3(field)
    if (p !== undefined) return p
  }
  if (v.axis !== undefined) {
    const q = v.axis as Point3
    if (q.x * q.x + q.y * q.y + q.z * q.z < 1e-18) return `${where}: axis must have a length`
  }
  for (const field of ['collide', 'enabled']) {
    if (v[field] !== undefined && typeof v[field] !== 'boolean') return `${where}: ${field} must be true or false, got ${show(v[field])}`
  }
  const range = (field: string): string | undefined => {
    const r = v[field]
    if (r === undefined) return undefined
    if (!Array.isArray(r) || r.length !== 2 || !r.every((n) => typeof n === 'number' && Number.isFinite(n))) return `${where}: ${field} must be [min, max] of finite numbers, got ${show(r)}`
    if (r[0] > r[1]) return `${where}: ${field} has min ${r[0]} above max ${r[1]}`
    return undefined
  }
  for (const field of ['limit', 'twist']) {
    const p = range(field)
    if (p !== undefined) return p
  }
  if (v.swing !== undefined && (typeof v.swing !== 'number' || !Number.isFinite(v.swing) || v.swing < 0 || v.swing > Math.PI)) {
    return `${where}: swing must be from 0 to π, got ${show(v.swing)}`
  }
  if (v.motor !== undefined) {
    const m = v.motor
    if (typeof m !== 'object' || m === null) return `${where}: motor must be { speed, maxTorque }, got ${show(m)}`
    const q = m as Record<string, unknown>
    if (typeof q.speed !== 'number' || !Number.isFinite(q.speed) || typeof q.maxTorque !== 'number' || !Number.isFinite(q.maxTorque) || q.maxTorque < 0) {
      return `${where}: motor must be { speed, maxTorque } of finite numbers with maxTorque 0 or more, got ${show(m)}`
    }
  }
  for (const field of ['length', 'min', 'max']) {
    const n = v[field]
    if (n !== undefined && (typeof n !== 'number' || !Number.isFinite(n) || n < 0)) return `${where}: ${field} must be 0 or more, got ${show(n)}`
  }
  if (typeof v.min === 'number' && typeof v.max === 'number' && v.min > v.max) return `${where}: min ${v.min} is above max ${v.max}`
  if (v.stiffness !== undefined && (typeof v.stiffness !== 'number' || !Number.isFinite(v.stiffness) || v.stiffness < 0 || v.stiffness > 1)) {
    return `${where}: stiffness must be from 0 to 1, got ${show(v.stiffness)}`
  }
  return undefined
}

export function newJoint<B extends Body>(name: string, init: JointInit, a: B, b: B | undefined): Joint<B> {
  return {
    name,
    init,
    a,
    b,
    enabled: init.enabled ?? true,
    motorSpeed: init.kind === 'hinge' ? (init.motor?.speed ?? 0) : 0,
    motorTorque: init.kind === 'hinge' ? (init.motor?.maxTorque ?? 0) : 0,
    la: [0, 0, 0],
    lb: [0, 0, 0],
    axisA: [0, 0, 1],
    axisB: [0, 0, 1],
    rest: [0, 0, 0, 1],
    sideA: [1, 0, 0],
    length: 0,
    min: 0,
    max: 0,
    cache: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    axes: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    reaction: [0, 0, 0],
    angle: 0,
    swing: 0,
    twist: 0,
    linked: false,
  }
}
