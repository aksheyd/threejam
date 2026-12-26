// GJK and EPA for convex shapes, in plain arithmetic so sim and every page agree.
import type { Mat3 } from './space.ts'

export interface Aabb {
  readonly minX: number
  readonly minY: number
  readonly minZ: number
  readonly maxX: number
  readonly maxY: number
  readonly maxZ: number
}

export interface BoxShape {
  readonly kind: 'box'
  readonly cx: number
  readonly cy: number
  readonly cz: number
  readonly hx: number
  readonly hy: number
  readonly hz: number
  readonly rot: Mat3
  readonly aabb: Aabb
}

export interface SphereShape {
  readonly kind: 'sphere'
  readonly cx: number
  readonly cy: number
  readonly cz: number
  readonly r: number
  readonly aabb: Aabb
}

export interface CapsuleShape {
  readonly kind: 'capsule'
  readonly cx: number
  readonly cy: number
  readonly cz: number
  readonly r: number
  readonly halfSeg: number
  readonly ax: number
  readonly ay: number
  readonly az: number
  readonly aabb: Aabb
}

export interface CylinderShape {
  readonly kind: 'cylinder'
  readonly cx: number
  readonly cy: number
  readonly cz: number
  readonly r: number
  readonly halfH: number
  readonly ax: number
  readonly ay: number
  readonly az: number
  readonly rot: Mat3
  readonly aabb: Aabb
}

export type WorldShape = BoxShape | SphereShape | CapsuleShape | CylinderShape

// A contact with the normal pointing from B to A and a point on B's surface.
export interface Hit {
  readonly nx: number
  readonly ny: number
  readonly nz: number
  readonly px: number
  readonly py: number
  readonly pz: number
  readonly depth: number
}

type Vec = [number, number, number]

interface Vertex {
  readonly x: number
  readonly y: number
  readonly z: number
  readonly ax: number
  readonly ay: number
  readonly az: number
  readonly bx: number
  readonly by: number
  readonly bz: number
}

const GJK_LIMIT = 32
const EPA_LIMIT = 48

// The shape's size, for tolerances.
function sizeOf(s: WorldShape): number {
  switch (s.kind) {
    case 'box':
      return Math.max(s.hx, s.hy, s.hz)
    case 'sphere':
      return s.r
    case 'capsule':
      return s.halfSeg + s.r
    case 'cylinder':
      return Math.max(s.r, s.halfH)
  }
}

// The point of the shape's core farthest along (dx, dy, dz): a box's corner, a sphere's center, a capsule's segment end, a cylinder's rim.
function coreSupport(s: WorldShape, dx: number, dy: number, dz: number, out: Vec): Vec {
  switch (s.kind) {
    case 'box': {
      const r = s.rot
      const lx = r[0] * dx + r[3] * dy + r[6] * dz
      const ly = r[1] * dx + r[4] * dy + r[7] * dz
      const lz = r[2] * dx + r[5] * dy + r[8] * dz
      const sx = lx >= 0 ? s.hx : -s.hx
      const sy = ly >= 0 ? s.hy : -s.hy
      const sz = lz >= 0 ? s.hz : -s.hz
      out[0] = s.cx + r[0] * sx + r[1] * sy + r[2] * sz
      out[1] = s.cy + r[3] * sx + r[4] * sy + r[5] * sz
      out[2] = s.cz + r[6] * sx + r[7] * sy + r[8] * sz
      return out
    }
    case 'sphere':
      out[0] = s.cx
      out[1] = s.cy
      out[2] = s.cz
      return out
    case 'capsule': {
      const sign = s.ax * dx + s.ay * dy + s.az * dz >= 0 ? 1 : -1
      out[0] = s.cx + s.ax * s.halfSeg * sign
      out[1] = s.cy + s.ay * s.halfSeg * sign
      out[2] = s.cz + s.az * s.halfSeg * sign
      return out
    }
    case 'cylinder': {
      const r = s.rot
      const lx = r[0] * dx + r[3] * dy + r[6] * dz
      const ly = r[1] * dx + r[4] * dy + r[7] * dz
      const lz = r[2] * dx + r[5] * dy + r[8] * dz
      const len = Math.sqrt(lx * lx + lz * lz)
      const u = len > 1e-12 * Math.max(1e-30, Math.abs(ly)) ? (s.r * lx) / len : s.r
      const w = len > 1e-12 * Math.max(1e-30, Math.abs(ly)) ? (s.r * lz) / len : 0
      const v = ly >= 0 ? s.halfH : -s.halfH
      out[0] = s.cx + r[0] * u + r[1] * v + r[2] * w
      out[1] = s.cy + r[3] * u + r[4] * v + r[5] * w
      out[2] = s.cz + r[6] * u + r[7] * v + r[8] * w
      return out
    }
  }
}

