// Collision shapes, broad-phase pairs, and contact detection.
import type { Stored } from './entity-fields.ts'
import { GameError, show } from './errors.ts'
import type { Models } from './glb-data.ts'
import { boxRadius, convexHit, type Aabb, type BoxShape, type CapsuleShape, type CylinderShape, type SphereShape, type WorldShape } from './gjk.ts'
import { matrixOf, type Mat3 } from './space.ts'
import type { QueryShape } from './types.ts'
import type { Body } from './body.ts'

export const EPSILON = 1e-9
export const GROUND_THRESHOLD = 0.6

export interface Manifold {
  readonly nx: number
  readonly ny: number
  readonly nz: number
  readonly px: number
  readonly py: number
  readonly pz: number
  readonly depth: number
}

export interface BodySnapshot {
  readonly entity: Stored
  readonly shape: WorldShape
}

export function layersMatch(layerA: number, maskA: number, layerB: number, maskB: number): boolean {
  return (layerA & maskB) !== 0 && (layerB & maskA) !== 0
}

export interface BroadPhase {
  readonly order: number[]
  readonly starts: number[]
  readonly ends: number[]
  readonly fixed: boolean[]
  readonly pairs: number[][]
}

// For each body, the later bodies whose bounds overlap its own, in the order of the bodies; undefined when a bound isn't finite or most pairs overlap, so every pair is checked.
export function overlappingPairs(shapes: readonly (WorldShape | undefined)[], bodies: readonly Pick<Body, 'entity' | 'dynamic'>[], scratch: BroadPhase, mode: 'rigid' | 'linear' | 'events' = 'rigid'): number[][] | undefined {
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

// Whether two entities can collide: their layers allow it and their bounds overlap.
export function mayCollide(a: Stored, sa: WorldShape, b: Stored, sb: WorldShape): boolean {
  const ea = a.engine
  const eb = b.engine
  return layersMatch(ea.layer, ea.mask, eb.layer, eb.mask) && aabbOverlap(sa.aabb, sb.aabb)
}

export function aabbOverlap(a: Aabb, b: Aabb): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY && a.minZ <= b.maxZ && a.maxZ >= b.minZ
}

// The collider's center in the entity's frame: colliderOffset, plus the model's bounds center when the collider takes the model's size.
export function centerOf(entity: Stored, models: Models | undefined): [number, number, number] {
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

export function shapeOfEntity(entity: Stored, models: Models | undefined): WorldShape {
  const e = entity.engine
  const rot = matrixOf(e)
  const off = centerOf(entity, models)
  const cx = e.x + rot[0] * off[0] + rot[1] * off[1] + rot[2] * off[2]
  const cy = e.y + rot[3] * off[0] + rot[4] * off[1] + rot[5] * off[2]
  const cz = e.z + rot[6] * off[0] + rot[7] * off[1] + rot[8] * off[2]
  return shapeAt(entity, models, cx, cy, cz, rot)
}

// The shape of a body where the solver has it.
export function shapeOfBody(b: Body, models: Models | undefined): WorldShape {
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

export function shapeOfQuery(q: QueryShape): WorldShape {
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

export function makeSphere(cx: number, cy: number, cz: number, r: number): SphereShape {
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

export function translateShape(shape: WorldShape, dx: number, dy: number, dz: number): WorldShape {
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
export function collide(a: WorldShape, b: WorldShape): Manifold | null {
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
    const projA = boxRadius(a, ux, uy, uz)
    const projB = boxRadius(b, ux, uy, uz)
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
