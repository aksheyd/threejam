// Deterministic 3D rigid body physics, collision detection, raycasting, sweep, slide, and screen picking.
import { applyImpulse, effective, mulM3, pointVelocity, worldInertia, type Body } from './body.ts'
import { eyeOf, isOpen, storedOf, type Stored, cameraOf } from './entities.ts'
import { MAX_JOINTS, capture, jointProblem, measure, moveBy, newJoint, prepare, solvePosition, solveVelocity, warmStart, type Joint, holdsPoint } from './joints.ts'
import { manifoldOf, type ContactPoint, type Manifold as ManifoldShape } from './manifold.ts'
import { asin, atan2, cos, sin } from './math.ts'
import { GameError, UsageError, show } from './errors.ts'
import type { Models } from './glb.ts'
import { convexGap, convexHit, type Aabb, type BoxShape, type CapsuleShape, type CylinderShape, type SphereShape, type WorldShape } from './gjk.ts'
import { matrixOf, matrixOfQuat, quatOf, ray, type Mat3 } from './space.ts'
import type {
  ContactEvent,
  EntityRef,
  Eye,
  JointState,
  JointStates,
  Joints,
  OverlapHit,
  PickOptions,
  Point,
  Point3,
  QueryOptions,
  QueryShape,
  RaycastHit,
  RaycastOptions,
  SlideOptions,
  SlideResult,
  SweepHit,
  TriggerEvent,
} from './types.ts'

const SOLVER_ITERATIONS = 6
const PENETRATION_SLOP = 0.0002
const GROUND_THRESHOLD = 0.6
const BOUNCE_THRESHOLD = 0.5
const EPSILON = 1e-9

const ZERO3: Point3 = Object.freeze({ x: 0, y: 0, z: 0 })
const pt = (x: number, y: number, z: number): Point3 => Object.freeze({ x, y, z })

interface Manifold {
  readonly nx: number
  readonly ny: number
  readonly nz: number
  readonly px: number
  readonly py: number
  readonly pz: number
  readonly depth: number
}

interface RayHitLocal {
  readonly distance: number
  readonly nx: number
  readonly ny: number
  readonly nz: number
}

interface BodySnapshot {
  readonly entity: Stored
  readonly shape: WorldShape
}

const RIGID_ITERATIONS = 12
const POSITION_PASSES = 16
const POSITION_BIAS = 0.8
const MAX_CORRECTION = 0.2
const MAX_SPIN = 50
const KINEMATIC_SPEED = 50
const KINEMATIC_SPIN = 20
const SLEEP_SPEED = 0.02
const SLEEP_SPIN = 0.05
const SLEEP_TICKS = 30
const TAU = 2 * Math.PI

type Vec3 = [number, number, number]
type WarmCache = Map<number, number[]>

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