function marginOf(s: WorldShape): number {
  return s.kind === 'sphere' || s.kind === 'capsule' ? s.r : 0
}

const sa: Vec = [0, 0, 0]
const sb: Vec = [0, 0, 0]

function support(a: WorldShape, b: WorldShape, dx: number, dy: number, dz: number): Vertex {
  coreSupport(a, dx, dy, dz, sa)
  coreSupport(b, -dx, -dy, -dz, sb)
  return { x: sa[0] - sb[0], y: sa[1] - sb[1], z: sa[2] - sb[2], ax: sa[0], ay: sa[1], az: sa[2], bx: sb[0], by: sb[1], bz: sb[2] }
}

// The closest point of the simplex to the origin, reducing the simplex to the features that hold it. Weights are barycentric over the kept vertices.
function solveSimplex(simplex: Vertex[], weights: number[], closest: Vec): void {
  switch (simplex.length) {
    case 1: {
      const p = simplex[0]
      closest[0] = p.x
      closest[1] = p.y
      closest[2] = p.z
      weights[0] = 1
      return
    }
    case 2:
      return onSegment(simplex, weights, closest)
    case 3:
      return onTriangle(simplex, weights, closest)
    default:
      return onTetra(simplex, weights, closest)
  }
}

function onSegment(simplex: Vertex[], weights: number[], closest: Vec): void {
  const a = simplex[0]
  const b = simplex[1]
  const abx = b.x - a.x
  const aby = b.y - a.y
  const abz = b.z - a.z
  const len = abx * abx + aby * aby + abz * abz
  const t = len > 0 ? -(a.x * abx + a.y * aby + a.z * abz) / len : 0
  if (t <= 0) {
    simplex.length = 1
    weights[0] = 1
    closest[0] = a.x
    closest[1] = a.y
    closest[2] = a.z
  } else if (t >= 1) {
    simplex[0] = b
    simplex.length = 1
    weights[0] = 1
    closest[0] = b.x
    closest[1] = b.y
    closest[2] = b.z
  } else {
    weights[0] = 1 - t
    weights[1] = t
    closest[0] = a.x + abx * t
    closest[1] = a.y + aby * t
    closest[2] = a.z + abz * t
  }
}

function setClosest(closest: Vec, x: number, y: number, z: number): void {
  closest[0] = x
  closest[1] = y
  closest[2] = z
}

