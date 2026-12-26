// Ray casts, shape sweeps, and sliding against physics shapes.
import type { Stored } from './entity-fields.ts'
import { GameError, show } from './errors.ts'
import type { Models } from './glb-data.ts'
import { convexGap, type Aabb, type BoxShape, type CapsuleShape, type CylinderShape, type SphereShape, type WorldShape } from './gjk.ts'
import type { Point3, RaycastHit, SlideOptions, SlideResult, SweepHit } from './types.ts'
import { GROUND_THRESHOLD, EPSILON, shapeOfEntity, aabbOverlap, collide, makeSphere, translateShape, type BodySnapshot, type Manifold } from './collision.ts'

export const ZERO3: Point3 = Object.freeze({ x: 0, y: 0, z: 0 })

export const pt = (x: number, y: number, z: number): Point3 => Object.freeze({ x, y, z })

interface RayHitLocal {
  readonly distance: number
  readonly nx: number
  readonly ny: number
  readonly nz: number
}

export function maxDistance(value: number | undefined): number {
  const distance = value ?? 1000
  if (typeof distance !== 'number' || !Number.isFinite(distance) || distance <= 0) {
    throw new GameError(`maxDistance must be a positive finite number, got ${show(distance)}`)
  }
  return distance
}

export function checkVec3(v: unknown, what: string): Point3 {
  if (typeof v !== 'object' || v === null) throw new GameError(`${what} must be { x, y, z }, got ${show(v)}`)
  const x = (v as Record<string, unknown>).x
  const y = (v as Record<string, unknown>).y
  const z = (v as Record<string, unknown>).z
  if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y) || typeof z !== 'number' || !Number.isFinite(z)) {
    throw new GameError(`${what} must be { x, y, z } of finite numbers, got ${show(v)}`)
  }
  return pt(x, y, z)
}

export function raycastCandidates(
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

export function sweepShape(shape: WorldShape, disp: Point3, targets: readonly BodySnapshot[]): SweepHit | null {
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

export function slideShape(startShape: WorldShape, displacement: Point3, targets: readonly BodySnapshot[], options?: SlideOptions): SlideResult {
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