interface BodyState extends Body {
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

function newBody(entity: Stored): BodyState {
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

interface SolvePoint {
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

interface Pair {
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
function inverseInertia(s: WorldShape, m: number): [number, number, number] {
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
function ratesToWorld(e: { readonly yaw: number; readonly pitch: number; readonly vYaw: number; readonly vPitch: number; readonly vAngle: number }): Vec3 {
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
function worldToRates(e: { readonly yaw: number; readonly pitch: number }, wx: number, wy: number, wz: number): Vec3 {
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
function physicsTurn(m: Mat3, prev: { readonly yaw: number; readonly pitch: number; readonly angle: number }): { readonly yaw: number; readonly pitch: number; readonly angle: number } {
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
function eulerBasis(yaw: number, pitch: number, locked: readonly boolean[]): [number[], number[], boolean[]] {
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

function tangents(nx: number, ny: number, nz: number): [Vec3, Vec3] {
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

function toLocal(m: Mat3, v: Vec3): Vec3 {
  return [m[0] * v[0] + m[3] * v[1] + m[6] * v[2], m[1] * v[0] + m[4] * v[1] + m[7] * v[2], m[2] * v[0] + m[5] * v[1] + m[8] * v[2]]
}

function toWorld(m: Mat3, v: Vec3): Vec3 {
  return [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]]
}

function deepest(m: ManifoldShape): ContactPoint {
  let best = m.points[0]
  for (const p of m.points) if (p.depth > best.depth) best = p
  return best
}

function warmContacts(p: Pair): void {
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

function solveContactVelocity(p: Pair, friction: boolean): void {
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

interface ContactGeometry {
  readonly nx: number
  readonly ny: number
  readonly nz: number
  readonly depth: number
}

// The normal points from B to A.
function markGround(a: Stored, b: Stored, ny: number): void {
  if (a.engine.rigidbody === 'dynamic' && ny > GROUND_THRESHOLD) {
    a.engine.grounded = true
    a.engine.groundedOn = b.name
  }
  if (b.engine.rigidbody === 'dynamic' && -ny > GROUND_THRESHOLD) {
    b.engine.grounded = true
    b.engine.groundedOn = a.name
  }
}

function integrateVelocity(entity: Stored, motion: { vx: number; vy: number; vz: number }, g: Point3, force: readonly [number, number, number] | undefined, invMass: number, h: number, lx: boolean, ly: boolean, lz: boolean): void {
  const e = entity.engine
  const ax = g.x * e.gravityScale + (force ? force[0] * invMass : 0)
  const ay = g.y * e.gravityScale + (force ? force[1] * invMass : 0)
  const az = g.z * e.gravityScale + (force ? force[2] * invMass : 0)
  if (lx) motion.vx = 0
  else motion.vx += ax * h
  if (ly) motion.vy = 0
  else motion.vy += ay * h
  if (lz) motion.vz = 0
  else motion.vz += az * h
  if (e.linearDrag > 0) {
    const damp = 1 / (1 + e.linearDrag * h)
    motion.vx *= damp
    motion.vy *= damp
    motion.vz *= damp
  }
}

function applyLinearImpulse(a: Stored, b: Stored, ix: number, iy: number, iz: number, invA: number, invB: number): void {
  const ea = a.engine
  const eb = b.engine
  if (ea.rigidbody === 'dynamic') {
    if (!ea.lockPositionX) ea.vx += ix * invA
    if (!ea.lockPositionY) ea.vy += iy * invA
    if (!ea.lockPositionZ) ea.vz += iz * invA
  }
  if (eb.rigidbody === 'dynamic') {
    if (!eb.lockPositionX) eb.vx -= ix * invB
    if (!eb.lockPositionY) eb.vy -= iy * invB
    if (!eb.lockPositionZ) eb.vz -= iz * invB
  }
}

export class PhysicsWorld {
  readonly #all: readonly Stored[]
  readonly #byName: ReadonlyMap<string, Stored>
  readonly #models: Models | undefined
  readonly #gravity: Point3
  readonly #forces = new Map<Stored, [number, number, number]>()
  readonly #prevKinematic = new Map<Stored, [number, number, number]>()
  #prevContacts = new Map<string, { readonly a: string; readonly b: string }>()
  #prevTriggers = new Map<string, { readonly trigger: string; readonly other: string }>()
  #contacts: readonly ContactEvent[] = Object.freeze([])
  #triggers: readonly TriggerEvent[] = Object.freeze([])
  readonly #hasPhysics: boolean

  readonly #bodies = new Map<Stored, BodyState>()
  #linearBroadSkip = 0
  readonly #broad: BroadPhase = { order: [], starts: [], ends: [], fixed: [], pairs: [] }
  readonly #warm = new Map<string, WarmCache>()
  #slept = new Map<string, ContactEvent>()
  readonly #torques = new Map<Stored, [number, number, number]>()
  readonly #queuedLives = new Map<Stored, number>()
  readonly #jointList: Joint<BodyState>[]
  readonly #jointStates: JointStates
  readonly #jointBias: number
  #linked = false
  #missing: string | undefined
  #excluded = new Set<string>()

  constructor(all: readonly Stored[], byName: ReadonlyMap<string, Stored>, gravity: Point3, models: Models | undefined, joints?: Joints, jointBias = 0.2) {
    this.#all = all
    this.#byName = byName
    this.#gravity = gravity
    this.#models = models
    this.#hasPhysics = all.some((entity) => entity.owner === undefined && entity.hasPhysics)
    this.#jointBias = jointBias
    this.#jointList = []
    const states: { [name: string]: JointState } = {}
    if (joints !== undefined) {
      const names = Object.keys(joints)
      if (names.length > MAX_JOINTS) throw new GameError(`a game has at most ${MAX_JOINTS} joints, and this one has ${names.length}`)
      for (const name of names) {
        const init = joints[name]
        const problem = jointProblem(name, init)
        if (problem !== undefined) throw new GameError(problem)
        const a = this.#jointBody(name, init.a)
        const b = init.b === undefined ? undefined : this.#jointBody(name, init.b)
        const joint = newJoint(name, init, this.#bodyOf(a), b === undefined ? undefined : this.#bodyOf(b))
        this.#jointList.push(joint)
        Object.defineProperty(states, name, { value: this.#jointState(joint), enumerable: true })
      }
    }
    this.#jointStates = Object.freeze(states)
  }

  get contacts(): readonly ContactEvent[] {
    return this.#contacts
  }

  get triggers(): readonly TriggerEvent[] {
    return this.#triggers
  }

  get joints(): JointStates {
    return this.#jointStates
  }

  // Fails when a model's bounds are needed and none could be read.
  modelsMissing(message: string): void {
    this.#missing = message
  }

  #checkModels(pickAll: boolean): void {
    const message = this.#missing
    if (message === undefined) return
    for (const entity of this.#all) {
      if (entity.owner !== undefined || entity.kind !== 'model' || !entity.engine.visible) continue
      const e = entity.engine
      const reads = entity.hasPhysics && e.collider !== 'none' && e.colliderSize === null
      if (reads || (pickAll && e.colliderSize === null)) throw new UsageError(message)
    }
  }

  #jointBody(joint: string, name: string): Stored {
    const entity = this.#byName.get(name)
    if (entity === undefined) throw new GameError(`joint "${joint}": no entity "${name}"`)
    if (entity.owner !== undefined) throw new GameError(`joint "${joint}": "${name}" is a part; join the entity it belongs to`)
    if (entity.kind === 'camera' || entity.kind === 'light' || entity.kind === 'text') throw new GameError(`joint "${joint}": "${name}" is a ${entity.kind}, which can't be joined`)
    if (!entity.hasPhysics) throw new GameError(`joint "${joint}": entity "${name}" has no rigidbody or collider`)
    return entity
  }

  #bodyOf(entity: Stored): BodyState {
    let body = this.#bodies.get(entity)
    if (body === undefined) {
      body = newBody(entity)
      this.#bodies.set(entity, body)
    }
    return body
  }

  // Takes the bodies' poses as each joint's rest pose, once start has run.
  link(): void {
    if (this.#linked) return
    this.#linked = true
    for (const joint of this.#jointList) this.#syncJoint(joint)
    for (const joint of this.#jointList) capture(joint)
  }

  #syncJoint(joint: Joint<BodyState>): void {
    this.#sync(joint.a, true)
    if (joint.b !== undefined) this.#sync(joint.b, true)
  }

  #jointState(joint: Joint<BodyState>): JointState {
    const world = this
    const check = (what: string) => {
      if (!isOpen(joint.a.entity)) throw new GameError(`joint "${joint.name}" is read-only here; only start and update change ${what}`)
    }
    const number = (value: unknown, what: string): number => {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new GameError(`joint "${joint.name}": ${what} must be a finite number, got ${show(value)}`)
      return value
    }
    return Object.freeze({
      kind: joint.init.kind,
      get enabled() {
        return joint.enabled
      },
      set enabled(value: boolean) {
        check('it')
        if (typeof value !== 'boolean') throw new GameError(`joint "${joint.name}": enabled must be true or false, got ${show(value)}`)
        if (value === joint.enabled) return
        joint.enabled = value
        joint.cache.fill(0)
        world.#wakeJoint(joint)
      },
      get motorSpeed() {
        return joint.motorSpeed
      },
      set motorSpeed(value: number) {
        check('its motor')
        if (joint.init.kind !== 'hinge') throw new GameError(`joint "${joint.name}" is a ${joint.init.kind} joint; only a hinge has a motor`)
        joint.motorSpeed = number(value, 'motorSpeed')
        world.#wakeJoint(joint)
      },
      get motorTorque() {
        return joint.motorTorque
      },
      set motorTorque(value: number) {
        check('its motor')
        if (joint.init.kind !== 'hinge') throw new GameError(`joint "${joint.name}" is a ${joint.init.kind} joint; only a hinge has a motor`)
        joint.motorTorque = Math.max(0, number(value, 'motorTorque'))
        world.#wakeJoint(joint)
      },
      get angle() {
        return joint.angle + 0
      },
      get swing() {
        return joint.swing + 0
      },
      get twist() {
        return joint.twist + 0
      },
      get reaction() {
        return pt(joint.reaction[0] + 0, joint.reaction[1] + 0, joint.reaction[2] + 0)
      },
      relink: () => {
        check('it')
        world.#syncJoint(joint)
        capture(joint)
        world.#wakeJoint(joint)
      },
    })
  }

  #wakeJoint(joint: Joint<BodyState>): void {
    this.#wake(joint.a)
    if (joint.b !== undefined) this.#wake(joint.b)
  }

  #wake(b: BodyState): void {
    b.asleep = false
    b.still = 0
  }

  applyForce(ref: EntityRef, force: Point3, at?: Point3): void {
    const entity = this.#resolveBody(ref, 'applyForce')
    const f = checkVec3(force, 'force')
    const p = at === undefined ? undefined : checkVec3(at, 'at')
    this.#dropPreviousLife(entity)
    const cur = this.#forces.get(entity)
    const next: [number, number, number] = cur ? [cur[0] + f.x, cur[1] + f.y, cur[2] + f.z] : [f.x, f.y, f.z]
    if (!next.every(Number.isFinite)) throw new GameError(`applyForce would give entity "${entity.name}" a force that isn't finite`)
    let torque: [number, number, number] | undefined
    if (p !== undefined && entity.engine.rigidbody === 'dynamic' && !entity.engine.lockRotation) {
      const body = this.#bodyOf(entity)
      this.#sync(body, false)
      const rx = p.x - body.cx
      const ry = p.y - body.cy
      const rz = p.z - body.cz
      torque = [ry * f.z - rz * f.y, rz * f.x - rx * f.z, rx * f.y - ry * f.x]
      const old = this.#torques.get(entity)
      if (!torque.every((v, i) => Number.isFinite(old ? old[i] + v : v))) {
        throw new GameError(`applyForce would give entity "${entity.name}" a torque that isn't finite`)
      }
    }
    this.#forces.set(entity, next)
    this.#queuedLives.set(entity, entity.spawns.count)
    if (torque !== undefined) this.#addTorque(entity, torque[0], torque[1], torque[2])
    this.#wakeEntity(entity)
  }

  applyTorque(ref: EntityRef, torque: Point3): void {
    const entity = this.#resolveBody(ref, 'applyTorque')
    const t = checkVec3(torque, 'torque')
    if (entity.engine.rigidbody !== 'dynamic' || entity.engine.lockRotation) return
    this.#addTorque(entity, t.x, t.y, t.z)
    this.#wakeEntity(entity)
  }

  #addTorque(entity: Stored, x: number, y: number, z: number): void {
    this.#dropPreviousLife(entity)
    const cur = this.#torques.get(entity)
    const next: [number, number, number] = cur ? [cur[0] + x, cur[1] + y, cur[2] + z] : [x, y, z]
    if (!next.every(Number.isFinite)) throw new GameError(`entity "${entity.name}" would get a torque that isn't finite`)
    this.#torques.set(entity, next)
    this.#queuedLives.set(entity, entity.spawns.count)
  }

  #dropPreviousLife(entity: Stored): void {
    const life = this.#queuedLives.get(entity)
    if (life === undefined) return
    if (life !== entity.spawns.count) {
      this.#forces.delete(entity)
      this.#torques.delete(entity)
      this.#queuedLives.delete(entity)
    }
  }

  #wakeEntity(entity: Stored): void {
    const body = this.#bodies.get(entity)
    if (body !== undefined) this.#wake(body)
  }

  applyImpulse(ref: EntityRef, impulse: Point3, at?: Point3): void {
    const entity = this.#resolveBody(ref, 'applyImpulse')
    const j = checkVec3(impulse, 'impulse')
    const p = at === undefined ? undefined : checkVec3(at, 'at')
    const e = entity.engine
    if (e.rigidbody !== 'dynamic') return
    const invMass = 1 / e.mass
    const vx = e.lockPositionX ? e.vx : e.vx + j.x * invMass
    const vy = e.lockPositionY ? e.vy : e.vy + j.y * invMass
    const vz = e.lockPositionZ ? e.vz : e.vz + j.z * invMass
    const refuse = (): never => {
      throw new GameError(`applyImpulse would give entity "${entity.name}" a velocity that isn't finite`)
    }
    if (!Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)) refuse()
    if (p === undefined || e.lockRotation) {
      e.vx = vx
      e.vy = vy
      e.vz = vz
      this.#wakeEntity(entity)
      return
    }
    const body = this.#bodyOf(entity)
    this.#sync(body, false)
    const rx = p.x - body.cx
    const ry = p.y - body.cy
    const rz = p.z - body.cz
    const tx = ry * j.z - rz * j.y
    const ty = rz * j.x - rx * j.z
    const tz = rx * j.y - ry * j.x
    const spins = !(tx === 0 && ty === 0 && tz === 0)
    const dw = spins ? mulM3(body.invI, tx, ty, tz, [0, 0, 0]) : [0, 0, 0]
    if (spins && ![body.wx + dw[0], body.wy + dw[1], body.wz + dw[2]].every(Number.isFinite)) refuse()
    e.vx = body.vx = vx
    e.vy = body.vy = vy
    e.vz = body.vz = vz
    this.#wakeEntity(entity)
    if (!spins) return
    body.wx += dw[0]
    body.wy += dw[1]
    body.wz += dw[2]
    this.#writeRates(body)
  }

  // Worlds whose dynamic bodies all lock their rotation, with no joints and no cylinder or capsule pairs, use the linear contact response.
  #linear(): boolean {
    if (this.#jointList.length > 0) return false
    let hasCylinder = false
    let hasCapsule = false
    let hasBox = false
    for (const entity of this.#all) {
      if (entity.owner !== undefined || !entity.hasPhysics) continue
      const e = entity.engine
      if (e.rigidbody === 'dynamic' && !e.lockRotation) return false
      if (e.collider === 'cylinder') hasCylinder = true
      else if (e.collider === 'capsule') hasCapsule = true
      else if (e.collider === 'box') hasBox = true
    }
    return !(hasCylinder || (hasCapsule && hasBox))
  }

  // Riders that lock rotation ride along with the kinematic platform under them.
  #carry(platform: Stored, dx: number, dy: number, dz: number, linear: boolean): void {
    if (dx === 0 && dy === 0 && dz === 0) return
    for (const rider of this.#all) {
      if (rider.owner !== undefined || !rider.hasPhysics || !rider.engine.visible) continue
      const e = rider.engine
      if (e.rigidbody === 'dynamic' && e.lockRotation && e.grounded && e.groundedOn === platform.name) {
        const x = e.lockPositionX ? 0 : dx
        const y = e.lockPositionY ? 0 : dy
        const z = e.lockPositionZ ? 0 : dz
        e.x += x
        e.y += y
        e.z += z
        if (!linear) {
          const b = this.#bodyOf(rider)
          b.cx += x
          b.cy += y
          b.cz += z
          b.carried = true
        }
      }
    }
  }

  #recordContact(contacts: Map<string, ContactEvent>, a: Stored, b: Stored, m: ContactGeometry, point: { readonly px: number; readonly py: number; readonly pz: number }): void {
    const key = `${a.order}:${b.order}`
    contacts.set(key, Object.freeze({
      phase: this.#prevContacts.has(key) ? 'stay' : 'enter',
      a: a.name,
      b: b.name,
      normal: pt(m.nx, m.ny, m.nz),
      point: pt(point.px, point.py, point.pz),
      depth: m.depth,
    }))
  }

  #recordTriggers(triggers: Map<string, TriggerEvent>, a: Stored, b: Stored, keep = false): void {
    if (a.engine.trigger) {
      const key = `${a.order}>${b.order}`
      if (!keep || !triggers.has(key)) triggers.set(key, Object.freeze({ phase: this.#prevTriggers.has(key) ? 'stay' : 'enter', trigger: a.name, other: b.name }))
    }
    if (b.engine.trigger) {
      const key = `${b.order}>${a.order}`
      if (!keep || !triggers.has(key)) triggers.set(key, Object.freeze({ phase: this.#prevTriggers.has(key) ? 'stay' : 'enter', trigger: b.name, other: a.name }))
    }
  }

  // Linear worlds redetect contacts on every iteration, correcting positions and velocities together.
  #solveLinear(nowContacts: Map<string, ContactEvent>, nowTriggers: Map<string, TriggerEvent>): void {
    // 2. Gather active colliders in deterministic entity order.
    const bodies: BodySnapshot[] = []
    for (const entity of this.#all) {
      if (entity.owner !== undefined || !entity.hasPhysics || !entity.engine.visible) continue
      if (entity.engine.collider === 'none') continue
      bodies.push({ entity, shape: shapeOfEntity(entity, this.#models) })
    }

    // Bodies move as the linear solver corrects them. Pairs with a body that moved since the broad phase are checked again.
    const large = bodies.length >= 32
    // After a step in which many bodies moved, check every pair for a few steps before trying the broad phase again.
    const skipBroad = this.#linearBroadSkip > 0
    if (skipBroad) this.#linearBroadSkip--
    const broadBodies = large ? bodies.map((b) => ({ entity: b.entity, dynamic: b.entity.engine.rigidbody === 'dynamic' })) : []
    const moved = large ? new Array<boolean>(bodies.length).fill(false) : []
    const movedList: number[] = []
    const merged: number[] = []
    let near: number[][] | undefined
    let useBroad = large && !skipBroad
    let stale = true
    let builds = 0
    const move = (index: number): void => {
      if (!useBroad || moved[index]) return
      moved[index] = true
      let at = movedList.length
      while (at > 0 && movedList[at - 1] > index) at--
      movedList.splice(at, 0, index)
      stale = true
    }

    // Iterative solver for solid pairs.
    for (let iter = 0; iter < SOLVER_ITERATIONS; iter++) {
      let rebuild = stale
      for (let i = 0; i < bodies.length; i++) {
        const aSnap = bodies[i]
        const ea = aSnap.entity.engine
        if (ea.trigger) continue
        if (useBroad && stale && (rebuild || movedList.length > 8)) {
          // A world where many bodies keep moving costs less to check pair by pair.
          if (builds++ >= SOLVER_ITERATIONS) {
            near = undefined
            this.#linearBroadSkip = 15
          } else {
            near = overlappingPairs(bodies.map((b) => (b.entity.engine.trigger ? undefined : b.shape)), broadBodies, this.#broad, 'linear')
          }
          for (const index of movedList) moved[index] = false
          movedList.length = 0
          stale = false
          if (near === undefined) useBroad = false
          rebuild = false
        }
        let candidates: readonly number[] | undefined
        if (near !== undefined && !moved[i]) {
          candidates = near[i]
          if (movedList.length > 0) {
            merged.length = 0
            let p = 0
            let q = 0
            while (q < movedList.length && movedList[q] <= i) q++
            while (p < candidates.length || q < movedList.length) {
              const x = p < candidates.length ? candidates[p] : Number.POSITIVE_INFINITY
              const y = q < movedList.length ? movedList[q] : Number.POSITIVE_INFINITY
              const next = x < y ? x : y
              merged.push(next)
              if (x === next) p++
              if (y === next) q++
            }
            candidates = merged
          }
        }
        let k = 0
        for (let j = i + 1; j < bodies.length; j++) {
          if (candidates !== undefined) {
            while (k < candidates.length && candidates[k] < j) k++
            if (k === candidates.length) break
            j = candidates[k++]
          }
          const bSnap = bodies[j]
          const eb = bSnap.entity.engine
          if (eb.trigger) continue
          if (!layersMatch(ea.layer, ea.mask, eb.layer, eb.mask)) continue
          const aDyn = ea.rigidbody === 'dynamic'
          const bDyn = eb.rigidbody === 'dynamic'
          if (!aDyn && !bDyn) continue
          if (!aabbOverlap(bodies[i].shape.aabb, bodies[j].shape.aabb)) continue
          const m = collide(bodies[i].shape, bodies[j].shape)
          if (m === null) continue

          this.#recordContact(nowContacts, aSnap.entity, bSnap.entity, m, m)
          markGround(aSnap.entity, bSnap.entity, m.ny)

          // Positional correction.
          const invA = aDyn ? 1 / ea.mass : 0
          const invB = bDyn ? 1 / eb.mass : 0
          const invSum = invA + invB
          if (invSum > 0 && m.depth > PENETRATION_SLOP) {
            const corr = (m.depth - PENETRATION_SLOP) / invSum
            if (aDyn) {
              if (!ea.lockPositionX) ea.x += m.nx * corr * invA
              if (!ea.lockPositionY) ea.y += m.ny * corr * invA
              if (!ea.lockPositionZ) ea.z += m.nz * corr * invA
              bodies[i] = { entity: aSnap.entity, shape: shapeOfEntity(aSnap.entity, this.#models) }
              move(i)
              candidates = undefined
            }
            if (bDyn) {
              if (!eb.lockPositionX) eb.x -= m.nx * corr * invB
              if (!eb.lockPositionY) eb.y -= m.ny * corr * invB
              if (!eb.lockPositionZ) eb.z -= m.nz * corr * invB
              bodies[j] = { entity: bSnap.entity, shape: shapeOfEntity(bSnap.entity, this.#models) }
              move(j)
            }
          }

          // Velocity resolution on iteration 0 (and subsequent impulse passes).
          const rvx = ea.vx - eb.vx
          const rvy = ea.vy - eb.vy
          const rvz = ea.vz - eb.vz
          const velAlongNormal = rvx * m.nx + rvy * m.ny + rvz * m.nz
          if (velAlongNormal < 0 && invSum > 0) {
            const rest = Math.abs(velAlongNormal) < BOUNCE_THRESHOLD ? 0 : Math.max(ea.bounce, eb.bounce)
            const jNorm = (-(1 + rest) * velAlongNormal) / invSum
            const ix = jNorm * m.nx
            const iy = jNorm * m.ny
            const iz = jNorm * m.nz
            applyLinearImpulse(aSnap.entity, bSnap.entity, ix, iy, iz, invA, invB)

            // Coulomb friction along tangent.
            const friction = Math.sqrt(ea.friction * eb.friction)
            if (friction > 0) {
              const rvx2 = ea.vx - eb.vx
              const rvy2 = ea.vy - eb.vy
              const rvz2 = ea.vz - eb.vz
              const vn2 = rvx2 * m.nx + rvy2 * m.ny + rvz2 * m.nz
              const tx = rvx2 - m.nx * vn2
              const ty = rvy2 - m.ny * vn2
              const tz = rvz2 - m.nz * vn2
              const tLenSq = tx * tx + ty * ty + tz * tz
              if (tLenSq > 1e-12) {
                const tLen = Math.sqrt(tLenSq)
                const ux = tx / tLen
                const uy = ty / tLen
                const uz = tz / tLen
                let jt = -tLen / invSum
                const maxFriction = jNorm * friction
                if (Math.abs(jt) > maxFriction) jt = -maxFriction
                applyLinearImpulse(aSnap.entity, bSnap.entity, ux * jt, uy * jt, uz * jt, invA, invB)
              }
            }
          }
        }
      }
    }

    // 4. Detect triggers and non-dynamic contacts (e.g. kinematic vs static).
    if (!bodies.some((b) => b.entity.engine.trigger || b.entity.engine.rigidbody === 'kinematic')) return
    const events = large ? overlappingPairs(bodies.map((b) => b.shape), broadBodies, this.#broad, 'events') : undefined
    for (let i = 0; i < bodies.length; i++) {
      const aSnap = bodies[i]
      const ea = aSnap.entity.engine
      const candidates = events?.[i]
      const end = candidates === undefined ? bodies.length : candidates.length
      for (let k = candidates === undefined ? i + 1 : 0; k < end; k++) {
        const j = candidates === undefined ? k : candidates[k]
        const bSnap = bodies[j]
        const eb = bSnap.entity.engine
        if (!layersMatch(ea.layer, ea.mask, eb.layer, eb.mask)) continue
        if (ea.trigger || eb.trigger) {
          if (!aabbOverlap(aSnap.shape.aabb, bSnap.shape.aabb)) continue
          if (collide(aSnap.shape, bSnap.shape) === null) continue
          this.#recordTriggers(nowTriggers, aSnap.entity, bSnap.entity)
        } else if (ea.rigidbody !== 'dynamic' && eb.rigidbody !== 'dynamic' && (ea.rigidbody === 'kinematic' || eb.rigidbody === 'kinematic')) {
          if (!aabbOverlap(aSnap.shape.aabb, bSnap.shape.aabb)) continue
          const m = collide(aSnap.shape, bSnap.shape)
          if (m === null) continue
          this.#recordContact(nowContacts, aSnap.entity, bSnap.entity, m, m)
        }
      }
    }
  }

  #solveRigid(
    bodies: readonly BodyState[],
    joints: readonly Joint<BodyState>[],
    dt: number,
    nowContacts: Map<string, ContactEvent>,
    nowTriggers: Map<string, TriggerEvent>,
  ): void {
    const substeps = this.#jointList.length > 0 ? 2 : 1
    const h = dt / substeps
    const bounce = new Map<string, number>()
    for (const b of bodies) {
      const e = b.entity.engine
      if (e.rigidbody === 'dynamic') {
        if (!b.asleep) {
          e.grounded = false
          e.groundedOn = ''
        }
      }
      b.touching.clear()
    }

    for (let sub = 0; sub < substeps; sub++) {
      this.#integrate(bodies, h)
      const pairs = this.#narrow(bodies, nowContacts, nowTriggers, bounce, sub === 0)
      this.#islands(bodies, pairs, joints)
      const active = pairs.filter((p) => p.solved)
      const jointRows = joints.filter((j) => !j.a.asleep || (j.b !== undefined && !j.b.asleep && j.b.dynamic)).map((j) => ({ j, rows: prepare(j) }))
      for (const p of active) warmContacts(p)
      for (const { j, rows } of jointRows) warmStart(j, rows)
      for (let iter = 0; iter < RIGID_ITERATIONS; iter++) {
        for (const p of active) solveContactVelocity(p, false)
        for (const p of active) solveContactVelocity(p, true)
        for (const { j, rows } of jointRows) solveVelocity(j, rows, h)
      }
      for (const p of active) this.#warm.set(p.key, p.cache)
      for (let pass = 0; pass < POSITION_PASSES; pass++) {
        for (const p of active) this.#solveContactPosition(p)
        for (const { j } of jointRows) solvePosition(j, this.#jointBias, 0.2, (b, x, y, z) => this.#turn(b as BodyState, x, y, z))
      }
      for (const b of bodies) {
        if (!b.dynamic || !b.turns) continue
        if (b.locked !== undefined) this.#holdLocks(b)
        const w = Math.sqrt(b.wx * b.wx + b.wy * b.wy + b.wz * b.wz)
        if (b.locked !== undefined) {
          const most = Math.max(Math.abs(b.rates[0]), Math.abs(b.rates[1]), Math.abs(b.rates[2]))
          if (most > MAX_SPIN) {
            const k = MAX_SPIN / most
            b.rates[0] *= k
            b.rates[1] *= k
            b.rates[2] *= k
            this.#holdLocks(b)
          }
        } else if (w > MAX_SPIN) {
          const k = MAX_SPIN / w
          b.wx *= k
          b.wy *= k
          b.wz *= k
        }
      }
      if (sub === substeps - 1) {
        for (const j of joints) {
          const c = j.cache
          const k = 1 / h
          if (j.init.kind === 'distance' && !holdsPoint(j)) j.reaction = [c[0] * c[9] * k, c[0] * c[10] * k, c[0] * c[11] * k]
          else j.reaction = [c[0] * k, c[1] * k, c[2] * k]
        }
      }
    }
    for (const j of this.#jointList) if (j.linked) measure(j)
    for (const j of this.#jointList) if (!joints.includes(j)) j.cache.fill(0)
    this.#forces.clear()
    this.#torques.clear()

    this.#sleep(bodies)

    for (const b of bodies) {
      if (!b.dynamic) continue
      const e = b.entity.engine
      if (!b.asleep) {
        const r = b.rot
        e.x = b.cx - (r[0] * b.ox + r[1] * b.oy + r[2] * b.oz) + 0
        e.y = b.cy - (r[3] * b.ox + r[4] * b.oy + r[5] * b.oz) + 0
        e.z = b.cz - (r[6] * b.ox + r[7] * b.oy + r[8] * b.oz) + 0
        e.vx = b.vx + 0
        e.vy = b.vy + 0
        e.vz = b.vz + 0
        if (b.turns) {
          const t = b.locked !== undefined ? { yaw: b.euler[0], pitch: b.euler[1], angle: b.euler[2] } : physicsTurn(b.rot, e)
          e.yaw = t.yaw + 0
          e.pitch = t.pitch + 0
          e.angle = t.angle + 0
          const rates = this.#rates(b)
          e.vYaw = rates[0] + 0
          e.vPitch = rates[1] + 0
          e.vAngle = rates[2] + 0
        } else if (e.lockRotation) {
          e.vYaw = 0
          e.vPitch = 0
          e.vAngle = 0
        }
      } else {
        e.vx = 0
        e.vy = 0
        e.vz = 0
        if (b.turns) {
          e.vYaw = 0
          e.vPitch = 0
          e.vAngle = 0
        }
      }
      this.#remember(b)
    }
    for (const b of bodies) if (!b.dynamic) this.#remember(b)
  }

  // Imports the game's edits to the entity's fields into the body's solver state.
  #sync(b: BodyState, reset: boolean): void {
    const entity = b.entity
    const e = entity.engine
    const fresh = b.spawns !== entity.spawns.count || (e.visible && !b.seen)
    if (fresh) {
      this.#forget(b)
      reset = true
      b.spawns = entity.spawns.count
    }
    b.seen = e.visible
    const dynamic = e.rigidbody === 'dynamic'
    const turns = dynamic && !e.lockRotation
    const poseChanged = !b.synced || e.x !== b.wxw.x || e.y !== b.wxw.y || e.z !== b.wxw.z || e.yaw !== b.wxw.yaw || e.pitch !== b.wxw.pitch || e.angle !== b.wxw.angle
    const ratesChanged = !b.synced || e.vYaw !== b.wxw.vYaw || e.vPitch !== b.wxw.vPitch || e.vAngle !== b.wxw.vAngle
    const key = `${e.mass}|${e.w}|${e.h}|${e.d}|${e.collider}|${e.model}|${e.colliderSize?.x}|${e.colliderSize?.y}|${e.colliderSize?.z}|${e.colliderOffset.x}|${e.colliderOffset.y}|${e.colliderOffset.z}|${e.rigidbody}|${e.lockRotation}|${e.lockRotationX}|${e.lockRotationY}|${e.lockRotationZ}|${e.lockPositionX}|${e.lockPositionY}|${e.lockPositionZ}|${e.gravityScale}|${e.trigger}`
    const shapeChanged = key !== b.key
    const edited = poseChanged || ratesChanged || shapeChanged || e.vx !== b.wxw.vx || e.vy !== b.wxw.vy || e.vz !== b.wxw.vz
    if (b.synced && edited) this.#wake(b)
    b.disturbed = b.disturbed || fresh || (b.synced && (poseChanged || shapeChanged))
    b.dynamic = dynamic
    b.kinematic = e.rigidbody === 'kinematic'
    b.turns = turns
    b.lx = e.lockPositionX
    b.ly = e.lockPositionY
    b.lz = e.lockPositionZ
    b.vx = e.vx
    b.vy = e.vy
    b.vz = e.vz
    if (reset || poseChanged || shapeChanged) {
      const center = centerOf(entity, this.#models)
      if (b.key !== '' && (center[0] !== b.ox || center[1] !== b.oy || center[2] !== b.oz)) {
        // Joint anchors stay at the same point of the entity when its collider's center moves.
        const adjust = (anchor: number[]) => {
          anchor[0] += b.ox - center[0]
          anchor[1] += b.oy - center[1]
          anchor[2] += b.oz - center[2]
        }
        for (const joint of this.#jointList) {
          if (!joint.linked) continue
          if (joint.a === b) adjust(joint.la)
          if (joint.b === b) adjust(joint.lb)
        }
      }
      b.ox = center[0]
      b.oy = center[1]
      b.oz = center[2]
      b.q = [...quatOf(e)]
      b.euler[0] = e.yaw
      b.euler[1] = e.pitch
      b.euler[2] = e.angle
      b.rot = matrixOf(e)
      const r = b.rot
      b.cx = e.x + r[0] * b.ox + r[1] * b.oy + r[2] * b.oz
      b.cy = e.y + r[3] * b.ox + r[4] * b.oy + r[5] * b.oz
      b.cz = e.z + r[6] * b.ox + r[7] * b.oy + r[8] * b.oz
    }
    if (reset || shapeChanged) {
      b.key = key
      const invMass = dynamic ? 1 / e.mass : 0
      b.invMass = invMass
      b.imx = e.lockPositionX ? 0 : invMass
      b.imy = e.lockPositionY ? 0 : invMass
      b.imz = e.lockPositionZ ? 0 : invMass
      b.invILocal = dynamic && turns ? inverseInertia(shapeOfEntity(entity, this.#models), e.mass) : [0, 0, 0]
    }
    if (reset || ratesChanged || !b.synced) {
      b.rates[0] = e.vYaw
      b.rates[1] = e.vPitch
      b.rates[2] = e.vAngle
      const w = ratesToWorld(e)
      b.wx = turns ? w[0] : 0
      b.wy = turns ? w[1] : 0
      b.wz = turns ? w[2] : 0
      b.rated[0] = b.wx
      b.rated[1] = b.wy
      b.rated[2] = b.wz
    }
    if (!turns) {
      b.wx = 0
      b.wy = 0
      b.wz = 0
    }
    this.#inertia(b)
    b.synced = true
    this.#remember(b)
  }

  #remember(b: BodyState): void {
    const e = b.entity.engine
    const w = b.wxw
    w.x = e.x
    w.y = e.y
    w.z = e.z
    w.yaw = e.yaw
    w.pitch = e.pitch
    w.angle = e.angle
    w.vYaw = e.vYaw
    w.vPitch = e.vPitch
    w.vAngle = e.vAngle
    w.vx = e.vx
    w.vy = e.vy
    w.vz = e.vz
  }

  // Clears what the solver kept for a body that starts a new life.
  #forget(b: BodyState): void {
    b.asleep = false
    b.still = 0
    b.synced = false
    b.kprev = undefined
    const order = b.entity.order
    for (const key of [...this.#warm.keys()]) {
      const [i, j] = key.split(':')
      if (i === String(order) || j === String(order)) this.#warm.delete(key)
    }
    for (const joint of this.#jointList) if (joint.a === b || joint.b === b) joint.cache.fill(0)
  }

  #inertia(b: BodyState): void {
    const e = b.entity.engine
    const was = b.locked
    b.locked = b.turns && (e.lockRotationX || e.lockRotationY || e.lockRotationZ) ? [e.lockRotationY, e.lockRotationX, e.lockRotationZ] : undefined
    if (b.locked !== undefined) {
      b.euler[0] = e.yaw
      b.euler[1] = e.pitch
      b.euler[2] = e.angle
      if (was === undefined) {
        b.rates[0] = e.vYaw
        b.rates[1] = e.vPitch
        b.rates[2] = e.vAngle
        b.rated[0] = b.wx
        b.rated[1] = b.wy
        b.rated[2] = b.wz
      }
    }
    this.#worldInertia(b)
    if (b.locked !== undefined) this.#holdLocks(b)
  }

  // The world inverse inertia, with the locked Euler rates taken out.
  #worldInertia(b: BodyState): void {
    worldInertia(b)
    const locked = b.locked
    if (locked === undefined) return
    const [A, Ainv, free] = eulerBasis(b.euler[0], b.euler[1], locked)
    const m = b.invI
    // r = A⁻¹ m A⁻ᵀ, with the locked rates' rows and columns cleared, then m = A r Aᵀ.
    const t = [0, 0, 0, 0, 0, 0, 0, 0, 0]
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) t[i * 3 + j] = Ainv[i * 3] * m[j] + Ainv[i * 3 + 1] * m[3 + j] + Ainv[i * 3 + 2] * m[6 + j]
    const r = [0, 0, 0, 0, 0, 0, 0, 0, 0]
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) {
        if (!free[i] || !free[j]) continue
        r[i * 3 + j] = t[i * 3] * Ainv[j * 3] + t[i * 3 + 1] * Ainv[j * 3 + 1] + t[i * 3 + 2] * Ainv[j * 3 + 2]
      }
    }
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) t[i * 3 + j] = A[i * 3] * r[j] + A[i * 3 + 1] * r[3 + j] + A[i * 3 + 2] * r[6 + j]
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) m[i * 3 + j] = t[i * 3] * A[j * 3] + t[i * 3 + 1] * A[j * 3 + 1] + t[i * 3 + 2] * A[j * 3 + 2]
  }

  // Takes the locked Euler rates out of a body's spin, and keeps its free Euler rates as the pitch turns.
  #holdLocks(b: BodyState): void {
    const locked = b.locked
    if (locked === undefined) return
    const [, Ainv, free] = eulerBasis(b.euler[0], b.euler[1], locked)
    const dx = b.wx - b.rated[0]
    const dy = b.wy - b.rated[1]
    const dz = b.wz - b.rated[2]
    for (let i = 0; i < 3; i++) b.rates[i] += Ainv[i * 3] * dx + Ainv[i * 3 + 1] * dy + Ainv[i * 3 + 2] * dz
    // Both yaw and angle free at gimbal: angle's rate moves into yaw's.
    if (!locked[0] && !locked[2] && !free[2]) {
      const sp = sin(b.euler[1])
      b.rates[0] -= b.rates[2] * sp
    }
    for (let i = 0; i < 3; i++) if (!free[i]) b.rates[i] = 0
    const w = ratesToWorld({ yaw: b.euler[0], pitch: b.euler[1], vYaw: b.rates[0], vPitch: b.rates[1], vAngle: b.rates[2] })
    b.wx = b.rated[0] = w[0]
    b.wy = b.rated[1] = w[1]
    b.wz = b.rated[2] = w[2]
  }

  #rates(b: BodyState): Vec3 {
    const e = b.entity.engine
    if (b.locked === undefined) return worldToRates(e, b.wx, b.wy, b.wz)
    this.#holdLocks(b)
    return [b.rates[0], b.rates[1], b.rates[2]]
  }

  #writeRates(b: BodyState): void {
    const e = b.entity.engine
    const rates = this.#rates(b)
    e.vYaw = rates[0] + 0
    e.vPitch = rates[1] + 0
    e.vAngle = rates[2] + 0
    this.#remember(b)
  }

  step(dt: number): void {
    for (const entity of this.#queuedLives.keys()) this.#dropPreviousLife(entity)
    this.#queuedLives.clear()
    this.#checkModels(false)
    if (!this.#hasPhysics && this.#jointList.length === 0) {
      this.#forces.clear()
      return
    }
    this.link()
    const linear = this.#linear()
    const all = this.#all
    const bodies: BodyState[] = []
    if (linear) {
      this.#torques.clear()
      for (const b of this.#bodies.values()) {
        if (b.kprev !== undefined) b.kprev = undefined
        if (b.synced && b.entity.engine.rigidbody === 'dynamic' && b.asleep) this.#wake(b)
      }
      if (!this.#hasPhysics) {
        this.#forces.clear()
        return
      }
      // Carry dynamic bodies standing on a moved kinematic platform.
      for (const entity of all) {
        if (entity.owner !== undefined || !entity.hasPhysics || !entity.engine.visible) continue
        const e = entity.engine
        if (e.rigidbody !== 'kinematic') continue
        const prev = this.#prevKinematic.get(entity)
        if (prev !== undefined) {
          this.#carry(entity, e.x - prev[0], e.y - prev[1], e.z - prev[2], true)
          prev[0] = e.x
          prev[1] = e.y
          prev[2] = e.z
        } else {
          this.#prevKinematic.set(entity, [e.x, e.y, e.z])
        }
      }
    }

    if (!linear) {
      for (const entity of all) {
        if (entity.owner !== undefined || !entity.hasPhysics) continue
        const b = this.#bodyOf(entity)
        if (!entity.engine.visible) {
          if (b.seen) {
            b.seen = false
            // Whatever rested on it now has nothing under it.
            for (const other of this.#bodies.values()) if (other.dynamic && other.touching.has(entity.order)) this.#wake(other)
            for (const joint of this.#jointList) if (joint.a === b || joint.b === b) this.#wakeJoint(joint)
          }
          continue
        }
        this.#sync(b, false)
        bodies.push(b)
      }
      // A collider turned off or into a trigger also wakes what touched it.
      for (const b of bodies) {
        const e = b.entity.engine
        const solid = e.collider !== 'none' && !e.trigger
        if (b.solid && !solid) for (const other of bodies) if (other.dynamic && other.touching.has(b.entity.order)) this.#wake(other)
        b.solid = solid
      }

      // A static or kinematic body the game moved or changed wakes what touched it and what is joined to it.
      for (const b of bodies) {
        b.carried = false
        if (b.dynamic || !b.disturbed) continue
        for (const other of bodies) if (other.dynamic && other.touching.has(b.entity.order)) this.#wake(other)
        for (const joint of this.#jointList) if (joint.a === b || joint.b === b) this.#wakeJoint(joint)
      }

      for (const b of bodies) {
        const e = b.entity.engine
        b.kvx = b.kvy = b.kvz = b.kwx = b.kwy = b.kwz = 0
        if (e.rigidbody !== 'kinematic') {
          this.#prevKinematic.delete(b.entity)
          b.kprev = undefined
          continue
        }
        const prev = b.kprev
        if (prev !== undefined) {
          const dx = e.x - prev.x
          const dy = e.y - prev.y
          const dz = e.z - prev.z
          this.#carry(b.entity, dx, dy, dz, false)
          const cap = (v: number, most: number) => Math.max(0 - most, Math.min(most, v))
          const qd = prev.q
          const qc = b.q
          // qc * conj(qd)
          const nx = 0 - qd[0]
          const ny = 0 - qd[1]
          const nz = 0 - qd[2]
          let dw = qc[3] * qd[3] - qc[0] * nx - qc[1] * ny - qc[2] * nz
          let ex = qc[3] * nx + qc[0] * qd[3] + qc[1] * nz - qc[2] * ny
          let ey = qc[3] * ny - qc[0] * nz + qc[1] * qd[3] + qc[2] * nx
          let ez = qc[3] * nz + qc[0] * ny - qc[1] * nx + qc[2] * qd[3]
          if (dw < 0) {
            dw = 0 - dw
            ex = 0 - ex
            ey = 0 - ey
            ez = 0 - ez
          }
          const s = Math.sqrt(ex * ex + ey * ey + ez * ez)
          const turn = s > 1e-12 ? (2 * atan2(s, dw)) / s / dt : 0
          const moved = dx !== 0 || dy !== 0 || dz !== 0 || turn !== 0
          b.kvx = cap((b.cx - prev.cx) / dt, KINEMATIC_SPEED)
          b.kvy = cap((b.cy - prev.cy) / dt, KINEMATIC_SPEED)
          b.kvz = cap((b.cz - prev.cz) / dt, KINEMATIC_SPEED)
          b.kwx = cap(ex * turn, KINEMATIC_SPIN)
          b.kwy = cap(ey * turn, KINEMATIC_SPIN)
          b.kwz = cap(ez * turn, KINEMATIC_SPIN)
          if (moved) for (const other of bodies) if (other.dynamic && other.touching.has(b.entity.order)) this.#wake(other)
        }
        b.kprev = { x: e.x, y: e.y, z: e.z, cx: b.cx, cy: b.cy, cz: b.cz, q: [b.q[0], b.q[1], b.q[2], b.q[3]] }
      }

    }

    // Pairs linked by a joint that does not collide.
    this.#excluded.clear()
    for (const joint of this.#jointList) {
      if (!joint.enabled || joint.b === undefined || joint.init.collide === true) continue
      const i = Math.min(joint.a.entity.order, joint.b.entity.order)
      const j = Math.max(joint.a.entity.order, joint.b.entity.order)
      this.#excluded.add(`${i}:${j}`)
    }
    const joints = this.#jointList.filter((j) => j.enabled && j.linked && j.a.entity.engine.visible && (j.b === undefined || j.b.entity.engine.visible))

    // What touched or was joined to an awake body last tick wakes with it, before bodies move apart.
    const byOrder = new Map(bodies.map((b) => [b.entity.order, b]))
    const stack = bodies.filter((b) => b.dynamic && !b.asleep)
    const reach = (other: BodyState | undefined) => {
      if (other === undefined || !other.dynamic || !other.asleep) return
      this.#wake(other)
      stack.push(other)
    }
    while (stack.length > 0) {
      const b = stack.pop() as BodyState
      for (const order of b.touching) reach(byOrder.get(order))
      for (const joint of joints) {
        if (joint.a === b) reach(joint.b as BodyState | undefined)
        else if (joint.b === b) reach(joint.a)
      }
    }

    for (const b of bodies) {
      const e = b.entity.engine
      if (e.rigidbody !== 'dynamic') continue
      if (this.#forces.has(b.entity) || this.#torques.has(b.entity)) this.#wake(b)
    }

    const nowContacts = new Map<string, ContactEvent>()
    const nowTriggers = new Map<string, TriggerEvent>()
    if (linear) {
      this.#integrate(bodies, dt, true)
      this.#forces.clear()
      this.#solveLinear(nowContacts, nowTriggers)
    } else {
      this.#solveRigid(bodies, joints, dt, nowContacts, nowTriggers)
      for (const key of [...this.#warm.keys()]) if (!nowContacts.has(key)) this.#warm.delete(key)
      this.#slept = nowContacts
    }

    for (const b of this.#bodies.values()) b.disturbed = false
    const contactsOut: ContactEvent[] = [...nowContacts.values()]
    for (const [key, prev] of this.#prevContacts) {
      if (!nowContacts.has(key)) contactsOut.push(Object.freeze({ phase: 'exit', a: prev.a, b: prev.b, normal: ZERO3, point: ZERO3, depth: 0 }))
    }
    const triggersOut: TriggerEvent[] = [...nowTriggers.values()]
    for (const [key, prev] of this.#prevTriggers) {
      if (!nowTriggers.has(key)) triggersOut.push(Object.freeze({ phase: 'exit', trigger: prev.trigger, other: prev.other }))
    }
    this.#prevContacts = new Map([...nowContacts.entries()].map(([k, v]) => [k, { a: v.a, b: v.b }]))
    this.#prevTriggers = new Map([...nowTriggers.entries()].map(([k, v]) => [k, { trigger: v.trigger, other: v.other }]))
    this.#contacts = Object.freeze(contactsOut)
    this.#triggers = Object.freeze(triggersOut)
  }

  #integrate(bodies: readonly BodyState[], h: number, linear = false): void {
    const g = this.#gravity
    if (linear) {
      for (const entity of this.#all) {
        if (entity.owner !== undefined || !entity.hasPhysics || !entity.engine.visible) continue
        const e = entity.engine
        if (e.rigidbody !== 'dynamic') continue
        integrateVelocity(entity, e, g, this.#forces.get(entity), 1 / e.mass, h, e.lockPositionX, e.lockPositionY, e.lockPositionZ)
        e.x += e.vx * h
        e.y += e.vy * h
        e.z += e.vz * h

        if (e.lockRotation) {
          e.vYaw = 0
          e.vPitch = 0
          e.vAngle = 0
        } else {
          if (e.angularDrag > 0) {
            const adamp = 1 / (1 + e.angularDrag * h)
            e.vYaw *= adamp
            e.vPitch *= adamp
            e.vAngle *= adamp
          }
          if (e.lockRotationY) e.vYaw = 0
          else e.yaw += e.vYaw * h
          if (e.lockRotationX) e.vPitch = 0
          else e.pitch += e.vPitch * h
          if (e.lockRotationZ) e.vAngle = 0
          else e.angle += e.vAngle * h
        }
        e.grounded = false
        e.groundedOn = ''
      }
      return
    }
    for (const b of bodies) {
      if (!b.dynamic || b.asleep) continue
      const e = b.entity.engine
      integrateVelocity(b.entity, b, g, this.#forces.get(b.entity), b.invMass, h, b.lx, b.ly, b.lz)
      b.cx += b.vx * h
      b.cy += b.vy * h
      b.cz += b.vz * h
      if (!b.turns) continue
      const torque = this.#torques.get(b.entity)
      if (torque !== undefined) {
        const dw = mulM3(b.invI, torque[0] * h, torque[1] * h, torque[2] * h, [0, 0, 0])
        b.wx += dw[0]
        b.wy += dw[1]
        b.wz += dw[2]
      }
      if (e.angularDrag > 0) {
        const damp = 1 / (1 + e.angularDrag * h)
        b.wx *= damp
        b.wy *= damp
        b.wz *= damp
        if (b.locked !== undefined) {
          b.rated[0] *= damp
          b.rated[1] *= damp
          b.rated[2] *= damp
          b.rates[0] *= damp
          b.rates[1] *= damp
          b.rates[2] *= damp
        }
      }
      if (b.locked !== undefined) {
        this.#holdLocks(b)
        this.#turnEuler(b, b.rates[0] * h, b.rates[1] * h, b.rates[2] * h)
      } else this.#turn(b, b.wx * h, b.wy * h, b.wz * h)
    }
  }

  // Turns a locked body by Euler increments, its locked fields staying.
  #turnEuler(b: BodyState, dyaw: number, dpitch: number, dangle: number): void {
    const locked = b.locked
    if (locked === undefined) return
    const [, , free] = eulerBasis(b.euler[0], b.euler[1], locked)
    const e = { yaw: b.euler[0], pitch: b.euler[1], angle: b.euler[2] }
    if (free[0]) e.yaw += dyaw
    if (free[1]) e.pitch += dpitch
    if (free[2]) e.angle += dangle
    b.euler[0] = e.yaw
    b.euler[1] = e.pitch
    b.euler[2] = e.angle
    b.q = [...quatOf(e)]
    b.rot = matrixOfQuat(b.q)
    this.#worldInertia(b)
    this.#holdLocks(b)
  }

  // Turns a body about its center of mass by a rotation vector.
  #turn(b: BodyState, x: number, y: number, z: number): void {
    const angle = Math.sqrt(x * x + y * y + z * z)
    if (angle === 0) return
    if (b.locked !== undefined) {
      const [, Ainv] = eulerBasis(b.euler[0], b.euler[1], b.locked)
      const rate = (i: number) => Ainv[i * 3] * x + Ainv[i * 3 + 1] * y + Ainv[i * 3 + 2] * z
      this.#turnEuler(b, rate(0), rate(1), rate(2))
      return
    }
    const half = angle / 2
    const s = sin(half) / angle
    const dx = x * s
    const dy = y * s
    const dz = z * s
    const dw = cos(half)
    const [qx, qy, qz, qw] = b.q
    let nx = dw * qx + dx * qw + dy * qz - dz * qy
    let ny = dw * qy - dx * qz + dy * qw + dz * qx
    let nz = dw * qz + dx * qy - dy * qx + dz * qw
    let nw = dw * qw - dx * qx - dy * qy - dz * qz
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz + nw * nw)
    nx /= len
    ny /= len
    nz /= len
    nw /= len
    b.q[0] = nx
    b.q[1] = ny
    b.q[2] = nz
    b.q[3] = nw
    b.rot = matrixOfQuat(b.q)
    worldInertia(b)
  }

  #shapeOf(b: BodyState): WorldShape {
    return shapeOfBody(b, this.#models)
  }

  #narrow(
    bodies: readonly BodyState[],
    nowContacts: Map<string, ContactEvent>,
    nowTriggers: Map<string, TriggerEvent>,
    bounce: Map<string, number>,
    first: boolean,
  ): Pair[] {
    const shapes = bodies.map((b) => (b.entity.engine.collider === 'none' ? undefined : this.#shapeOf(b)))
    const pairs: Pair[] = []
    const near = bodies.length >= 32 ? overlappingPairs(shapes, bodies, this.#broad) : undefined
    for (let i = 0; i < bodies.length; i++) {
      const a = bodies[i]
      const sa = shapes[i]
      if (sa === undefined) continue
      const ea = a.entity.engine
      const candidates = near?.[i]
      const end = candidates === undefined ? bodies.length : candidates.length
      for (let k = candidates === undefined ? i + 1 : 0; k < end; k++) {
        const j = candidates === undefined ? k : candidates[k]
        const b = bodies[j]
        const sb = shapes[j]
        if (sb === undefined) continue
        const eb = b.entity.engine
        const trigger = ea.trigger || eb.trigger
        if (!trigger && !a.dynamic && !b.dynamic && ea.rigidbody !== 'kinematic' && eb.rigidbody !== 'kinematic') continue
        if (!layersMatch(ea.layer, ea.mask, eb.layer, eb.mask)) continue
        if (!aabbOverlap(sa.aabb, sb.aabb)) continue
        const key = `${a.entity.order}:${b.entity.order}`
        if (this.#excluded.has(key)) continue
        // Two sleeping bodies keep the contact they slept with.
        if (!trigger && a.asleep && b.asleep) {
          const kept = this.#slept.get(key)
          if (kept !== undefined && this.#prevContacts.has(key)) {
            a.touching.add(b.entity.order)
            b.touching.add(a.entity.order)
            if (!nowContacts.has(key)) nowContacts.set(key, Object.freeze({ ...kept, phase: 'stay' }))
          }
          continue
        }
        const hit = collide(sa, sb)
        if (hit === null) continue
        if (trigger) {
          this.#recordTriggers(nowTriggers, a.entity, b.entity, true)
          continue
        }
        a.touching.add(b.entity.order)
        b.touching.add(a.entity.order)
        if (!a.dynamic && !b.dynamic) {
          this.#recordContact(nowContacts, a.entity, b.entity, hit, hit)
          continue
        }
        if (a.asleep || b.asleep) {
          // A collider that arrives overlapping a sleeping body wakes it.
          if (!this.#prevContacts.has(key)) {
            if (a.asleep) this.#wake(a)
            if (b.asleep) this.#wake(b)
          }
          const m = manifoldOf(sa, sb, hit)
          const deep = deepest(m)
          this.#recordContact(nowContacts, a.entity, b.entity, m, deep)
          pairs.push({ key, a, b, manifold: m, cache: new Map(), points: [], solved: false, nx: m.nx, ny: m.ny, nz: m.nz, mu: 0 })
          continue
        }
        const m = manifoldOf(sa, sb, hit)
        const deep = deepest(m)
        this.#recordContact(nowContacts, a.entity, b.entity, m, deep)
        markGround(a.entity, b.entity, m.ny)
        pairs.push(this.#pair(key, a, b, m, bounce, first))
      }
    }
    return pairs
  }

  #pair(key: string, a: BodyState, b: BodyState, m: ManifoldShape, bounce: Map<string, number>, first: boolean): Pair {
    const ea = a.entity.engine
    const eb = b.entity.engine
    const mu = Math.sqrt(ea.friction * eb.friction)
    const old = this.#warm.get(key)
    const cache: WarmCache = new Map()
    const [t1, t2] = tangents(m.nx, m.ny, m.nz)
    const kinematic = (a.kinematic && !b.carried) || (b.kinematic && !a.carried)
    const points: SolvePoint[] = m.points.map((p) => {
      const rA: Vec3 = [p.px - a.cx, p.py - a.cy, p.pz - a.cz]
      const rB: Vec3 = [p.px - b.cx, p.py - b.cy, p.pz - b.cz]
      const kN = effective(a, m.nx, m.ny, m.nz, rA[0], rA[1], rA[2]) + effective(b, m.nx, m.ny, m.nz, rB[0], rB[1], rB[2])
      const k1 = effective(a, t1[0], t1[1], t1[2], rA[0], rA[1], rA[2]) + effective(b, t1[0], t1[1], t1[2], rB[0], rB[1], rB[2])
      const k2 = effective(a, t2[0], t2[1], t2[2], rA[0], rA[1], rA[2]) + effective(b, t2[0], t2[1], t2[2], rB[0], rB[1], rB[2])
      const prev = old?.get(p.id)
      const imp = prev === undefined ? [0, 0, 0] : [prev[0], prev[1], prev[2]]
      cache.set(p.id, imp)
      const bkey = `${key}:${p.id}`
      let bias = bounce.get(bkey) ?? 0
      if (first) {
        const va = pointVelocity(a, rA[0], rA[1], rA[2], [0, 0, 0], kinematic)
        const vb = pointVelocity(b, rB[0], rB[1], rB[2], [0, 0, 0], kinematic)
        const vn = (va[0] - vb[0]) * m.nx + (va[1] - vb[1]) * m.ny + (va[2] - vb[2]) * m.nz
        const rest = Math.max(ea.bounce, eb.bounce)
        bias = vn < 0 - BOUNCE_THRESHOLD ? rest * 0 - rest * vn : 0
        bounce.set(bkey, bias)
      }
      return {
        rA,
        rB,
        lA: toLocal(a.rot, rA),
        lB: toLocal(b.rot, rB),
        depth: p.depth,
        mN: kN > 0 ? 1 / kN : 0,
        m1: k1 > 0 ? 1 / k1 : 0,
        m2: k2 > 0 ? 1 / k2 : 0,
        bias,
        imp,
      }
    })
    return { key, a, b, manifold: m, cache, points, solved: true, nx: m.nx, ny: m.ny, nz: m.nz, mu, t1, t2, kinematic }
  }

  // Wakes sleeping bodies that touch an awake moving body or share a joint with one, and links bodies into islands.
  #islands(bodies: readonly BodyState[], pairs: Pair[], joints: readonly Joint<BodyState>[]): void {
    const parent = new Map<BodyState, BodyState>()
    const find = (x: BodyState): BodyState => {
      let r = x
      while (parent.get(r) !== undefined && parent.get(r) !== r) r = parent.get(r) as BodyState
      return r
    }
    const union = (x: BodyState, y: BodyState) => {
      const rx = find(x)
      const ry = find(y)
      if (rx !== ry) parent.set(rx, ry)
    }
    for (const b of bodies) if (b.dynamic) parent.set(b, b)
    for (const p of pairs) if (p.a.dynamic && p.b.dynamic) union(p.a, p.b)
    for (const j of joints) if (j.b !== undefined && j.a.dynamic && j.b.dynamic) union(j.a as BodyState, j.b as BodyState)
    for (const b of bodies) if (b.dynamic) b.island = find(b)
    const awake = new Set<BodyState>()
    for (const b of bodies) {
      if (b.dynamic && !b.asleep) awake.add(b.island)
    }
    // A kinematic body that moves wakes what it touches and what is joined to it.
    for (const b of bodies) {
      if (b.dynamic || !b.kinematic) continue
      const moving = b.kvx !== 0 || b.kvy !== 0 || b.kvz !== 0 || b.kwx !== 0 || b.kwy !== 0 || b.kwz !== 0
      if (!moving) continue
      for (const other of bodies) if (other.dynamic && other.touching.has(b.entity.order)) awake.add(other.island)
      for (const j of joints) {
        if (j.a === b && j.b !== undefined && j.b.dynamic) awake.add((j.b as BodyState).island)
        if (j.b === b && j.a.dynamic) awake.add(j.a.island)
      }
    }
    for (const b of bodies) {
      if (b.dynamic && b.asleep && awake.has(b.island)) this.#wake(b)
    }
    for (let i = 0; i < pairs.length; i++) {
      const p = pairs[i]
      if (!p.solved && !p.a.asleep && !p.b.asleep) pairs[i] = this.#pair(p.key, p.a, p.b, p.manifold, new Map(), true)
      else if (p.solved && (p.a.asleep || p.b.asleep)) p.solved = false
    }
  }

  #sleep(bodies: readonly BodyState[]): void {
    const sleepy = new Map<BodyState, boolean>()
    const driven = new Set<BodyState>()
    for (const j of this.#jointList) {
      if (!j.enabled || !j.linked || j.init.kind !== 'hinge' || j.motorSpeed === 0 || j.motorTorque <= 0) continue
      if (!j.a.entity.engine.visible || (j.b !== undefined && !j.b.entity.engine.visible)) continue
      const limit = j.init.limit
      if (limit !== undefined && ((j.motorSpeed > 0 && j.angle >= limit[1] - 1e-3) || (j.motorSpeed < 0 && j.angle <= limit[0] + 1e-3))) continue
      driven.add(j.a)
      if (j.b !== undefined) driven.add(j.b)
    }
    for (const b of bodies) {
      if (!b.dynamic) continue
      if (!b.asleep) {
        const still = !driven.has(b) && b.vx * b.vx + b.vy * b.vy + b.vz * b.vz < SLEEP_SPEED * SLEEP_SPEED && b.wx * b.wx + b.wy * b.wy + b.wz * b.wz < SLEEP_SPIN * SLEEP_SPIN
        b.still = still && b.turns ? b.still + 1 : 0
      }
      const ok = b.turns && (b.asleep || b.still >= SLEEP_TICKS)
      sleepy.set(b.island, (sleepy.get(b.island) ?? true) && ok)
    }
    for (const b of bodies) {
      if (!b.dynamic || b.asleep) continue
      if (sleepy.get(b.island) === true) {
        b.asleep = true
        b.vx = b.vy = b.vz = 0
        b.wx = b.wy = b.wz = 0
        b.rates.fill(0)
        b.rated.fill(0)
        this.#writeRest(b)
      }
    }
  }

  #writeRest(b: BodyState): void {
    const e = b.entity.engine
    const r = b.rot
    e.x = b.cx - (r[0] * b.ox + r[1] * b.oy + r[2] * b.oz) + 0
    e.y = b.cy - (r[3] * b.ox + r[4] * b.oy + r[5] * b.oz) + 0
    e.z = b.cz - (r[6] * b.ox + r[7] * b.oy + r[8] * b.oz) + 0
    if (b.turns) {
      const t = b.locked !== undefined ? { yaw: b.euler[0], pitch: b.euler[1], angle: b.euler[2] } : physicsTurn(b.rot, e)
      e.yaw = t.yaw + 0
      e.pitch = t.pitch + 0
      e.angle = t.angle + 0
    }
  }

  // One nonlinear Gauss-Seidel pass over a contact: pushes each point out along the normal from where the bodies now are.
  #solveContactPosition(p: Pair): void {
    const { a, b } = p
    const n = [p.nx, p.ny, p.nz]
    for (const c of p.points) {
      const rA = toWorld(a.rot, c.lA)
      const rB = toWorld(b.rot, c.lB)
      const dx = a.cx + rA[0] - (b.cx + rB[0])
      const dy = a.cy + rA[1] - (b.cy + rB[1])
      const dz = a.cz + rA[2] - (b.cz + rB[2])
      const depth = c.depth - (dx * n[0] + dy * n[1] + dz * n[2])
      const err = Math.max(0, Math.min(MAX_CORRECTION, depth - PENETRATION_SLOP)) * POSITION_BIAS
      if (err <= 0) continue
      const k = effective(a, n[0], n[1], n[2], rA[0], rA[1], rA[2]) + effective(b, n[0], n[1], n[2], rB[0], rB[1], rB[2])
      if (!(k > 0)) continue
      const j = err / k
      moveBy(a, n[0] * j, n[1] * j, n[2] * j, rA, (body, x, y, z) => this.#turn(body as BodyState, x, y, z))
      moveBy(b, 0 - n[0] * j, 0 - n[1] * j, 0 - n[2] * j, rB, (body, x, y, z) => this.#turn(body as BodyState, x, y, z))
    }
  }

  overlap(query: QueryShape, options?: QueryOptions): readonly OverlapHit[] {
    const qShape = shapeOfQuery(query)
    const hits: OverlapHit[] = []
    const candidates = this.#queryCandidates(options, false)
    for (const entity of candidates) {
      const shape = shapeOfEntity(entity, this.#models)
      if (!aabbOverlap(qShape.aabb, shape.aabb)) continue
      const m = collide(qShape, shape)
      if (m === null) continue
      hits.push(
        Object.freeze({
          entity: entity.name,
          normal: pt(m.nx, m.ny, m.nz),
          point: pt(m.px, m.py, m.pz),
          depth: m.depth,
          trigger: entity.engine.trigger,
        }),
      )
    }
    return Object.freeze(hits)
  }

  raycast(origin: Point3, direction: Point3, options?: RaycastOptions): RaycastHit | null {
    const hits = this.raycastAll(origin, direction, options)
    return hits[0] ?? null
  }

  raycastAll(origin: Point3, direction: Point3, options?: RaycastOptions): readonly RaycastHit[] {
    const o = checkVec3(origin, 'origin')
    const d = checkVec3(direction, 'direction')
    let { x, y, z } = d
    let len = Math.sqrt(x * x + y * y + z * z)
    // Scale only extreme directions, so ordinary rays keep the same floating-point result.
    if (len < EPSILON || !Number.isFinite(len)) {
      const scale = Math.max(Math.abs(x), Math.abs(y), Math.abs(z))
      if (scale === 0) throw new GameError('raycast direction must have non-zero length')
      x /= scale
      y /= scale
      z /= scale
      len = Math.sqrt(x * x + y * y + z * z)
    }
    const dx = x / len
    const dy = y / len
    const dz = z / len
    const maxDist = maxDistance(options?.maxDistance)
    const candidates = this.#queryCandidates(options, false)
    return raycastCandidates(o, dx, dy, dz, maxDist, candidates, this.#models, true)
  }

  sweep(query: QueryShape, displacement: Point3, options?: QueryOptions): SweepHit | null {
    const qShape = shapeOfQuery(query)
    const disp = checkVec3(displacement, 'displacement')
    const candidates = this.#queryCandidates(options, false)
    const shapes = candidates.map((entity) => ({ entity, shape: shapeOfEntity(entity, this.#models) }))
    return sweepShape(qShape, disp, shapes)
  }

  slide(query: QueryShape, displacement: Point3, options?: SlideOptions): SlideResult {
    const qShape = shapeOfQuery(query)
    const disp = checkVec3(displacement, 'displacement')
    const candidates = this.#queryCandidates(options, false)
    const shapes = candidates.map((entity) => ({ entity, shape: shapeOfEntity(entity, this.#models) }))
    return slideShape(qShape, disp, shapes, options)
  }

  moveAndSlide(ref: EntityRef, displacement: Point3, options?: SlideOptions): SlideResult {
    const entity = this.#resolveBody(ref, 'moveAndSlide')
    if (entity.engine.collider === 'none') throw new GameError(`entity "${entity.name}" has no collider for moveAndSlide`)
    const disp = checkVec3(displacement, 'displacement')
    const startShape = shapeOfEntity(entity, this.#models)
    const ignore = options?.ignore === undefined ? [entity.name] : Array.isArray(options.ignore) ? [...options.ignore, entity.name] : [options.ignore, entity.name]
    const candidates = this.#queryCandidates({ ...options, mask: options?.mask ?? entity.engine.mask, ignore }, false).filter((other) =>
      layersMatch(entity.engine.layer, options?.mask ?? entity.engine.mask, other.engine.layer, other.engine.mask),
    )
    const shapes = candidates.map((other) => ({ entity: other, shape: shapeOfEntity(other, this.#models) }))
    const res = slideShape(startShape, disp, shapes, options)
    const position = checkVec3({ x: entity.engine.x + res.moved.x, y: entity.engine.y + res.moved.y, z: entity.engine.z + res.moved.z }, `moveAndSlide: position of "${entity.name}"`)
    entity.engine.x = position.x
    entity.engine.y = position.y
    entity.engine.z = position.z
    entity.engine.grounded = res.grounded
    const groundHit = res.hits.find((h) => h.normal.y > GROUND_THRESHOLD)
    entity.engine.groundedOn = groundHit ? groundHit.entity : ''
    return Object.freeze({
      position: pt(entity.engine.x, entity.engine.y, entity.engine.z),
      moved: res.moved,
      hits: res.hits,
      grounded: res.grounded,
    })
  }

  pick(point: Point, options?: PickOptions): RaycastHit | null {
    if (typeof point !== 'object' || point === null || typeof point.x !== 'number' || !Number.isFinite(point.x) || typeof point.y !== 'number' || !Number.isFinite(point.y)) {
      throw new GameError(`pick point must be { x, y } of finite numbers, got ${show(point)}`)
    }
    const eye = this.#resolveEye(options?.camera)
    const { origin, direction } = ray(eye, point)
    const maxDist = maxDistance(options?.maxDistance)
    // Orthographic cameras look both behind and ahead along their axis; start the pick ray behind the camera so objects at z=0 in front or behind can be hit.
    const start =
      eye.lens === 'orthographic'
        ? pt(origin.x - direction.x * maxDist, origin.y - direction.y * maxDist, origin.z - direction.z * maxDist)
        : origin
    const limit = eye.lens === 'orthographic' ? maxDist * 2 : maxDist
    const includeNonColliders = options?.includeNonColliders ?? false
    this.#checkModels(includeNonColliders)
    const candidates = this.#queryCandidates(options, includeNonColliders)
    if (eye.lens === 'orthographic' && maxDist > 10_000) {
      return raycastCandidates(origin, direction.x, direction.y, direction.z, maxDist, candidates, this.#models, !includeNonColliders, true)[0] ?? null
    }
    const hits = raycastCandidates(start, direction.x, direction.y, direction.z, limit, candidates, this.#models, !includeNonColliders)
    const hit = hits[0] ?? null
    if (hit === null || eye.lens !== 'orthographic') return hit
    return Object.freeze({ ...hit, distance: hit.distance - maxDist + 0 })
  }

  #resolveBody(ref: EntityRef, what: string): Stored {
    let entity: Stored | undefined
    if (typeof ref === 'string') entity = this.#byName.get(ref)
    else if (typeof ref === 'object' && ref !== null) entity = storedOf(ref) ?? this.#byName.get(ref.name)
    if (entity === undefined || entity.gate !== this.#all[0]?.gate) throw new GameError(`${what}: unknown entity ${show(ref)}`)
    if (!entity.hasPhysics) throw new GameError(`${what}: entity "${entity.name}" has no rigidbody or collider`)
    if (!isOpen(entity)) throw new GameError(`entity "${entity.name}" is read-only here; only start and update change the game`)
    return entity
  }

  #resolveEye(cam: PickOptions['camera']): Eye {
    if (cam === undefined) return eyeOf(this.#all)
    if (typeof cam === 'object' && cam !== null && 'lens' in cam && 'fov' in cam && 'zoom' in cam) {
      return { ...cam, name: '' }
    }
    let entity: Stored | undefined
    if (typeof cam === 'string') entity = this.#byName.get(cam)
    else if (typeof cam === 'object' && cam !== null) entity = storedOf(cam) ?? this.#byName.get(cam.name)
    if (entity === undefined || entity.kind !== 'camera') throw new GameError(`pick: ${show(cam)} is not a camera entity`)
    return cameraOf(entity)
  }

  #queryCandidates(options: QueryOptions | undefined, includeNonColliders: boolean): Stored[] {
    this.#checkModels(includeNonColliders)
    // JavaScript's bitwise operators, like ~2 or 1 << 31, give signed 32-bit masks.
    const mask = options?.mask ?? 0xffffffff
    if (typeof mask !== 'number' || !Number.isInteger(mask) || mask < -0x80000000 || mask > 0xffffffff) {
      throw new GameError(`mask must be a 32-bit integer, got ${show(mask)}`)
    }
    const includeTriggers = options?.includeTriggers ?? false
    const ignoreSet = new Set<string>()
    if (options?.ignore !== undefined) {
      const list = Array.isArray(options.ignore) ? options.ignore : [options.ignore]
      for (const item of list) {
        if (item === null || item === undefined) continue
        const name: unknown = typeof item === 'string' ? item : typeof item === 'object' ? item.name : undefined
        if (typeof name !== 'string') throw new GameError(`ignore takes entity names or entities, got ${show(item)}`)
        ignoreSet.add(name)
      }
    }
    const filter = options?.filter
    const out: Stored[] = []
    for (const entity of this.#all) {
      if (entity.owner !== undefined || !entity.engine.visible) continue
      if (entity.kind === 'camera' || entity.kind === 'light' || entity.engine.hud) continue
      if (ignoreSet.has(entity.name)) continue
      const hasCol = entity.hasPhysics && entity.engine.collider !== 'none'
      if (!hasCol && !includeNonColliders) continue
      if (!hasCol && entity.kind !== 'shape' && entity.kind !== 'model') continue
      if (hasCol) {
        if (entity.engine.trigger && !includeTriggers) continue
        if ((entity.engine.layer & mask) === 0) continue
      }
      if (filter !== undefined && !filter(entity.name)) continue
      out.push(entity)
    }
    return out
  }
}

function layersMatch(layerA: number, maskA: number, layerB: number, maskB: number): boolean {
  return (layerA & maskB) !== 0 && (layerB & maskA) !== 0
}

function maxDistance(value: number | undefined): number {
  const distance = value ?? 1000
  if (typeof distance !== 'number' || !Number.isFinite(distance) || distance <= 0) {
    throw new GameError(`maxDistance must be a positive finite number, got ${show(distance)}`)
  }
  return distance
}

function checkVec3(v: unknown, what: string): Point3 {
  if (typeof v !== 'object' || v === null) throw new GameError(`${what} must be { x, y, z }, got ${show(v)}`)
  const x = (v as Record<string, unknown>).x
  const y = (v as Record<string, unknown>).y
  const z = (v as Record<string, unknown>).z
  if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y) || typeof z !== 'number' || !Number.isFinite(z)) {
    throw new GameError(`${what} must be { x, y, z } of finite numbers, got ${show(v)}`)
  }
  return pt(x, y, z)
}

interface BroadPhase {
  readonly order: number[]
  readonly starts: number[]
  readonly ends: number[]
  readonly fixed: boolean[]
  readonly pairs: number[][]
}

// For each body, the later bodies whose bounds overlap its own, in the order of the bodies; undefined when a bound isn't finite or most pairs overlap, so every pair is checked.
function overlappingPairs(shapes: readonly (WorldShape | undefined)[], bodies: readonly Pick<BodyState, 'entity' | 'dynamic'>[], scratch: BroadPhase, mode: 'rigid' | 'linear' | 'events' = 'rigid'): number[][] | undefined {
  const { order, starts, ends, fixed, pairs: out } = scratch
  order.length = 0
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  let moving = 0
  for (let i = 0; i < shapes.length; i++) {
    const body = bodies[i]
    const e = body.entity.engine
    fixed[i] = !e.trigger && (mode === 'events' ? e.rigidbody !== 'kinematic' : !body.dynamic && (mode === 'linear' || e.rigidbody !== 'kinematic'))
    const a = shapes[i]?.aabb
    if (a === undefined) continue
    if (!Number.isFinite(a.minX) || !Number.isFinite(a.maxX) || !Number.isFinite(a.minY) || !Number.isFinite(a.maxY) || !Number.isFinite(a.minZ) || !Number.isFinite(a.maxZ)) return undefined
    order.push(i)
    if (!fixed[i]) moving++
    if (a.minX < minX) minX = a.minX
    if (a.minY < minY) minY = a.minY
    if (a.minZ < minZ) minZ = a.minZ
    if (a.maxX > maxX) maxX = a.maxX
    if (a.maxY > maxY) maxY = a.maxY
    if (a.maxZ > maxZ) maxZ = a.maxZ
  }
  if (moving === 0) {
    for (let i = 0; i < shapes.length; i++) {
      if (out[i] === undefined) out[i] = []
      else out[i].length = 0
    }
    return out
  }
  // Sorting costs more than it saves when most bodies overlap most others.
  const samples = Math.min(6, order.length)
  let checked = 0
  let overlapped = 0
  for (let k = 0; k < samples; k++) {
    const i = order[Math.floor((k * order.length) / samples)]
    const a = shapes[i]!.aabb
    for (let q = 0; q < order.length; q++) {
      const j = order[q]
      if (i === j) continue
      checked++
      if (!(fixed[i] && fixed[j]) && aabbOverlap(a, shapes[j]!.aabb)) overlapped++
    }
  }
  if (overlapped > checked * 0.5) return undefined
  const x = maxX - minX
  const y = maxY - minY
  const z = maxZ - minZ
  const axis = x >= y && x >= z ? 0 : y >= z ? 1 : 2
  for (let i = 0; i < shapes.length; i++) {
    const a = shapes[i]?.aabb
    starts[i] = a === undefined ? 0 : axis === 0 ? a.minX : axis === 1 ? a.minY : a.minZ
    ends[i] = a === undefined ? 0 : axis === 0 ? a.maxX : axis === 1 ? a.maxY : a.maxZ
    if (out[i] === undefined) out[i] = []
    else out[i].length = 0
  }
  order.sort((a, b) => starts[a] - starts[b] || a - b)
  for (let p = 0; p < order.length; p++) {
    const i = order[p]
    const a = shapes[i]!.aabb
    for (let q = p + 1; q < order.length; q++) {
      const j = order[q]
      if (starts[j] > ends[i]) break
      if (fixed[i] && fixed[j]) continue
      if (aabbOverlap(a, shapes[j]!.aabb)) {
        if (i < j) out[i].push(j)
        else out[j].push(i)
      }
    }
  }
  for (let i = 0; i < shapes.length; i++) {
    const list = out[i]
    for (let k = 1; k < list.length; k++) {
      if (list[k - 1] > list[k]) {
        list.sort((a, b) => a - b)
        break
      }
    }
  }
  return out
}

function aabbOverlap(a: Aabb, b: Aabb): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY && a.minZ <= b.maxZ && a.maxZ >= b.minZ
}

// The collider's center in the entity's frame: colliderOffset, plus the model's bounds center when the collider takes the model's size.
function centerOf(entity: Stored, models: Models | undefined): [number, number, number] {
  const e = entity.engine
  const off = e.colliderOffset
  if (entity.kind === 'model' && !(entity.hasPhysics && e.colliderSize !== null)) {
    const info = models?.[e.model]
    if (info && (info.bounds.size.x > 0 || info.bounds.size.y > 0 || info.bounds.size.z > 0)) {
      const { min, max } = info.bounds
      return [off.x + ((min.x + max.x) / 2) * e.w, off.y + ((min.y + max.y) / 2) * e.h, off.z + ((min.z + max.z) / 2) * e.d]
    }
  }
  return [off.x, off.y, off.z]
}

function shapeOfEntity(entity: Stored, models: Models | undefined): WorldShape {
  const e = entity.engine
  const rot = matrixOf(e)
  const off = centerOf(entity, models)
  const cx = e.x + rot[0] * off[0] + rot[1] * off[1] + rot[2] * off[2]
  const cy = e.y + rot[3] * off[0] + rot[4] * off[1] + rot[5] * off[2]
  const cz = e.z + rot[6] * off[0] + rot[7] * off[1] + rot[8] * off[2]
  return shapeAt(entity, models, cx, cy, cz, rot)
}

// The shape of a body where the solver has it.
function shapeOfBody(b: BodyState, models: Models | undefined): WorldShape {
  return shapeAt(b.entity, models, b.cx, b.cy, b.cz, b.rot)
}

function shapeAt(entity: Stored, models: Models | undefined, cx: number, cy: number, cz: number, rot: Mat3): WorldShape {
  const e = entity.engine

  let w = e.w
  let h = e.h
  let d = e.d
  if (entity.hasPhysics && e.colliderSize !== null) {
    w = e.colliderSize.x
    h = e.colliderSize.y
    d = e.colliderSize.z
  } else if (entity.kind === 'model') {
    const info = models?.[e.model]
    if (info && (info.bounds.size.x > 0 || info.bounds.size.y > 0 || info.bounds.size.z > 0)) {
      w = Math.max(1e-4, info.bounds.size.x * e.w)
      h = Math.max(1e-4, info.bounds.size.y * e.h)
      d = Math.max(1e-4, info.bounds.size.z * e.d)
    }
  } else if (entity.kind === 'shape' && (e.shape === 'square' || e.shape === 'circle' || e.shape === 'triangle')) {
    d = Math.min(e.d, 0.01)
  }

  const kind = entity.hasPhysics && e.collider !== 'none' ? e.collider : entity.kind === 'shape' && e.shape === 'sphere' ? 'sphere' : entity.kind === 'shape' && e.shape === 'cylinder' ? 'cylinder' : 'box'

  switch (kind) {
    case 'sphere':
      return makeSphere(cx, cy, cz, Math.max(w, h, d) * 0.5)
    case 'capsule': {
      const r = Math.max(w, d) * 0.5
      const halfSeg = Math.max(0, h * 0.5 - r)
      return makeCapsule(cx, cy, cz, r, halfSeg, rot)
    }
    case 'cylinder':
      return makeCylinder(cx, cy, cz, Math.max(w, d) * 0.5, h * 0.5, rot)
    case 'box':
      return makeBox(cx, cy, cz, w * 0.5, h * 0.5, d * 0.5, rot)
  }
}

function shapeOfQuery(q: QueryShape): WorldShape {
  if (typeof q !== 'object' || q === null) throw new GameError(`query shape must be an object, got ${show(q)}`)
  const cx = q.x
  const cy = q.y
  const cz = q.z
  if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cz)) throw new GameError(`query shape position must be finite numbers, got ${show(q)}`)
  switch (q.shape) {
    case 'sphere':
      if (!(q.radius > 0 && Number.isFinite(q.radius))) throw new GameError(`sphere radius must be positive, got ${show(q.radius)}`)
      return makeSphere(cx, cy, cz, q.radius)
    case 'box': {
      if (!(q.w > 0 && q.h > 0 && q.d > 0 && Number.isFinite(q.w) && Number.isFinite(q.h) && Number.isFinite(q.d))) {
        throw new GameError(`box w, h, d must be positive, got ${show(q)}`)
      }
      const rot = queryTurn(q)
      return makeBox(cx, cy, cz, q.w * 0.5, q.h * 0.5, q.d * 0.5, rot)
    }
    case 'capsule': {
      if (!(q.radius > 0 && q.height > 0 && Number.isFinite(q.radius) && Number.isFinite(q.height))) {
        throw new GameError(`capsule radius and height must be positive, got ${show(q)}`)
      }
      const rot = queryTurn(q)
      return makeCapsule(cx, cy, cz, q.radius, Math.max(0, q.height * 0.5 - q.radius), rot)
    }
    case 'cylinder': {
      if (!(q.radius > 0 && q.height > 0 && Number.isFinite(q.radius) && Number.isFinite(q.height))) {
        throw new GameError(`cylinder radius and height must be positive, got ${show(q)}`)
      }
      const rot = queryTurn(q)
      return makeCylinder(cx, cy, cz, q.radius, q.height * 0.5, rot)
    }
    default:
      throw new GameError(`unknown query shape ${show((q as { shape?: unknown }).shape)}; use "box", "sphere", "capsule", or "cylinder"`)
  }
}

function queryTurn(q: { readonly angle?: number; readonly yaw?: number; readonly pitch?: number }): Mat3 {
  const turn = { angle: q.angle ?? 0, yaw: q.yaw ?? 0, pitch: q.pitch ?? 0 }
  for (const [name, value] of Object.entries(turn)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new GameError(`query shape ${name} must be a finite number, got ${show(value)}`)
  }
  return matrixOf(turn)
}

function makeBox(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, rot: Mat3): BoxShape {
  const ex = Math.abs(rot[0]) * hx + Math.abs(rot[1]) * hy + Math.abs(rot[2]) * hz
  const ey = Math.abs(rot[3]) * hx + Math.abs(rot[4]) * hy + Math.abs(rot[5]) * hz
  const ez = Math.abs(rot[6]) * hx + Math.abs(rot[7]) * hy + Math.abs(rot[8]) * hz
  return { kind: 'box', cx, cy, cz, hx, hy, hz, rot, aabb: { minX: cx - ex, minY: cy - ey, minZ: cz - ez, maxX: cx + ex, maxY: cy + ey, maxZ: cz + ez } }
}

function makeSphere(cx: number, cy: number, cz: number, r: number): SphereShape {
  return { kind: 'sphere', cx, cy, cz, r, aabb: { minX: cx - r, minY: cy - r, minZ: cz - r, maxX: cx + r, maxY: cy + r, maxZ: cz + r } }
}

function makeCapsule(cx: number, cy: number, cz: number, r: number, halfSeg: number, rot: Mat3): CapsuleShape {
  const ax = rot[1]
  const ay = rot[4]
  const az = rot[7]
  const ex = Math.abs(ax) * halfSeg + r
  const ey = Math.abs(ay) * halfSeg + r
  const ez = Math.abs(az) * halfSeg + r
  return { kind: 'capsule', cx, cy, cz, r, halfSeg, ax, ay, az, aabb: { minX: cx - ex, minY: cy - ey, minZ: cz - ez, maxX: cx + ex, maxY: cy + ey, maxZ: cz + ez } }
}

function makeCylinder(cx: number, cy: number, cz: number, r: number, halfH: number, rot: Mat3): CylinderShape {
  const ax = rot[1]
  const ay = rot[4]
  const az = rot[7]
  const ex = Math.abs(ax) * halfH + Math.sqrt(Math.max(0, 1 - ax * ax)) * r
  const ey = Math.abs(ay) * halfH + Math.sqrt(Math.max(0, 1 - ay * ay)) * r
  const ez = Math.abs(az) * halfH + Math.sqrt(Math.max(0, 1 - az * az)) * r
  return { kind: 'cylinder', cx, cy, cz, r, halfH, ax, ay, az, rot, aabb: { minX: cx - ex, minY: cy - ey, minZ: cz - ez, maxX: cx + ex, maxY: cy + ey, maxZ: cz + ez } }
}

function translateShape(shape: WorldShape, dx: number, dy: number, dz: number): WorldShape {
  switch (shape.kind) {
    case 'box':
      return makeBox(shape.cx + dx, shape.cy + dy, shape.cz + dz, shape.hx, shape.hy, shape.hz, shape.rot)
    case 'sphere':
      return makeSphere(shape.cx + dx, shape.cy + dy, shape.cz + dz, shape.r)
    case 'capsule': {
      const cx = shape.cx + dx
      const cy = shape.cy + dy
      const cz = shape.cz + dz
      const ex = Math.abs(shape.ax) * shape.halfSeg + shape.r
      const ey = Math.abs(shape.ay) * shape.halfSeg + shape.r
      const ez = Math.abs(shape.az) * shape.halfSeg + shape.r
      return { ...shape, cx, cy, cz, aabb: { minX: cx - ex, minY: cy - ey, minZ: cz - ez, maxX: cx + ex, maxY: cy + ey, maxZ: cz + ez } }
    }
    case 'cylinder':
      return makeCylinder(shape.cx + dx, shape.cy + dy, shape.cz + dz, shape.r, shape.halfH, shape.rot)
  }
}

function flip(m: Manifold | null): Manifold | null {
  return m === null ? null : { nx: -m.nx, ny: -m.ny, nz: -m.nz, px: m.px, py: m.py, pz: m.pz, depth: m.depth }
}

// Returns manifold with normal pointing from B to A.
function collide(a: WorldShape, b: WorldShape): Manifold | null {
  switch (a.kind) {
    case 'sphere':
      switch (b.kind) {
        case 'sphere':
          return sphereSphere(a, b)
        case 'box':
          return sphereBox(a, b)
        case 'capsule':
          return sphereCapsule(a, b)
        case 'cylinder':
          return sphereCylinder(a, b)
      }
    case 'box':
      switch (b.kind) {
        case 'sphere':
          return flip(sphereBox(b, a))
        case 'box':
          return boxBox(a, b)
        case 'capsule':
          return convexHit(a, b)
        case 'cylinder':
          return convexHit(a, b)
      }
    case 'capsule':
      switch (b.kind) {
        case 'sphere':
          return flip(sphereCapsule(b, a))
        case 'box':
          return convexHit(a, b)
        case 'capsule':
          return capsuleCapsule(a, b)
        case 'cylinder':
          return convexHit(a, b)
      }
    case 'cylinder':
      switch (b.kind) {
        case 'sphere':
          return flip(sphereCylinder(b, a))
        case 'box':
          return convexHit(a, b)
        case 'capsule':
          return convexHit(a, b)
        case 'cylinder':
          return convexHit(a, b)
      }
  }
}

function sphereSphere(a: SphereShape, b: SphereShape): Manifold | null {
  const dx = a.cx - b.cx
  const dy = a.cy - b.cy
  const dz = a.cz - b.cz
  const sumR = a.r + b.r
  const distSq = dx * dx + dy * dy + dz * dz
  if (distSq >= sumR * sumR) return null
  const dist = Math.sqrt(distSq)
  if (dist < EPSILON) return { nx: 0, ny: 1, nz: 0, px: b.cx, py: b.cy + b.r, pz: b.cz, depth: sumR }
  const nx = dx / dist
  const ny = dy / dist
  const nz = dz / dist
  const depth = sumR - dist
  return { nx, ny, nz, px: b.cx + nx * b.r, py: b.cy + ny * b.r, pz: b.cz + nz * b.r, depth }
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function sphereBox(s: SphereShape, b: BoxShape): Manifold | null {
  const r = b.rot
  const dx = s.cx - b.cx
  const dy = s.cy - b.cy
  const dz = s.cz - b.cz
  // Sphere center in box local space (multiply by R^T).
  const lx = r[0] * dx + r[3] * dy + r[6] * dz
  const ly = r[1] * dx + r[4] * dy + r[7] * dz
  const lz = r[2] * dx + r[5] * dy + r[8] * dz
  const qx = clamp(lx, -b.hx, b.hx)
  const qy = clamp(ly, -b.hy, b.hy)
  const qz = clamp(lz, -b.hz, b.hz)
  const ex = lx - qx
  const ey = ly - qy
  const ez = lz - qz
  const distSq = ex * ex + ey * ey + ez * ez
  if (distSq >= s.r * s.r) return null
  let lnx: number
  let lny: number
  let lnz: number
  let depth: number
  if (distSq > 1e-12) {
    const dist = Math.sqrt(distSq)
    lnx = ex / dist
    lny = ey / dist
    lnz = ez / dist
    depth = s.r - dist
  } else {
    // Center inside box: push out along nearest face.
    const penX = b.hx - Math.abs(lx)
    const penY = b.hy - Math.abs(ly)
    const penZ = b.hz - Math.abs(lz)
    if (penX <= penY && penX <= penZ) {
      lnx = lx >= 0 ? 1 : -1
      lny = 0
      lnz = 0
      depth = penX + s.r
    } else if (penY <= penZ) {
      lnx = 0
      lny = ly >= 0 ? 1 : -1
      lnz = 0
      depth = penY + s.r
    } else {
      lnx = 0
      lny = 0
      lnz = lz >= 0 ? 1 : -1
      depth = penZ + s.r
    }
  }
  const nx = r[0] * lnx + r[1] * lny + r[2] * lnz
  const ny = r[3] * lnx + r[4] * lny + r[5] * lnz
  const nz = r[6] * lnx + r[7] * lny + r[8] * lnz
  const px = b.cx + r[0] * qx + r[1] * qy + r[2] * qz
  const py = b.cy + r[3] * qx + r[4] * qy + r[5] * qz
  const pz = b.cz + r[6] * qx + r[7] * qy + r[8] * qz
  return { nx, ny, nz, px, py, pz, depth }
}

function boxBox(a: BoxShape, b: BoxShape): Manifold | null {
  const ra = a.rot
  const rb = b.rot
  // Axis vectors of A and B (columns of row-major matrices).
  const ax0 = ra[0], ay0 = ra[3], az0 = ra[6]
  const ax1 = ra[1], ay1 = ra[4], az1 = ra[7]
  const ax2 = ra[2], ay2 = ra[5], az2 = ra[8]
  const bx0 = rb[0], by0 = rb[3], bz0 = rb[6]
  const bx1 = rb[1], by1 = rb[4], bz1 = rb[7]
  const bx2 = rb[2], by2 = rb[5], bz2 = rb[8]
  const axesA: readonly [number, number, number][] = [[ax0, ay0, az0], [ax1, ay1, az1], [ax2, ay2, az2]]
  const axesB: readonly [number, number, number][] = [[bx0, by0, bz0], [bx1, by1, bz1], [bx2, by2, bz2]]

  const tx = a.cx - b.cx
  const ty = a.cy - b.cy
  const tz = a.cz - b.cz

  let minPen = Number.POSITIVE_INFINITY
  let bestNx = 0
  let bestNy = 1
  let bestNz = 0

  const testAxis = (lx: number, ly: number, lz: number, isEdge: boolean): boolean => {
    const lenSq = lx * lx + ly * ly + lz * lz
    if (lenSq < 1e-12) return true
    const invLen = 1 / Math.sqrt(lenSq)
    const ux = lx * invLen
    const uy = ly * invLen
    const uz = lz * invLen
    const projA =
      Math.abs(ux * ax0 + uy * ay0 + uz * az0) * a.hx +
      Math.abs(ux * ax1 + uy * ay1 + uz * az1) * a.hy +
      Math.abs(ux * ax2 + uy * ay2 + uz * az2) * a.hz
    const projB =
      Math.abs(ux * bx0 + uy * by0 + uz * bz0) * b.hx +
      Math.abs(ux * bx1 + uy * by1 + uz * bz1) * b.hy +
      Math.abs(ux * bx2 + uy * by2 + uz * bz2) * b.hz
    const dist = tx * ux + ty * uy + tz * uz
    const pen = projA + projB - Math.abs(dist)
    if (pen <= 0) return false
    // Slight bias favoring face axes over edge axes avoids jitter on flat resting surfaces.
    const scored = isEdge ? pen * 1.05 + 1e-4 : pen
    if (scored < minPen) {
      minPen = pen
      const sign = dist >= 0 ? 1 : -1
      bestNx = ux * sign
      bestNy = uy * sign
      bestNz = uz * sign
    }
    return true
  }

  for (let i = 0; i < 3; i++) if (!testAxis(axesA[i][0], axesA[i][1], axesA[i][2], false)) return null
  for (let i = 0; i < 3; i++) if (!testAxis(axesB[i][0], axesB[i][1], axesB[i][2], false)) return null
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const cx = axesA[i][1] * axesB[j][2] - axesA[i][2] * axesB[j][1]
      const cy = axesA[i][2] * axesB[j][0] - axesA[i][0] * axesB[j][2]
      const cz = axesA[i][0] * axesB[j][1] - axesA[i][1] * axesB[j][0]
      if (!testAxis(cx, cy, cz, true)) return null
    }
  }
  // Approximate contact point on B's face closest to A's center.
  const dx = a.cx - b.cx
  const dy = a.cy - b.cy
  const dz = a.cz - b.cz
  const lbx = clamp(rb[0] * dx + rb[3] * dy + rb[6] * dz, -b.hx, b.hx)
  const lby = clamp(rb[1] * dx + rb[4] * dy + rb[7] * dz, -b.hy, b.hy)
  const lbz = clamp(rb[2] * dx + rb[5] * dy + rb[8] * dz, -b.hz, b.hz)
  const px = b.cx + rb[0] * lbx + rb[1] * lby + rb[2] * lbz
  const py = b.cy + rb[3] * lbx + rb[4] * lby + rb[5] * lbz
  const pz = b.cz + rb[6] * lbx + rb[7] * lby + rb[8] * lbz
  return { nx: bestNx, ny: bestNy, nz: bestNz, px, py, pz, depth: minPen }
}

function sphereCapsule(s: SphereShape, c: CapsuleShape): Manifold | null {
  const dx = s.cx - c.cx
  const dy = s.cy - c.cy
  const dz = s.cz - c.cz
  const t = clamp(dx * c.ax + dy * c.ay + dz * c.az, -c.halfSeg, c.halfSeg)
  const qx = c.cx + c.ax * t
  const qy = c.cy + c.ay * t
  const qz = c.cz + c.az * t
  return sphereSphere(s, makeSphere(qx, qy, qz, c.r))
}

function capsuleCapsule(a: CapsuleShape, b: CapsuleShape): Manifold | null {
  const p1x = a.cx - a.ax * a.halfSeg
  const p1y = a.cy - a.ay * a.halfSeg
  const p1z = a.cz - a.az * a.halfSeg
  const d1x = a.ax * 2 * a.halfSeg
  const d1y = a.ay * 2 * a.halfSeg
  const d1z = a.az * 2 * a.halfSeg
  const p2x = b.cx - b.ax * b.halfSeg
  const p2y = b.cy - b.ay * b.halfSeg
  const p2z = b.cz - b.az * b.halfSeg
  const d2x = b.ax * 2 * b.halfSeg
  const d2y = b.ay * 2 * b.halfSeg
  const d2z = b.az * 2 * b.halfSeg
  const rx = p1x - p2x
  const ry = p1y - p2y
  const rz = p1z - p2z
  const len1 = d1x * d1x + d1y * d1y + d1z * d1z
  const len2 = d2x * d2x + d2y * d2y + d2z * d2z
  const f = d2x * rx + d2y * ry + d2z * rz
  let s = 0
  let t = 0
  if (len1 <= 1e-12 && len2 <= 1e-12) {
    s = 0
    t = 0
  } else if (len1 <= 1e-12) {
    s = 0
    t = clamp(f / len2, 0, 1)
  } else {
    const c = d1x * rx + d1y * ry + d1z * rz
    if (len2 <= 1e-12) {
      t = 0
      s = clamp(-c / len1, 0, 1)
    } else {
      const bDot = d1x * d2x + d1y * d2y + d1z * d2z
      const denom = len1 * len2 - bDot * bDot
      s = denom !== 0 ? clamp((bDot * f - c * len2) / denom, 0, 1) : 0
      t = (bDot * s + f) / len2
      if (t < 0) {
        t = 0
        s = clamp(-c / len1, 0, 1)
      } else if (t > 1) {
        t = 1
        s = clamp((bDot - c) / len1, 0, 1)
      }
    }
  }
  return sphereSphere(makeSphere(p1x + d1x * s, p1y + d1y * s, p1z + d1z * s, a.r), makeSphere(p2x + d2x * t, p2y + d2y * t, p2z + d2z * t, b.r))
}

function sphereCylinder(s: SphereShape, c: CylinderShape): Manifold | null {
  const r = c.rot
  const dx = s.cx - c.cx
  const dy = s.cy - c.cy
  const dz = s.cz - c.cz
  const lx = r[0] * dx + r[3] * dy + r[6] * dz
  const ly = r[1] * dx + r[4] * dy + r[7] * dz
  const lz = r[2] * dx + r[5] * dy + r[8] * dz
  const radSq = lx * lx + lz * lz
  const rad = Math.sqrt(radSq)
  const qy = clamp(ly, -c.halfH, c.halfH)
  const scale = rad > c.r ? c.r / rad : 1
  const qx = lx * scale
  const qz = lz * scale
  const ex = lx - qx
  const ey = ly - qy
  const ez = lz - qz
  const distSq = ex * ex + ey * ey + ez * ez
  if (distSq >= s.r * s.r) return null
  let lnx: number
  let lny: number
  let lnz: number
  let depth: number
  if (distSq > 1e-12) {
    const dist = Math.sqrt(distSq)
    lnx = ex / dist
    lny = ey / dist
    lnz = ez / dist
    depth = s.r - dist
  } else {
    const penR = c.r - rad
    const penY = c.halfH - Math.abs(ly)
    if (penY <= penR) {
      lnx = 0
      lny = ly >= 0 ? 1 : -1
      lnz = 0
      depth = penY + s.r
    } else if (rad > 1e-12) {
      lnx = lx / rad
      lny = 0
      lnz = lz / rad
      depth = penR + s.r
    } else {
      lnx = 1
      lny = 0
      lnz = 0
      depth = penR + s.r
    }
  }
  const nx = r[0] * lnx + r[1] * lny + r[2] * lnz
  const ny = r[3] * lnx + r[4] * lny + r[5] * lnz
  const nz = r[6] * lnx + r[7] * lny + r[8] * lnz
  const px = c.cx + r[0] * qx + r[1] * qy + r[2] * qz
  const py = c.cy + r[3] * qx + r[4] * qy + r[5] * qz
  const pz = c.cz + r[6] * qx + r[7] * qy + r[8] * qz
  return { nx, ny, nz, px, py, pz, depth }
}

function raycastCandidates(
  origin: Point3,
  dx: number,
  dy: number,
  dz: number,
  maxDist: number,
  candidates: readonly Stored[],
  models: Models | undefined,
  onlyColliders: boolean,
  orthographic = false,
): readonly RaycastHit[] {
  const hits: RaycastHit[] = []
  for (const entity of candidates) {
    const shape = shapeOfEntity(entity, models)
    let from = origin
    let reach = maxDist
    let offset = 0
    if (orthographic || maxDist > 10_000) {
      const a = shape.aabb
      const size = Math.max(a.maxX - a.minX, a.maxY - a.minY, a.maxZ - a.minZ)
      const along = (shape.cx - origin.x) * dx + (shape.cy - origin.y) * dy + (shape.cz - origin.z) * dz
      const near = along - (2 * size + 1)
      // A ray that starts far before a shape loses precision there, so it starts again just before the shape.
      if (orthographic) {
        if (Number.isFinite(near)) {
          if (near > maxDist) continue
          offset = Math.max(-maxDist, near)
        } else offset = -maxDist
        from = pt(origin.x + dx * offset, origin.y + dy * offset, origin.z + dz * offset)
        reach = Math.min(Number.MAX_VALUE, maxDist - offset)
      } else if (Number.isFinite(near) && near > 10_000 * Math.max(1, size) && near <= maxDist) {
        offset = near
        // Build the new start from the shape, keeping the ray's offset across it, which adding to a far origin would lose.
        const rx = origin.x - shape.cx
        const ry = origin.y - shape.cy
        const rz = origin.z - shape.cz
        const cx = ry * dz - rz * dy
        const cy = rz * dx - rx * dz
        const cz = rx * dy - ry * dx
        const margin = 2 * size + 1
        const moved = pt(
          shape.cx + (dy * cz - dz * cy) - dx * margin,
          shape.cy + (dz * cx - dx * cz) - dy * margin,
          shape.cz + (dx * cy - dy * cx) - dz * margin,
        )
        if (Number.isFinite(moved.x) && Number.isFinite(moved.y) && Number.isFinite(moved.z)) {
          from = moved
          // The remaining reach is measured from the shape when the far origin rounds away the margin.
          reach = maxDist - along + margin
        } else offset = 0
      }
    }
    if (!rayAabb(from, dx, dy, dz, reach, shape.aabb)) continue
    const hit = rayShape(from, dx, dy, dz, reach, shape)
    if (hit === null) continue
    hits.push(
      Object.freeze({
        entity: entity.name,
        point: pt(from.x + dx * hit.distance, from.y + dy * hit.distance, from.z + dz * hit.distance),
        normal: pt(hit.nx, hit.ny, hit.nz),
        distance: offset === 0 ? hit.distance : offset + hit.distance,
        trigger: onlyColliders || entity.hasPhysics ? entity.engine.trigger : false,
      }),
    )
  }
  hits.sort((a, b) => a.distance - b.distance)
  return Object.freeze(hits)
}

function rayAabb(o: Point3, dx: number, dy: number, dz: number, maxDist: number, a: Aabb): boolean {
  let tmin = 0
  let tmax = maxDist
  const axes: readonly [number, number, number, number][] = [
    [o.x, dx, a.minX, a.maxX],
    [o.y, dy, a.minY, a.maxY],
    [o.z, dz, a.minZ, a.maxZ],
  ]
  for (const [orig, dir, min, max] of axes) {
    if (Math.abs(dir) < 1e-12) {
      if (orig < min || orig > max) return false
    } else {
      const inv = 1 / dir
      let t1 = (min - orig) * inv
      let t2 = (max - orig) * inv
      if (t1 > t2) [t1, t2] = [t2, t1]
      if (t1 > tmin) tmin = t1
      if (t2 < tmax) tmax = t2
      if (tmin > tmax) return false
    }
  }
  return true
}

function rayShape(o: Point3, dx: number, dy: number, dz: number, maxDist: number, shape: WorldShape): RayHitLocal | null {
  if (shape.kind !== 'box') {
    const size = shape.kind === 'sphere' ? shape.r : shape.kind === 'capsule' ? shape.r + shape.halfSeg : shape.r + shape.halfH
    const x = o.x - shape.cx
    const y = o.y - shape.cy
    const z = o.z - shape.cz
    const largest = Math.max(size, Math.abs(x), Math.abs(y), Math.abs(z))
    // Curved shapes square these distances twice, which overflows for very large ones; very small ones fall below the tolerances.
    const scale =
      largest > 1e60 && Number.isFinite(largest) ? largest :
      size > 0 && size < 1e-6 && largest / size < 1e60 ? size :
      1
    if (scale !== 1) {
      const scaled: WorldShape = { ...shape, cx: 0, cy: 0, cz: 0, r: shape.r / scale }
      const smaller: WorldShape =
        scaled.kind === 'capsule' ? { ...scaled, halfSeg: scaled.halfSeg / scale } : scaled.kind === 'cylinder' ? { ...scaled, halfH: scaled.halfH / scale } : scaled
      const hit = rayShapeUnscaled(pt(x / scale, y / scale, z / scale), dx, dy, dz, maxDist / scale, smaller)
      return hit === null ? null : { ...hit, distance: hit.distance * scale }
    }
  }
  return rayShapeUnscaled(o, dx, dy, dz, maxDist, shape)
}

function rayShapeUnscaled(o: Point3, dx: number, dy: number, dz: number, maxDist: number, shape: WorldShape): RayHitLocal | null {
  switch (shape.kind) {
    case 'sphere':
      return raySphere(o, dx, dy, dz, maxDist, shape)
    case 'box':
      return rayBox(o, dx, dy, dz, maxDist, shape)
    case 'capsule':
      return rayCapsule(o, dx, dy, dz, maxDist, shape)
    case 'cylinder':
      return rayCylinder(o, dx, dy, dz, maxDist, shape)
  }
}

function raySphere(o: Point3, dx: number, dy: number, dz: number, maxDist: number, s: SphereShape): RayHitLocal | null {
  const ox = o.x - s.cx
  const oy = o.y - s.cy
  const oz = o.z - s.cz
  const b = ox * dx + oy * dy + oz * dz
  const c = ox * ox + oy * oy + oz * oz - s.r * s.r
  if (c <= 0) {
    const len = Math.sqrt(ox * ox + oy * oy + oz * oz)
    return len > EPSILON ? { distance: 0, nx: ox / len, ny: oy / len, nz: oz / len } : { distance: 0, nx: -dx, ny: -dy, nz: -dz }
  }
  if (b > 0) return null
  const disc = b * b - c
  if (disc < 0) return null
  const t = -b - Math.sqrt(disc)
  if (t < 0 || t > maxDist) return null
  const hx = ox + dx * t
  const hy = oy + dy * t
  const hz = oz + dz * t
  const invR = 1 / s.r
  return { distance: t, nx: hx * invR, ny: hy * invR, nz: hz * invR }
}

function rayBox(o: Point3, dx: number, dy: number, dz: number, maxDist: number, b: BoxShape): RayHitLocal | null {
  const r = b.rot
  const tx = o.x - b.cx
  const ty = o.y - b.cy
  const tz = o.z - b.cz
  const lo = [r[0] * tx + r[3] * ty + r[6] * tz, r[1] * tx + r[4] * ty + r[7] * tz, r[2] * tx + r[5] * ty + r[8] * tz]
  const ld = [r[0] * dx + r[3] * dy + r[6] * dz, r[1] * dx + r[4] * dy + r[7] * dz, r[2] * dx + r[5] * dy + r[8] * dz]
  const h = [b.hx, b.hy, b.hz]
  let tmin = 0
  let tmax = maxDist
  let hitAxis = -1
  let hitSign = 1
  for (let i = 0; i < 3; i++) {
    if (Math.abs(ld[i]) < 1e-12) {
      if (lo[i] < -h[i] || lo[i] > h[i]) return null
    } else {
      const inv = 1 / ld[i]
      let t1 = (-h[i] - lo[i]) * inv
      let t2 = (h[i] - lo[i]) * inv
      let sign = -1
      if (t1 > t2) {
        ;[t1, t2] = [t2, t1]
        sign = 1
      }
      if (t1 > tmin) {
        tmin = t1
        hitAxis = i
        hitSign = sign
      }
      if (t2 < tmax) tmax = t2
      if (tmin > tmax) return null
    }
  }
  const ln = [0, 0, 0]
  if (hitAxis >= 0) ln[hitAxis] = hitSign
  else ln[1] = 1
  const nx = r[0] * ln[0] + r[1] * ln[1] + r[2] * ln[2]
  const ny = r[3] * ln[0] + r[4] * ln[1] + r[5] * ln[2]
  const nz = r[6] * ln[0] + r[7] * ln[1] + r[8] * ln[2]
  return { distance: tmin, nx, ny, nz }
}

function rayCylinder(o: Point3, dx: number, dy: number, dz: number, maxDist: number, c: CylinderShape): RayHitLocal | null {
  const r = c.rot
  const tx = o.x - c.cx
  const ty = o.y - c.cy
  const tz = o.z - c.cz
  const ox = r[0] * tx + r[3] * ty + r[6] * tz
  const oy = r[1] * tx + r[4] * ty + r[7] * tz
  const oz = r[2] * tx + r[5] * ty + r[8] * tz
  const vx = r[0] * dx + r[3] * dy + r[6] * dz
  const vy = r[1] * dx + r[4] * dy + r[7] * dz
  const vz = r[2] * dx + r[5] * dy + r[8] * dz
  const radial = Math.sqrt(ox * ox + oz * oz)
  if (radial <= c.r && Math.abs(oy) <= c.halfH) {
    const side = c.r - radial
    const cap = c.halfH - Math.abs(oy)
    if (radial <= EPSILON && cap >= side) return { distance: 0, nx: -dx, ny: -dy, nz: -dz }
    const nx = cap < side ? 0 : ox / radial
    const ny = cap < side ? (oy < 0 ? -1 : 1) : 0
    const nz = cap < side ? 0 : oz / radial
    return {
      distance: 0,
      nx: r[0] * nx + r[1] * ny + r[2] * nz,
      ny: r[3] * nx + r[4] * ny + r[5] * nz,
      nz: r[6] * nx + r[7] * ny + r[8] * nz,
    }
  }
  let bestT = Number.POSITIVE_INFINITY
  let lnx = 0
  let lny = 0
  let lnz = 0
  // Side wall.
  const a = vx * vx + vz * vz
  if (a > 1e-12) {
    const b = ox * vx + oz * vz
    const cc = ox * ox + oz * oz - c.r * c.r
    const disc = b * b - a * cc
    if (disc >= 0) {
      const t = (-b - Math.sqrt(disc)) / a
      if (t >= 0 && t <= maxDist) {
        const y = oy + vy * t
        if (y >= -c.halfH && y <= c.halfH) {
          bestT = t
          lnx = (ox + vx * t) / c.r
          lny = 0
          lnz = (oz + vz * t) / c.r
        }
      }
    }
  }
  // Top and bottom caps.
  if (Math.abs(vy) > 1e-12) {
    for (const capSign of [-1, 1]) {
      const t = (capSign * c.halfH - oy) / vy
      if (t >= 0 && t < bestT && t <= maxDist) {
        const hx = ox + vx * t
        const hz = oz + vz * t
        if (hx * hx + hz * hz <= c.r * c.r) {
          bestT = t
          lnx = 0
          lny = capSign
          lnz = 0
        }
      }
    }
  }
  if (bestT > maxDist) return null
  return {
    distance: bestT,
    nx: r[0] * lnx + r[1] * lny + r[2] * lnz,
    ny: r[3] * lnx + r[4] * lny + r[5] * lnz,
    nz: r[6] * lnx + r[7] * lny + r[8] * lnz,
  }
}

function rayCapsule(o: Point3, dx: number, dy: number, dz: number, maxDist: number, c: CapsuleShape): RayHitLocal | null {
  const rx = o.x - c.cx
  const ry = o.y - c.cy
  const rz = o.z - c.cz
  const along = Math.max(-c.halfSeg, Math.min(c.halfSeg, rx * c.ax + ry * c.ay + rz * c.az))
  const qx0 = rx - c.ax * along
  const qy0 = ry - c.ay * along
  const qz0 = rz - c.az * along
  const inside = Math.sqrt(qx0 * qx0 + qy0 * qy0 + qz0 * qz0)
  if (inside <= c.r) {
    return inside > EPSILON
      ? { distance: 0, nx: qx0 / inside, ny: qy0 / inside, nz: qz0 / inside }
      : { distance: 0, nx: -dx, ny: -dy, nz: -dz }
  }
  let best: RayHitLocal | null = null
  const capA = raySphere(o, dx, dy, dz, maxDist, makeSphere(c.cx - c.ax * c.halfSeg, c.cy - c.ay * c.halfSeg, c.cz - c.az * c.halfSeg, c.r))
  if (capA !== null) best = capA
  const capB = raySphere(o, dx, dy, dz, best ? best.distance : maxDist, makeSphere(c.cx + c.ax * c.halfSeg, c.cy + c.ay * c.halfSeg, c.cz + c.az * c.halfSeg, c.r))
  if (capB !== null && (best === null || capB.distance < best.distance)) best = capB
  if (c.halfSeg > EPSILON) {
    // Infinite cylinder clipped to segment.
    const ox = o.x - c.cx
    const oy = o.y - c.cy
    const oz = o.z - c.cz
    const dDotA = dx * c.ax + dy * c.ay + dz * c.az
    const oDotA = ox * c.ax + oy * c.ay + oz * c.az
    const px = dx - c.ax * dDotA
    const py = dy - c.ay * dDotA
    const pz = dz - c.az * dDotA
    const qx = ox - c.ax * oDotA
    const qy = oy - c.ay * oDotA
    const qz = oz - c.az * oDotA
    const a = px * px + py * py + pz * pz
    if (a > 1e-12) {
      const b = px * qx + py * qy + pz * qz
      const cc = qx * qx + qy * qy + qz * qz - c.r * c.r
      const disc = b * b - a * cc
      if (disc >= 0) {
        const t = (-b - Math.sqrt(disc)) / a
        const limit = best ? best.distance : maxDist
        if (t >= 0 && t < limit) {
          const along = oDotA + dDotA * t
          if (Math.abs(along) <= c.halfSeg) {
            const hx = ox + dx * t - c.ax * along
            const hy = oy + dy * t - c.ay * along
            const hz = oz + dz * t - c.az * along
            const invR = 1 / c.r
            best = { distance: t, nx: hx * invR, ny: hy * invR, nz: hz * invR }
          }
        }
      }
    }
  }
  return best
}

function sweepShape(shape: WorldShape, disp: Point3, targets: readonly BodySnapshot[]): SweepHit | null {
  const totalLen = Math.sqrt(disp.x * disp.x + disp.y * disp.y + disp.z * disp.z)
  if (totalLen < EPSILON) return null
  // Check initial overlap first.
  for (const target of targets) {
    if (!aabbOverlap(shape.aabb, target.shape.aabb)) continue
    const m = collide(shape, target.shape)
    if (m !== null && m.depth > 1e-5) {
      // Moving out of an overlap doesn't meet the obstacle again, since both shapes are convex.
      if (disp.x * m.nx + disp.y * m.ny + disp.z * m.nz > 0) continue
      return Object.freeze({
        entity: target.entity.name,
        point: pt(m.px, m.py, m.pz),
        normal: pt(m.nx, m.ny, m.nz),
        distance: 0,
        fraction: 0,
        trigger: target.entity.engine.trigger,
      })
    }
  }

  // Swept AABB broadphase.
  const sweptAabb: Aabb = {
    minX: Math.min(shape.aabb.minX, shape.aabb.minX + disp.x),
    minY: Math.min(shape.aabb.minY, shape.aabb.minY + disp.y),
    minZ: Math.min(shape.aabb.minZ, shape.aabb.minZ + disp.z),
    maxX: Math.max(shape.aabb.maxX, shape.aabb.maxX + disp.x),
    maxY: Math.max(shape.aabb.maxY, shape.aabb.maxY + disp.y),
    maxZ: Math.max(shape.aabb.maxZ, shape.aabb.maxZ + disp.z),
  }
  const nearby = targets.filter((t) => {
    if (!aabbOverlap(sweptAabb, t.shape.aabb)) return false
    if (aabbOverlap(shape.aabb, t.shape.aabb)) {
      const m = collide(shape, t.shape)
      if (m !== null && disp.x * m.nx + disp.y * m.ny + disp.z * m.nz > 0 && m.depth > 1e-5) return false
    }
    return true
  })
  if (nearby.length === 0) return null

  // Coarse step size proportional to shape size, followed by deterministic binary search refinement.
  const minHalf = Math.max(0.01, Math.min(shape.aabb.maxX - shape.aabb.minX, shape.aabb.maxY - shape.aabb.minY, shape.aabb.maxZ - shape.aabb.minZ) * 0.25)
  const steps = Math.min(128, Math.max(4, Math.ceil(totalLen / minHalf)))

  let bestT = 1
  let bestHit: { readonly target: BodySnapshot; readonly manifold: Manifold } | null = null

  const missed: BodySnapshot[] = []
  for (const target of nearby) {
    let prevT = 0
    let found: SweepInterval | undefined
    for (let s = 1; s <= steps; s++) {
      const frac = s / steps
      if (frac > bestT) break
      const moved = translateShape(shape, disp.x * frac, disp.y * frac, disp.z * frac)
      if (aabbOverlap(moved.aabb, target.shape.aabb)) {
        const m = collide(moved, target.shape)
        if (m !== null) {
          found = { lo: prevT, hi: frac, manifold: m }
          break
        }
      }
      prevT = frac
    }
    if (found === undefined) {
      missed.push(target)
      continue
    }
    const hit = refineSweep(shape, disp, target.shape, found)
    if (hit.hi < bestT) {
      bestT = hit.hi
      bestHit = { target, manifold: hit.manifold }
    }
  }
  for (const target of missed) {
    const found = missedSweep(shape, disp, target.shape, bestT)
    if (found === undefined) continue
    const hit = refineSweep(shape, disp, target.shape, found)
    // Keep the hit the samples found when both are at the same place, as in a corner.
    const tolerance = bestHit === null ? 0 : 1e-6
    if (hit.hi < bestT - tolerance) {
      bestT = hit.hi
      bestHit = { target, manifold: hit.manifold }
    }
  }
  if (bestHit === null) return null
  const { target, manifold } = bestHit
  const dx = disp.x * bestT
  const dy = disp.y * bestT
  const dz = disp.z * bestT
  return Object.freeze({
    entity: target.entity.name,
    point: pt(manifold.px, manifold.py, manifold.pz),
    normal: pt(manifold.nx, manifold.ny, manifold.nz),
    // The whole displacement can be longer than a number holds once squared, while the way to the hit isn't.
    distance: Number.isFinite(totalLen) ? totalLen * bestT : Math.sqrt(dx * dx + dy * dy + dz * dz),
    fraction: bestT,
    trigger: target.entity.engine.trigger,
  })
}

type SweepInterval = { readonly lo: number; readonly hi: number; readonly manifold: Manifold }

function refineSweep(shape: WorldShape, disp: Point3, target: WorldShape, interval: SweepInterval): SweepInterval {
  let { lo, hi, manifold } = interval
  for (let k = 0; k < 18; k++) {
    const mid = (lo + hi) * 0.5
    const probe = translateShape(shape, disp.x * mid, disp.y * mid, disp.z * mid)
    const pm = aabbOverlap(probe.aabb, target.aabb) ? collide(probe, target) : null
    if (pm !== null) {
      hi = mid
      manifold = pm
    } else {
      lo = mid
    }
  }
  return { lo, hi, manifold }
}

// The distance between two convex shapes is convex along a straight move, so the closest approach tells whether a move the samples missed touches the target.
function missedSweep(shape: WorldShape, disp: Point3, target: WorldShape, limit: number): SweepInterval | undefined {
  let enter = 0
  let exit = limit
  const axes: readonly (readonly [number, number, number, number, number])[] = [
    [shape.aabb.minX, shape.aabb.maxX, target.aabb.minX, target.aabb.maxX, disp.x],
    [shape.aabb.minY, shape.aabb.maxY, target.aabb.minY, target.aabb.maxY, disp.y],
    [shape.aabb.minZ, shape.aabb.maxZ, target.aabb.minZ, target.aabb.maxZ, disp.z],
  ]
  for (const [min, max, targetMin, targetMax, d] of axes) {
    if (d === 0) {
      if (max < targetMin || min > targetMax) return undefined
      continue
    }
    const a = (targetMin - max) / d
    const b = (targetMax - min) / d
    enter = Math.max(enter, Math.min(a, b))
    exit = Math.min(exit, Math.max(a, b))
    if (enter > exit) return undefined
  }
  const at = (t: number) => translateShape(shape, disp.x * t, disp.y * t, disp.z * t)
  const gap = (t: number) => convexGap(at(t), target)
  const normal: [number, number, number] = [0, 0, 0]
  const slack = 1e-9 * Math.max(1, Math.abs(shape.cx), Math.abs(shape.cy), Math.abs(shape.cz), Math.abs(target.cx), Math.abs(target.cy), Math.abs(target.cz), Math.abs(disp.x), Math.abs(disp.y), Math.abs(disp.z))
  // Advance by the distance between the shapes, which can't close faster than the move itself.
  let t = enter
  for (let k = 0; k < 8; k++) {
    const separation = convexGap(at(t), target, normal)
    if (!(separation > slack)) break
    const change = normal[0] * disp.x + normal[1] * disp.y + normal[2] * disp.z
    if (separation + Math.min(0, change * (exit - t)) > slack) return undefined
    const closing = -change
    if (!(closing > 0)) break
    t += separation / closing
    if (t > exit) return undefined
  }
  const ratio = (Math.sqrt(5) - 1) / 2
  let lo = enter
  let hi = exit
  let a = hi - ratio * (hi - lo)
  let b = lo + ratio * (hi - lo)
  let ga = gap(a)
  let gb = gap(b)
  let hitT: number | undefined
  if (ga === 0 && collide(at(a), target) !== null) hitT = a
  else if (gb === 0 && collide(at(b), target) !== null) hitT = b
  for (let k = 0; k < 48 && hitT === undefined; k++) {
    if (ga <= gb) {
      hi = b
      b = a
      gb = ga
      a = hi - ratio * (hi - lo)
      ga = gap(a)
      if (ga === 0 && collide(at(a), target) !== null) hitT = a
    } else {
      lo = a
      a = b
      ga = gb
      b = lo + ratio * (hi - lo)
      gb = gap(b)
      if (gb === 0 && collide(at(b), target) !== null) hitT = b
    }
    if (hi - lo <= 1e-12) break
  }
  if (hitT === undefined) {
    for (const t of [enter, (lo + hi) / 2, exit]) {
      if (collide(at(t), target) !== null) {
        hitT = t
        break
      }
    }
  }
  if (hitT === undefined) return undefined
  const manifold = collide(at(hitT), target)
  return manifold === null ? undefined : { lo: enter, hi: hitT, manifold }
}

function slideShape(startShape: WorldShape, displacement: Point3, targets: readonly BodySnapshot[], options?: SlideOptions): SlideResult {
  const skin = options?.skinWidth ?? 0.002
  const maxIter = options?.maxIterations ?? 4
  if (typeof skin !== 'number' || !Number.isFinite(skin) || skin < 0) throw new GameError(`skinWidth must be a finite number from 0 up, got ${show(skin)}`)
  if (typeof maxIter !== 'number' || !Number.isFinite(maxIter) || maxIter < 0) throw new GameError(`maxIterations must be a finite number from 0 up, got ${show(maxIter)}`)
  let curShape = startShape
  let remX = displacement.x
  let remY = displacement.y
  let remZ = displacement.z
  const hits: SweepHit[] = []
  let grounded = false

  for (let iter = 0; iter < maxIter; iter++) {
    const remLenSq = remX * remX + remY * remY + remZ * remZ
    if (remLenSq < 1e-12) break
    const hit = sweepShape(curShape, pt(remX, remY, remZ), targets)
    if (hit === null) {
      curShape = translateShape(curShape, remX, remY, remZ)
      break
    }
    hits.push(hit)
    if (hit.normal.y > GROUND_THRESHOLD) grounded = true
    let remLen = Math.sqrt(remLenSq)
    if (!Number.isFinite(remLen)) {
      const largest = Math.max(Math.abs(remX), Math.abs(remY), Math.abs(remZ))
      const x = remX / largest
      const y = remY / largest
      const z = remZ / largest
      remLen = largest * Math.sqrt(x * x + y * y + z * z)
    }
    const safeFrac = Math.max(0, hit.fraction - skin / Math.max(remLen, EPSILON))
    const stepX = remX * safeFrac
    const stepY = remY * safeFrac
    const stepZ = remZ * safeFrac
    curShape = translateShape(curShape, stepX, stepY, stepZ)
    // Remaining displacement after impact, projected onto the hit plane.
    const leftX = remX - stepX
    const leftY = remY - stepY
    const leftZ = remZ - stepZ
    const dot = leftX * hit.normal.x + leftY * hit.normal.y + leftZ * hit.normal.z
    remX = leftX - hit.normal.x * dot
    remY = leftY - hit.normal.y * dot
    remZ = leftZ - hit.normal.z * dot
  }

  return Object.freeze({
    position: pt(curShape.cx, curShape.cy, curShape.cz),
    moved: pt(curShape.cx - startShape.cx, curShape.cy - startShape.cy, curShape.cz - startShape.cz),
    hits: Object.freeze(hits),
    grounded,
  })
}