function onTriangle(simplex: Vertex[], weights: number[], closest: Vec): void {
  const a = simplex[0]
  const b = simplex[1]
  const c = simplex[2]
  const abx = b.x - a.x
  const aby = b.y - a.y
  const abz = b.z - a.z
  const acx = c.x - a.x
  const acy = c.y - a.y
  const acz = c.z - a.z
  // p - a = -a
  const d1 = -(abx * a.x + aby * a.y + abz * a.z)
  const d2 = -(acx * a.x + acy * a.y + acz * a.z)
  if (d1 <= 0 && d2 <= 0) return keepPoint(simplex, weights, closest, a)
  const d3 = -(abx * b.x + aby * b.y + abz * b.z)
  const d4 = -(acx * b.x + acy * b.y + acz * b.z)
  if (d3 >= 0 && d4 <= d3) return keepPoint(simplex, weights, closest, b)
  const vc = d1 * d4 - d3 * d2
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3)
    simplex[0] = a
    simplex[1] = b
    simplex.length = 2
    weights[0] = 1 - v
    weights[1] = v
    setClosest(closest, a.x + abx * v, a.y + aby * v, a.z + abz * v)
    return
  }
  const d5 = -(abx * c.x + aby * c.y + abz * c.z)
  const d6 = -(acx * c.x + acy * c.y + acz * c.z)
  if (d6 >= 0 && d5 <= d6) return keepPoint(simplex, weights, closest, c)
  const vb = d5 * d2 - d1 * d6
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6)
    simplex[0] = a
    simplex[1] = c
    simplex.length = 2
    weights[0] = 1 - w
    weights[1] = w
    setClosest(closest, a.x + acx * w, a.y + acy * w, a.z + acz * w)
    return
  }
  const va = d3 * d6 - d5 * d4
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6))
    simplex[0] = b
    simplex[1] = c
    simplex.length = 2
    weights[0] = 1 - w
    weights[1] = w
    setClosest(closest, b.x + (c.x - b.x) * w, b.y + (c.y - b.y) * w, b.z + (c.z - b.z) * w)
    return
  }
  const sum = va + vb + vc
  if (!(Math.abs(sum) > 0)) {
    // A flat triangle: fall back to its longest edge.
    simplex.length = 2
    return onSegment(simplex, weights, closest)
  }
  const v = vb / sum
  const w = vc / sum
  weights[0] = 1 - v - w
  weights[1] = v
  weights[2] = w
  setClosest(closest, a.x + abx * v + acx * w, a.y + aby * v + acy * w, a.z + abz * v + acz * w)
}

function keepPoint(simplex: Vertex[], weights: number[], closest: Vec, p: Vertex): void {
  simplex[0] = p
  simplex.length = 1
  weights[0] = 1
  setClosest(closest, p.x, p.y, p.z)
}

// Which side of a triangle the origin lies on, relative to the fourth point; above zero means outside.
function outsideFace(a: Vertex, b: Vertex, c: Vertex, d: Vertex): boolean {
  const abx = b.x - a.x
  const aby = b.y - a.y
  const abz = b.z - a.z
  const acx = c.x - a.x
  const acy = c.y - a.y
  const acz = c.z - a.z
  const nx = aby * acz - abz * acy
  const ny = abz * acx - abx * acz
  const nz = abx * acy - aby * acx
  const signO = -(a.x * nx + a.y * ny + a.z * nz)
  const signD = (d.x - a.x) * nx + (d.y - a.y) * ny + (d.z - a.z) * nz
  return signO * signD < 0
}

const tetFaces: readonly (readonly [number, number, number, number])[] = [
  [0, 1, 2, 3],
  [0, 2, 3, 1],
  [0, 3, 1, 2],
  [1, 3, 2, 0],
]

function onTetra(simplex: Vertex[], weights: number[], closest: Vec): void {
  // A flat tetrahedron cannot hold the origin inside it; solve its faces as triangles.
  let best: Vertex[] | undefined
  let bestW: number[] = []
  let bestD = Number.POSITIVE_INFINITY
  const trial: Vertex[] = []
  const trialW = [0, 0, 0]
  const trialC: Vec = [0, 0, 0]
  let any = false
  for (const [i, j, k, o] of tetFaces) {
    if (!outsideFace(simplex[i], simplex[j], simplex[k], simplex[o])) continue
    any = true
    trial[0] = simplex[i]
    trial[1] = simplex[j]
    trial[2] = simplex[k]
    trial.length = 3
    onTriangle(trial, trialW, trialC)
    const dist = trialC[0] * trialC[0] + trialC[1] * trialC[1] + trialC[2] * trialC[2]
    if (dist < bestD) {
      bestD = dist
      best = trial.slice()
      bestW = trialW.slice(0, trial.length)
      setClosest(closest, trialC[0], trialC[1], trialC[2])
    }
  }
  if (!any) {
    // The origin is inside, or the tetrahedron is flat and the origin lies in its plane.
    weights[0] = 0.25
    weights[1] = 0.25
    weights[2] = 0.25
    weights[3] = 0.25
    setClosest(closest, 0, 0, 0)
    return
  }
  const kept = best ?? simplex.slice(0, 1)
  simplex.length = 0
  for (const v of kept) simplex.push(v)
  for (let i = 0; i < bestW.length; i++) weights[i] = bestW[i]
}

interface Face {
  readonly i: number
  readonly j: number
  readonly k: number
  readonly nx: number
  readonly ny: number
  readonly nz: number
  readonly d: number
}

function faceOf(verts: readonly Vertex[], i: number, j: number, k: number): Face {
  const a = verts[i]
  const b = verts[j]
  const c = verts[k]
  const abx = b.x - a.x
  const aby = b.y - a.y
  const abz = b.z - a.z
  const acx = c.x - a.x
  const acy = c.y - a.y
  const acz = c.z - a.z
  let nx = aby * acz - abz * acy
  let ny = abz * acx - abx * acz
  let nz = abx * acy - aby * acx
  const len = Math.sqrt(nx * nx + ny * ny + nz * nz)
  if (len > 0) {
    nx /= len
    ny /= len
    nz /= len
  }
  return { i, j, k, nx, ny, nz, d: nx * a.x + ny * a.y + nz * a.z }
}

const SEARCH: readonly Vec[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
  [0.5773502691896258, 0.5773502691896258, 0.5773502691896258],
  [-0.5773502691896258, 0.5773502691896258, 0.5773502691896258],
  [0.5773502691896258, -0.5773502691896258, 0.5773502691896258],
  [0.5773502691896258, 0.5773502691896258, -0.5773502691896258],
]

function distinct(verts: readonly Vertex[], v: Vertex, tol: number): boolean {
  for (const u of verts) {
    const dx = u.x - v.x
    const dy = u.y - v.y
    const dz = u.z - v.z
    if (dx * dx + dy * dy + dz * dz <= tol * tol) return false
  }
  return true
}

// Grows the simplex to four points that span a volume, if the Minkowski difference has one.
function tetrahedron(a: WorldShape, b: WorldShape, simplex: readonly Vertex[], tol: number): Vertex[] {
  const verts: Vertex[] = []
  for (const v of simplex) if (distinct(verts, v, tol)) verts.push(v)
  if (verts.length === 0) verts.push(support(a, b, 1, 0, 0))
  for (const [dx, dy, dz] of SEARCH) {
    if (verts.length >= 2) break
    const v = support(a, b, dx, dy, dz)
    if (distinct(verts, v, tol)) verts.push(v)
  }
  if (verts.length < 2) return verts
  const two = verts.length === 2
  if (two) {
    const p = verts[0]
    const q = verts[1]
    const ex = q.x - p.x
    const ey = q.y - p.y
    const ez = q.z - p.z
    for (const [sx, sy, sz] of SEARCH) {
      const cx = ey * sz - ez * sy
      const cy = ez * sx - ex * sz
      const cz = ex * sy - ey * sx
      if (cx * cx + cy * cy + cz * cz === 0) continue
      for (const sign of [1, -1]) {
        const v = support(a, b, cx * sign, cy * sign, cz * sign)
        if (!distinct(verts, v, tol)) continue
        const vx = v.x - p.x
        const vy = v.y - p.y
        const vz = v.z - p.z
        const nx = ey * vz - ez * vy
        const ny = ez * vx - ex * vz
        const nz = ex * vy - ey * vx
        if (nx * nx + ny * ny + nz * nz > tol * tol * (ex * ex + ey * ey + ez * ez)) {
          verts.push(v)
          break
        }
      }
      if (verts.length === 3) break
    }
  }
  if (verts.length < 3) return verts
  const three = verts.length === 3
  if (three) {
    const [p, q, r] = verts
    const ux = q.x - p.x
    const uy = q.y - p.y
    const uz = q.z - p.z
    const vx = r.x - p.x
    const vy = r.y - p.y
    const vz = r.z - p.z
    const nx = uy * vz - uz * vy
    const ny = uz * vx - ux * vz
    const nz = ux * vy - uy * vx
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz)
    for (const sign of [1, -1]) {
      const v = support(a, b, nx * sign, ny * sign, nz * sign)
      const off = Math.abs((v.x - p.x) * nx + (v.y - p.y) * ny + (v.z - p.z) * nz) / len
      if (distinct(verts, v, tol) && off > tol) {
        verts.push(v)
        break
      }
    }
  }
  return verts
}

// Penetration of the Minkowski difference along a direction from the origin, with the witness points.
function depthAlong(a: WorldShape, b: WorldShape, dx: number, dy: number, dz: number): { readonly d: number; readonly v: Vertex } {
  const v = support(a, b, dx, dy, dz)
  return { d: v.x * dx + v.y * dy + v.z * dz, v }
}

// The hit between two convex shapes whose cores intersect, from EPA, or undefined when they only touch.
function epa(a: WorldShape, b: WorldShape, simplex: readonly Vertex[], size: number): Hit | null {
  const tol = 1e-9 * size
  const verts = tetrahedron(a, b, simplex, tol)
  if (verts.length < 4) return fallbackHit(a, b, verts, size)
  // Orient the first faces outward from the tetrahedron's centroid.
  const faces: Face[] = []
  const seeds: readonly (readonly [number, number, number, number])[] = [
    [0, 1, 2, 3],
    [0, 3, 1, 2],
    [1, 3, 2, 0],
    [2, 3, 0, 1],
  ]
  let flat = false
  for (const [i, j, k, o] of seeds) {
    let f = faceOf(verts, i, j, k)
    const other = verts[o]
    const base = verts[i]
    const side = (other.x - base.x) * f.nx + (other.y - base.y) * f.ny + (other.z - base.z) * f.nz
    if (side > 0) f = faceOf(verts, i, k, j)
    if (f.nx === 0 && f.ny === 0 && f.nz === 0) flat = true
    faces.push(f)
  }
  if (flat) return fallbackHit(a, b, verts, size)

  let best = faces[0]
  const epaTol = 1e-7 * size
  for (let iter = 0; iter < EPA_LIMIT; iter++) {
    best = faces[0]
    for (const f of faces) if (f.d < best.d) best = f
    const w = support(a, b, best.nx, best.ny, best.nz)
    const along = w.x * best.nx + w.y * best.ny + w.z * best.nz
    if (along - best.d <= epaTol || !distinct(verts, w, tol)) break
    // Faces the new point sees.
    const visible: Face[] = []
    const kept: Face[] = []
    for (const f of faces) {
      const v = verts[f.i]
      if ((w.x - v.x) * f.nx + (w.y - v.y) * f.ny + (w.z - v.z) * f.nz > epaTol * 0.01) visible.push(f)
      else kept.push(f)
    }
    if (visible.length === 0) break
    const horizon: [number, number][] = []
    for (const f of visible) {
      for (const [x, y] of [
        [f.i, f.j],
        [f.j, f.k],
        [f.k, f.i],
      ] as const) {
        const shared = visible.some((g) => g !== f && ((g.i === y && g.j === x) || (g.j === y && g.k === x) || (g.k === y && g.i === x)))
        if (!shared) horizon.push([x, y])
      }
    }
    const index = verts.length
    verts.push(w)
    faces.length = 0
    for (const f of kept) faces.push(f)
    for (const [x, y] of horizon) faces.push(faceOf(verts, x, y, index))
    if (verts.length > 64) break
  }
  best = faces[0]
  for (const f of faces) if (f.d < best.d) best = f

  let nx = best.nx
  let ny = best.ny
  let nz = best.nz
  if (nx === 0 && ny === 0 && nz === 0) return fallbackHit(a, b, verts, size)
  // Snap to an analytic cap, side, or face direction when the Minkowski difference is curved or EPA stopped short.
  const refined = refine(a, b, nx, ny, nz, size)
  nx = refined[0]
  ny = refined[1]
  nz = refined[2]
  const { d, v } = depthAlong(a, b, nx, ny, nz)
  const ra = marginOf(a)
  const rb = marginOf(b)
  const depth = d + ra + rb
  if (depth <= 0) return null
  // The Minkowski normal points from A into B; the hit's normal points from B to A.
  return {
    nx: 0 - nx,
    ny: 0 - ny,
    nz: 0 - nz,
    px: v.bx - nx * rb,
    py: v.by - ny * rb,
    pz: v.bz - nz * rb,
    depth,
  }
}

// Candidates for the penetration direction, searched for the one of least depth.
function refine(a: WorldShape, b: WorldShape, nx: number, ny: number, nz: number, size: number): Vec {
  const candidates: Vec[] = [[nx, ny, nz]]
  const push = (x: number, y: number, z: number) => {
    const len = Math.sqrt(x * x + y * y + z * z)
    if (len < 1e-12) return
    const sign = x * nx + y * ny + z * nz >= 0 ? 1 : -1
    candidates.push([(sign * x) / len, (sign * y) / len, (sign * z) / len])
  }
  for (const s of [a, b]) {
    if (s.kind === 'box') {
      const r = s.rot
      push(r[0], r[3], r[6])
      push(r[1], r[4], r[7])
      push(r[2], r[5], r[8])
    } else if (s.kind === 'cylinder') {
      push(s.ax, s.ay, s.az)
      const along = nx * s.ax + ny * s.ay + nz * s.az
      push(nx - s.ax * along, ny - s.ay * along, nz - s.az * along)
      const ox = b.cx - a.cx
      const oy = b.cy - a.cy
      const oz = b.cz - a.cz
      const oAlong = ox * s.ax + oy * s.ay + oz * s.az
      push(ox - s.ax * oAlong, oy - s.ay * oAlong, oz - s.az * oAlong)
    }
  }
  if (a.kind === 'cylinder' && b.kind === 'cylinder') {
    push(a.ay * b.az - a.az * b.ay, a.az * b.ax - a.ax * b.az, a.ax * b.ay - a.ay * b.ax)
  }
  const depthOf = (c: Vec) => depthAlong(a, b, c[0], c[1], c[2]).d
  let best = candidates[0]
  let bestD = depthOf(best)
  const slack = 1e-6 * size
  for (let i = 1; i < candidates.length; i++) {
    const c = candidates[i]
    const d = depthOf(c)
    if (d < bestD - slack) {
      best = c
      bestD = d
    } else if (d <= bestD + slack && isFeatureAxis(a, b, c) && !isFeatureAxis(a, b, best)) {
      // Prefer an exact face or cap direction when it is as good as EPA's.
      best = c
      bestD = d
    }
  }
  return best
}

function isFeatureAxis(a: WorldShape, b: WorldShape, c: Vec): boolean {
  for (const s of [a, b]) {
    if (s.kind === 'box') {
      const r = s.rot
      for (let k = 0; k < 3; k++) {
        if (Math.abs(c[0] * r[k] + c[1] * r[k + 3] + c[2] * r[k + 6]) > 0.999999) return true
      }
    } else if (s.kind === 'cylinder') {
      const along = Math.abs(c[0] * s.ax + c[1] * s.ay + c[2] * s.az)
      if (along > 0.999999 || along < 1e-6) return true
    }
  }
  return false
}

// When the polytope has no volume, the least depth over the support directions that made it.
function fallbackHit(a: WorldShape, b: WorldShape, verts: readonly Vertex[], size: number): Hit | null {
  const dirs: Vec[] = []
  for (const v of verts) {
    const len = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z)
    if (len > 0) dirs.push([v.x / len, v.y / len, v.z / len], [-v.x / len, -v.y / len, -v.z / len])
  }
  for (const d of SEARCH) dirs.push(d)
  let best: Vec = [0, 1, 0]
  let bestD = Number.POSITIVE_INFINITY
  for (const d of dirs) {
    const depth = depthAlong(a, b, d[0], d[1], d[2]).d
    if (depth < bestD - 1e-9 * size) {
      best = d
      bestD = depth
    }
  }
  const ra = marginOf(a)
  const rb = marginOf(b)
  const depth = bestD + ra + rb
  if (depth <= 0) return null
  const v = support(a, b, best[0], best[1], best[2])
  return { nx: 0 - best[0], ny: 0 - best[1], nz: 0 - best[2], px: v.bx - best[0] * rb, py: v.by - best[1] * rb, pz: v.bz - best[2] * rb, depth }
}

// The contact between two convex shapes, or null when they do not overlap.
export function convexHit(a: WorldShape, b: WorldShape): Hit | null {
  const size = Math.max(sizeOf(a), sizeOf(b), 1e-6)
  const ra = marginOf(a)
  const rb = marginOf(b)
  const margin = ra + rb
  let dx = a.cx - b.cx
  let dy = a.cy - b.cy
  let dz = a.cz - b.cz
  if (dx * dx + dy * dy + dz * dz === 0) {
    dx = 0
    dy = 1
    dz = 0
  }
  const simplex: Vertex[] = [support(a, b, dx, dy, dz)]
  const weights = [1, 0, 0, 0]
  const closest: Vec = [simplex[0].x, simplex[0].y, simplex[0].z]
  const tol = 1e-10 * size
  let intersecting = false
  for (let iter = 0; ; iter++) {
    const distSq = closest[0] * closest[0] + closest[1] * closest[1] + closest[2] * closest[2]
    if (distSq <= tol * tol) {
      intersecting = true
      break
    }
    const v = support(a, b, 0 - closest[0], 0 - closest[1], 0 - closest[2])
    const progress = distSq - (closest[0] * v.x + closest[1] * v.y + closest[2] * v.z)
    if (progress <= tol * Math.sqrt(distSq) || !distinct(simplex, v, tol * 0.1)) break
    if (iter >= GJK_LIMIT) {
      // Out of iterations: the cores are apart by no more than the last distance, so treat a near touch as a contact.
      if (distSq <= 1e-6 * size * size) intersecting = true
      break
    }
    simplex.push(v)
    solveSimplex(simplex, weights, closest)
  }
  if (intersecting) return epa(a, b, simplex, size)
  const distSq = closest[0] * closest[0] + closest[1] * closest[1] + closest[2] * closest[2]
  const dist = Math.sqrt(distSq)
  if (dist >= margin) return null
  // Witness points of the cores from the simplex's barycentric weights.
  let bx = 0
  let by = 0
  let bz = 0
  for (let i = 0; i < simplex.length; i++) {
    const w = weights[i]
    bx += simplex[i].bx * w
    by += simplex[i].by * w
    bz += simplex[i].bz * w
  }
  const nx = closest[0] / dist
  const ny = closest[1] / dist
  const nz = closest[2] / dist
  return { nx, ny, nz, px: bx + nx * rb, py: by + ny * rb, pz: bz + nz * rb, depth: margin - dist }
}

// A lower bound on the distance between two convex shapes: 0 when they touch or overlap. When given, normal receives the unit direction from b to a along which that separation holds.
export function convexGap(a: WorldShape, b: WorldShape, normal?: [number, number, number]): number {
  const size = Math.max(sizeOf(a), sizeOf(b), 1e-6)
  let dx = a.cx - b.cx
  let dy = a.cy - b.cy
  let dz = a.cz - b.cz
  if (dx * dx + dy * dy + dz * dz === 0) {
    dx = 0
    dy = 1
    dz = 0
  }
  const simplex: Vertex[] = [support(a, b, dx, dy, dz)]
  const weights = [1, 0, 0, 0]
  const closest: Vec = [simplex[0].x, simplex[0].y, simplex[0].z]
  const tol = 1e-10 * size
  let lower = 0
  for (let iter = 0; iter <= GJK_LIMIT; iter++) {
    const distSq = closest[0] * closest[0] + closest[1] * closest[1] + closest[2] * closest[2]
    if (distSq <= tol * tol) return 0
    const dist = Math.sqrt(distSq)
    const v = support(a, b, 0 - closest[0], 0 - closest[1], 0 - closest[2])
    const projection = (closest[0] * v.x + closest[1] * v.y + closest[2] * v.z) / dist
    if (normal !== undefined && projection > lower) {
      normal[0] = closest[0] / dist
      normal[1] = closest[1] / dist
      normal[2] = closest[2] / dist
    }
    lower = Math.max(lower, projection)
    if (dist - projection <= tol || !distinct(simplex, v, tol * 0.1)) break
    simplex.push(v)
    solveSimplex(simplex, weights, closest)
  }
  return Math.max(0, lower - marginOf(a) - marginOf(b))
}

// Half the width of a box along a unit axis.
export function boxRadius(b: BoxShape, x: number, y: number, z: number): number {
  const r = b.rot
  return Math.abs(x * r[0] + y * r[3] + z * r[6]) * b.hx + Math.abs(x * r[1] + y * r[4] + z * r[7]) * b.hy + Math.abs(x * r[2] + y * r[5] + z * r[8]) * b.hz
}
