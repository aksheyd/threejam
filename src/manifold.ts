// Multi-point contact manifolds for the rigid body solver.
import type { BoxShape, CapsuleShape, CylinderShape, Hit, WorldShape } from './gjk.ts'

export interface ContactPoint {
  readonly px: number
  readonly py: number
  readonly pz: number
  readonly depth: number
  readonly id: number
}

export interface Manifold {
  readonly nx: number
  readonly ny: number
  readonly nz: number
  readonly points: readonly ContactPoint[]
  readonly depth: number
}

type Vec = [number, number, number]

interface Corner {
  x: number
  y: number
  z: number
  id: number
}

const dot = (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => ax * bx + ay * by + az * bz

function single(hit: Hit, id = 0): Manifold {
  return { nx: hit.nx, ny: hit.ny, nz: hit.nz, points: [{ px: hit.px, py: hit.py, pz: hit.pz, depth: hit.depth, id }], depth: hit.depth }
}

function finish(nx: number, ny: number, nz: number, points: ContactPoint[], hit: Hit): Manifold {
  if (points.length === 0) return single(hit)
  const reduced = reduce(points, nx, ny, nz)
  reduced.sort((p, q) => p.id - q.id || p.depth - q.depth)
  for (let i = 1; i < reduced.length; i++) {
    if (reduced[i].id <= reduced[i - 1].id) reduced[i] = { ...reduced[i], id: reduced[i - 1].id + 1 }
  }
  let depth = 0
  for (const p of reduced) if (p.depth > depth) depth = p.depth
  return { nx, ny, nz, points: reduced, depth }
}

// Keeps at most four points: the deepest, the farthest from it, and the two that span the most area on either side.
function reduce(points: ContactPoint[], nx: number, ny: number, nz: number): ContactPoint[] {
  if (points.length <= 4) return points
  let first = points[0]
  for (const p of points) if (p.depth > first.depth || (p.depth === first.depth && p.id < first.id)) first = p
  let second = first
  let far = -1
  for (const p of points) {
    const d = (p.px - first.px) * (p.px - first.px) + (p.py - first.py) * (p.py - first.py) + (p.pz - first.pz) * (p.pz - first.pz)
    if (d > far) {
      far = d
      second = p
    }
  }
  const ex = second.px - first.px
  const ey = second.py - first.py
  const ez = second.pz - first.pz
  const sideX = ny * ez - nz * ey
  const sideY = nz * ex - nx * ez
  const sideZ = nx * ey - ny * ex
  let third = first
  let fourth = first
  let most = Number.NEGATIVE_INFINITY
  let least = Number.POSITIVE_INFINITY
  for (const p of points) {
    const s = dot(sideX, sideY, sideZ, p.px - first.px, p.py - first.py, p.pz - first.pz)
    if (s > most) {
      most = s
      third = p
    }
    if (s < least) {
      least = s
      fourth = p
    }
  }
  const out: ContactPoint[] = []
  for (const p of [first, second, third, fourth]) if (!out.includes(p)) out.push(p)
  return out
}

// The id of a corner a clip makes, from the clip edge and the polygon edge it cuts.
function clipId(edge: number, from: number, to: number): number {
  let h = Math.imul(edge ^ 0x9e3779b9, 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13) ^ from, 0xc2b2ae35)
  h = Math.imul(h ^ (h >>> 16) ^ to, 0x27d4eb2f)
  return ((h ^ (h >>> 15)) >>> 0) | 0x8000
}

// Sutherland-Hodgman: keeps the part of the polygon where (p - o) · n <= 0.
function clipPlane(poly: readonly Corner[], ox: number, oy: number, oz: number, nx: number, ny: number, nz: number, edge: number): Corner[] {
  const out: Corner[] = []
  const n = poly.length
  for (let i = 0; i < n; i++) {
    const cur = poly[i]
    const next = poly[(i + 1) % n]
    const dc = dot(cur.x - ox, cur.y - oy, cur.z - oz, nx, ny, nz)
    const dn = dot(next.x - ox, next.y - oy, next.z - oz, nx, ny, nz)
    if (dc <= 0) out.push(cur)
    if ((dc < 0 && dn > 0) || (dc > 0 && dn < 0)) {
      const t = dc / (dc - dn)
      out.push({ x: cur.x + (next.x - cur.x) * t, y: cur.y + (next.y - cur.y) * t, z: cur.z + (next.z - cur.z) * t, id: clipId(edge, cur.id, next.id) })
    }
  }
  return out
}

// The box's face whose outward normal is axis k with the given sign, as four world corners.
function boxFace(b: BoxShape, k: number, sign: number, base: number): Corner[] {
  const r = b.rot
  const h = [b.hx, b.hy, b.hz]
  const u = (k + 1) % 3
  const v = (k + 2) % 3
  const out: Corner[] = []
  const signs = [
    [1, 1],
    [-1, 1],
    [-1, -1],
    [1, -1],
  ]
  for (let i = 0; i < 4; i++) {
    const l = [0, 0, 0]
    l[k] = sign * h[k]
    l[u] = signs[i][0] * h[u]
    l[v] = signs[i][1] * h[v]
    out.push({
      x: b.cx + r[0] * l[0] + r[1] * l[1] + r[2] * l[2],
      y: b.cy + r[3] * l[0] + r[4] * l[1] + r[5] * l[2],
      z: b.cz + r[6] * l[0] + r[7] * l[1] + r[8] * l[2],
      id: base + i,
    })
  }
  return out
}

function axisOf(r: readonly number[], k: number): Vec {
  return [r[k], r[k + 3], r[k + 6]]
}

function projRadius(b: BoxShape, x: number, y: number, z: number): number {
  const r = b.rot
  return Math.abs(dot(x, y, z, r[0], r[3], r[6])) * b.hx + Math.abs(dot(x, y, z, r[1], r[4], r[7])) * b.hy + Math.abs(dot(x, y, z, r[2], r[5], r[8])) * b.hz
}

// The box face most opposed to a world direction, as its axis and sign.
function incidentFace(b: BoxShape, dx: number, dy: number, dz: number): { readonly k: number; readonly sign: number } {
  let best = 0
  let bestDot = 0
  for (let k = 0; k < 3; k++) {
    const a = axisOf(b.rot, k)
    const d = dot(dx, dy, dz, a[0], a[1], a[2])
    if (Math.abs(d) > Math.abs(bestDot)) {
      best = k
      bestDot = d
    }
  }
  return { k: best, sign: bestDot > 0 ? -1 : 1 }
}

export function boxBoxManifold(a: BoxShape, b: BoxShape, hit: Hit): Manifold {
  const tx = b.cx - a.cx
  const ty = b.cy - a.cy
  const tz = b.cz - a.cz
  // Face axes of A and of B, then edge pairs; each candidate's separation.
  let facePen = Number.POSITIVE_INFINITY
  let faceKind = 0
  let faceAxis = 0
  let faceSign = 1
  for (let owner = 0; owner < 2; owner++) {
    const s = owner === 0 ? a : b
    for (let k = 0; k < 3; k++) {
      const ax = axisOf(s.rot, k)
      const dist = dot(tx, ty, tz, ax[0], ax[1], ax[2])
      const pen = projRadius(a, ax[0], ax[1], ax[2]) + projRadius(b, ax[0], ax[1], ax[2]) - Math.abs(dist)
      if (pen < facePen - 1e-9) {
        facePen = pen
        faceKind = owner
        faceAxis = k
        // The reference normal points from the owner toward the other box.
        faceSign = owner === 0 ? (dist >= 0 ? 1 : -1) : dist >= 0 ? -1 : 1
      }
    }
  }
  let edgePen = Number.POSITIVE_INFINITY
  let edgeI = -1
  let edgeJ = -1
  let edgeN: Vec = [0, 0, 0]
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const ea = axisOf(a.rot, i)
      const eb = axisOf(b.rot, j)
      let cx = ea[1] * eb[2] - ea[2] * eb[1]
      let cy = ea[2] * eb[0] - ea[0] * eb[2]
      let cz = ea[0] * eb[1] - ea[1] * eb[0]
      const len = Math.sqrt(cx * cx + cy * cy + cz * cz)
      if (len < 1e-6) continue
      cx /= len
      cy /= len
      cz /= len
      const dist = dot(tx, ty, tz, cx, cy, cz)
      const pen = projRadius(a, cx, cy, cz) + projRadius(b, cx, cy, cz) - Math.abs(dist)
      if (pen < edgePen) {
        edgePen = pen
        edgeI = i
        edgeJ = j
        // Pointing from A toward B.
        edgeN = dist >= 0 ? [cx, cy, cz] : [0 - cx, 0 - cy, 0 - cz]
      }
    }
  }
  const size = Math.min(Math.max(a.hx, a.hy, a.hz), Math.max(b.hx, b.hy, b.hz))
  if (edgeI >= 0 && edgePen < facePen - 0.05 * Math.max(facePen, 0.01 * size) - 1e-4) {
    return edgeManifold(a, b, edgeI, edgeJ, edgeN, edgePen)
  }
  const ref = faceKind === 0 ? a : b
  const inc = faceKind === 0 ? b : a
  const refAxis = axisOf(ref.rot, faceAxis)
  // Outward normal of the reference face.
  const rx = refAxis[0] * faceSign
  const ry = refAxis[1] * faceSign
  const rz = refAxis[2] * faceSign
  const refFace = boxFace(ref, faceAxis, faceSign, 0)
  const incident = incidentFace(inc, rx, ry, rz)
  let poly = boxFace(inc, incident.k, incident.sign, 16 + (incident.k * 2 + (incident.sign > 0 ? 1 : 0)) * 4)
  for (let s = 0; s < 4; s++) {
    const p = refFace[s]
    const q = refFace[(s + 1) % 4]
    const ex = q.x - p.x
    const ey = q.y - p.y
    const ez = q.z - p.z
    // Side plane normal pointing outward from the reference face.
    let sx = ey * rz - ez * ry
    let sy = ez * rx - ex * rz
    let sz = ex * ry - ey * rx
    const mx = ref.cx - p.x
    const my = ref.cy - p.y
    const mz = ref.cz - p.z
    if (dot(sx, sy, sz, mx, my, mz) > 0) {
      sx = 0 - sx
      sy = 0 - sy
      sz = 0 - sz
    }
    poly = clipPlane(poly, p.x, p.y, p.z, sx, sy, sz, s + 1)
    if (poly.length === 0) break
  }
  const onRef = refFace[0]
  const points: ContactPoint[] = []
  for (const c of poly) {
    const sep = dot(c.x - onRef.x, c.y - onRef.y, c.z - onRef.z, rx, ry, rz)
    if (sep > 1e-5 * Math.max(1, size)) continue
    // Midpoint between the incident point and its projection on the reference face.
    points.push({ px: c.x - rx * sep * 0.5, py: c.y - ry * sep * 0.5, pz: c.z - rz * sep * 0.5, depth: Math.max(0, 0 - sep), id: (faceKind === 0 ? 0x10000 : 0x20000) + c.id })
  }
  // The hit's normal points from B to A; the reference face normal points away from the reference box.
  const nx = faceKind === 0 ? 0 - rx : rx
  const ny = faceKind === 0 ? 0 - ry : ry
  const nz = faceKind === 0 ? 0 - rz : rz
  if (points.length === 0) return single({ ...hit, nx, ny, nz })
  return finish(nx, ny, nz, points, hit)
}

function boxEdge(b: BoxShape, k: number, dirX: number, dirY: number, dirZ: number): [Vec, Vec] {
  const r = b.rot
  const h = [b.hx, b.hy, b.hz]
  const l = [0, 0, 0]
  for (let m = 0; m < 3; m++) {
    if (m === k) continue
    const ax = axisOf(r, m)
    l[m] = dot(dirX, dirY, dirZ, ax[0], ax[1], ax[2]) >= 0 ? h[m] : 0 - h[m]
  }
  const end = (sign: number): Vec => {
    const e = [l[0], l[1], l[2]]
    e[k] = sign * h[k]
    return [b.cx + r[0] * e[0] + r[1] * e[1] + r[2] * e[2], b.cy + r[3] * e[0] + r[4] * e[1] + r[5] * e[2], b.cz + r[6] * e[0] + r[7] * e[1] + r[8] * e[2]]
  }
  return [end(-1), end(1)]
}

function closestOnSegments(p1: Vec, q1: Vec, p2: Vec, q2: Vec): [Vec, Vec] {
  const d1: Vec = [q1[0] - p1[0], q1[1] - p1[1], q1[2] - p1[2]]
  const d2: Vec = [q2[0] - p2[0], q2[1] - p2[1], q2[2] - p2[2]]
  const r: Vec = [p1[0] - p2[0], p1[1] - p2[1], p1[2] - p2[2]]
  const a = dot(d1[0], d1[1], d1[2], d1[0], d1[1], d1[2])
  const e = dot(d2[0], d2[1], d2[2], d2[0], d2[1], d2[2])
  const f = dot(d2[0], d2[1], d2[2], r[0], r[1], r[2])
  const c = dot(d1[0], d1[1], d1[2], r[0], r[1], r[2])
  const b = dot(d1[0], d1[1], d1[2], d2[0], d2[1], d2[2])
  const denom = a * e - b * b
  let s = denom > 1e-12 ? Math.min(1, Math.max(0, (b * f - c * e) / denom)) : 0
  let t = e > 1e-12 ? (b * s + f) / e : 0
  if (t < 0) {
    t = 0
    s = a > 1e-12 ? Math.min(1, Math.max(0, 0 - c / a)) : 0
  } else if (t > 1) {
    t = 1
    s = a > 1e-12 ? Math.min(1, Math.max(0, (b - c) / a)) : 0
  }
  return [
    [p1[0] + d1[0] * s, p1[1] + d1[1] * s, p1[2] + d1[2] * s],
    [p2[0] + d2[0] * t, p2[1] + d2[1] * t, p2[2] + d2[2] * t],
  ]
}

function edgeManifold(a: BoxShape, b: BoxShape, i: number, j: number, n: Vec, pen: number): Manifold {
  // n points from A toward B.
  const [p1, q1] = boxEdge(a, i, n[0], n[1], n[2])
  const [p2, q2] = boxEdge(b, j, 0 - n[0], 0 - n[1], 0 - n[2])
  const [c1, c2] = closestOnSegments(p1, q1, p2, q2)
  const depth = Math.max(0, pen)
  const point: ContactPoint = { px: (c1[0] + c2[0]) * 0.5, py: (c1[1] + c2[1]) * 0.5, pz: (c1[2] + c2[2]) * 0.5, depth, id: 0x30000 + i * 3 + j }
  return { nx: 0 - n[0], ny: 0 - n[1], nz: 0 - n[2], points: [point], depth }
}

// Two points where a capsule lies flat on a box face, clipped to that face.
function capsuleBoxManifold(c: CapsuleShape, b: BoxShape, hit: Hit, flipped: boolean): Manifold {
  // n points from the box to the capsule.
  const nx = flipped ? 0 - hit.nx : hit.nx
  const ny = flipped ? 0 - hit.ny : hit.ny
  const nz = flipped ? 0 - hit.nz : hit.nz
  const along = dot(c.ax, c.ay, c.az, nx, ny, nz)
  if (Math.abs(along) > 0.087 || c.halfSeg <= 0) return single(hit)
  // The box face the normal belongs to.
  const face = incidentFace(b, 0 - nx, 0 - ny, 0 - nz)
  const faceAxis = axisOf(b.rot, face.k)
  const fx = faceAxis[0] * face.sign
  const fy = faceAxis[1] * face.sign
  const fz = faceAxis[2] * face.sign
  if (dot(fx, fy, fz, nx, ny, nz) < 0.95) return single(hit)
  const r = b.rot
  const h = [b.hx, b.hy, b.hz]
  // Capsule segment in box local space.
  const ox = c.cx - b.cx
  const oy = c.cy - b.cy
  const oz = c.cz - b.cz
  const lo: Vec = [dot(ox, oy, oz, r[0], r[3], r[6]), dot(ox, oy, oz, r[1], r[4], r[7]), dot(ox, oy, oz, r[2], r[5], r[8])]
  const la: Vec = [dot(c.ax, c.ay, c.az, r[0], r[3], r[6]), dot(c.ax, c.ay, c.az, r[1], r[4], r[7]), dot(c.ax, c.ay, c.az, r[2], r[5], r[8])]
  let t0 = 0 - c.halfSeg
  let t1 = c.halfSeg
  for (let m = 0; m < 3; m++) {
    if (m === face.k) continue
    const p = lo[m]
    const d = la[m]
    if (Math.abs(d) < 1e-12) {
      if (p < 0 - h[m] || p > h[m]) return single(hit)
      continue
    }
    let ta = (0 - h[m] - p) / d
    let tb = (h[m] - p) / d
    if (ta > tb) [ta, tb] = [tb, ta]
    if (ta > t0) t0 = ta
    if (tb < t1) t1 = tb
  }
  if (t1 - t0 <= 1e-6 * Math.max(1e-3, c.halfSeg)) return single(hit)
  const points: ContactPoint[] = []
  for (const [id, t] of [t0, t1].entries()) {
    const sx = c.cx + c.ax * t
    const sy = c.cy + c.ay * t
    const sz = c.cz + c.az * t
    // Distance from the segment point to the face plane, along the face normal.
    const gap = dot(sx - b.cx, sy - b.cy, sz - b.cz, fx, fy, fz) - h[face.k]
    const depth = c.r - gap
    if (depth <= 0) continue
    const px = sx - fx * (gap + c.r) * 0.5
    const py = sy - fy * (gap + c.r) * 0.5
    const pz = sz - fz * (gap + c.r) * 0.5
    points.push({ px, py, pz, depth, id: 0x40000 + id })
  }
  if (points.length < 2) return single(hit)
  return finish(hit.nx, hit.ny, hit.nz, points, hit)
}

// Two points where two capsules lie side by side.
function capsuleCapsuleManifold(a: CapsuleShape, b: CapsuleShape, hit: Hit): Manifold {
  const align = Math.abs(dot(a.ax, a.ay, a.az, b.ax, b.ay, b.az))
  const along = Math.abs(dot(a.ax, a.ay, a.az, hit.nx, hit.ny, hit.nz))
  if (align < 0.99 || along > 0.087 || a.halfSeg <= 0 || b.halfSeg <= 0) return single(hit)
  // Overlap of B's segment projected onto A's axis.
  const ox = b.cx - a.cx
  const oy = b.cy - a.cy
  const oz = b.cz - a.cz
  const mid = dot(ox, oy, oz, a.ax, a.ay, a.az)
  const half = b.halfSeg * align
  const t0 = Math.max(0 - a.halfSeg, mid - half)
  const t1 = Math.min(a.halfSeg, mid + half)
  if (t1 - t0 <= 1e-6 * Math.max(1e-3, a.halfSeg)) return single(hit)
  const sum = a.r + b.r
  const points: ContactPoint[] = []
  for (const [id, t] of [t0, t1].entries()) {
    const sx = a.cx + a.ax * t
    const sy = a.cy + a.ay * t
    const sz = a.cz + a.az * t
    // Distance from the segment point to B's axis, along the normal.
    const tb = dot(sx - b.cx, sy - b.cy, sz - b.cz, b.ax, b.ay, b.az)
    const qx = b.cx + b.ax * tb
    const qy = b.cy + b.ay * tb
    const qz = b.cz + b.az * tb
    const gap = dot(sx - qx, sy - qy, sz - qz, hit.nx, hit.ny, hit.nz)
    const depth = sum - gap
    if (depth <= 0) continue
    points.push({ px: qx + hit.nx * (b.r - depth * 0.5), py: qy + hit.ny * (b.r - depth * 0.5), pz: qz + hit.nz * (b.r - depth * 0.5), depth, id: 0x50000 + id })
  }
  if (points.length < 2) return single(hit)
  return finish(hit.nx, hit.ny, hit.nz, points, hit)
}

const RIM = 12

// The cylinder's cap facing a world direction, as a polygon of world points.
function capPolygon(c: CylinderShape, dx: number, dy: number, dz: number): { readonly poly: Corner[]; readonly sign: number } {
  const sign = dot(dx, dy, dz, c.ax, c.ay, c.az) >= 0 ? 1 : -1
  const r = c.rot
  const poly: Corner[] = []
  for (let i = 0; i < RIM; i++) {
    const u = c.r * COS[i]
    const w = c.r * SIN[i]
    const v = sign * c.halfH
    poly.push({ x: c.cx + r[0] * u + r[1] * v + r[2] * w, y: c.cy + r[3] * u + r[4] * v + r[5] * w, z: c.cz + r[6] * u + r[7] * v + r[8] * w, id: i })
  }
  return { poly, sign }
}

// cos and sin of 0, 30, ..., 330 degrees.
const C30 = 0.8660254037844386
const COS = [1, C30, 0.5, 0, -0.5, -C30, -1, -C30, -0.5, 0, 0.5, C30]
const SIN = [0, 0.5, C30, 1, C30, 0.5, 0, -0.5, -C30, -1, -C30, -0.5]

// Clips a cap polygon to the part of the other shape that faces it.
function clipToOther(poly: Corner[], other: WorldShape, nx: number, ny: number, nz: number): Corner[] {
  // (nx, ny, nz) points from the other shape toward the cylinder.
  if (other.kind === 'box') {
    const face = incidentFace(other, 0 - nx, 0 - ny, 0 - nz)
    const fa = axisOf(other.rot, face.k)
    const rx = fa[0] * face.sign
    const ry = fa[1] * face.sign
    const rz = fa[2] * face.sign
    const refFace = boxFace(other, face.k, face.sign, 0)
    let out = poly
    for (let s = 0; s < 4 && out.length > 0; s++) {
      const p = refFace[s]
      const q = refFace[(s + 1) % 4]
      let sx = (q.y - p.y) * rz - (q.z - p.z) * ry
      let sy = (q.z - p.z) * rx - (q.x - p.x) * rz
      let sz = (q.x - p.x) * ry - (q.y - p.y) * rx
      if (dot(sx, sy, sz, other.cx - p.x, other.cy - p.y, other.cz - p.z) > 0) {
        sx = 0 - sx
        sy = 0 - sy
        sz = 0 - sz
      }
      out = clipPlane(out, p.x, p.y, p.z, sx, sy, sz, s + 1)
    }
    return out
  }
  if (other.kind === 'cylinder') {
    // Clip to the other cylinder's rim, seen along its axis.
    const r = other.rot
    let out = poly
    for (let i = 0; i < RIM && out.length > 0; i++) {
      const u = COS[i]
      const w = SIN[i]
      const ex = r[0] * u + r[2] * w
      const ey = r[3] * u + r[5] * w
      const ez = r[6] * u + r[8] * w
      const px = other.cx + ex * other.r
      const py = other.cy + ey * other.r
      const pz = other.cz + ez * other.r
      out = clipPlane(out, px, py, pz, ex, ey, ez, 8 + i)
    }
    return out
  }
  return poly
}

// Depth of a world point behind the surface of the other shape along the normal from the other toward the cylinder.
function depthOnOther(other: WorldShape, x: number, y: number, z: number, nx: number, ny: number, nz: number): number {
  if (other.kind === 'box') {
    const r = other.rot
    const lx = dot(x - other.cx, y - other.cy, z - other.cz, r[0], r[3], r[6])
    const ly = dot(x - other.cx, y - other.cy, z - other.cz, r[1], r[4], r[7])
    const lz = dot(x - other.cx, y - other.cy, z - other.cz, r[2], r[5], r[8])
    const face = incidentFace(other, 0 - nx, 0 - ny, 0 - nz)
    const l = [lx, ly, lz]
    const h = [other.hx, other.hy, other.hz]
    const fa = axisOf(r, face.k)
    const facing = Math.abs(dot(nx, ny, nz, fa[0], fa[1], fa[2]))
    return (h[face.k] - face.sign * l[face.k]) / Math.max(0.2, facing)
  }
  if (other.kind === 'cylinder') {
    const r = other.rot
    const dx = x - other.cx
    const dy = y - other.cy
    const dz = z - other.cz
    const lx = dot(dx, dy, dz, r[0], r[3], r[6])
    const ly = dot(dx, dy, dz, r[1], r[4], r[7])
    const lz = dot(dx, dy, dz, r[2], r[5], r[8])
    const nly = dot(nx, ny, nz, r[1], r[4], r[7])
    if (Math.abs(nly) > 0.95) return (other.halfH - (nly > 0 ? ly : 0 - ly)) / Math.abs(nly)
    const lnx = dot(nx, ny, nz, r[0], r[3], r[6])
    const lnz = dot(nx, ny, nz, r[2], r[5], r[8])
    const len = Math.sqrt(lnx * lnx + lnz * lnz)
    if (len < 1e-9) return 0
    return other.r - (lx * lnx + lz * lnz) / len
  }
  return 0
}

function cylinderManifold(c: CylinderShape, other: WorldShape, hit: Hit, flipped: boolean): Manifold {
  // n points from the other shape to the cylinder.
  const nx = flipped ? 0 - hit.nx : hit.nx
  const ny = flipped ? 0 - hit.ny : hit.ny
  const nz = flipped ? 0 - hit.nz : hit.nz
  const along = dot(c.ax, c.ay, c.az, nx, ny, nz)
  const points: ContactPoint[] = []
  if (Math.abs(along) > 0.95) {
    const { poly } = capPolygon(c, 0 - nx, 0 - ny, 0 - nz)
    const clipped = clipToOther(poly, other, nx, ny, nz)
    for (const p of clipped) {
      const depth = depthOnOther(other, p.x, p.y, p.z, nx, ny, nz)
      if (depth < 0) continue
      points.push({ px: p.x + nx * depth * 0.5, py: p.y + ny * depth * 0.5, pz: p.z + nz * depth * 0.5, depth, id: 0x60000 + (flipped ? 0x800 : 0) + p.id })
    }
    // Keep the rim points nearest the four quarter turns when the cap is whole, so a resting cap rests on four points.
    if (points.length === RIM && clipped === poly) {
      const quarter = points.filter((p) => (p.id & 0xff) % 3 === 0)
      return finish(hit.nx, hit.ny, hit.nz, quarter, hit)
    }
  } else if (Math.abs(along) < 0.05) {
    // The rim line along the axis, toward the other shape.
    const ox = 0 - (nx - c.ax * along)
    const oy = 0 - (ny - c.ay * along)
    const oz = 0 - (nz - c.az * along)
    const len = Math.sqrt(ox * ox + oy * oy + oz * oz)
    if (len < 1e-9) return single(hit)
    const ux = (ox / len) * c.r
    const uy = (oy / len) * c.r
    const uz = (oz / len) * c.r
    // Overlap of the axis with the other shape's extent along the cylinder axis.
    let t0 = 0 - c.halfH
    let t1 = c.halfH
    if (other.kind === 'box') {
      const br = other.rot
      const h = [other.hx, other.hy, other.hz]
      const dx = c.cx + ux - other.cx
      const dy = c.cy + uy - other.cy
      const dz = c.cz + uz - other.cz
      const lo = [dot(dx, dy, dz, br[0], br[3], br[6]), dot(dx, dy, dz, br[1], br[4], br[7]), dot(dx, dy, dz, br[2], br[5], br[8])]
      const la = [dot(c.ax, c.ay, c.az, br[0], br[3], br[6]), dot(c.ax, c.ay, c.az, br[1], br[4], br[7]), dot(c.ax, c.ay, c.az, br[2], br[5], br[8])]
      for (let m = 0; m < 3; m++) {
        if (Math.abs(la[m]) < 1e-12) {
          if (lo[m] < 0 - h[m] || lo[m] > h[m]) return single(hit)
          continue
        }
        let ta = (0 - h[m] - lo[m]) / la[m]
        let tb = (h[m] - lo[m]) / la[m]
        if (ta > tb) [ta, tb] = [tb, ta]
        if (ta > t0) t0 = ta
        if (tb < t1) t1 = tb
      }
    } else if (other.kind === 'cylinder') {
      const mid = dot(other.cx - c.cx, other.cy - c.cy, other.cz - c.cz, c.ax, c.ay, c.az)
      const align = Math.abs(dot(other.ax, other.ay, other.az, c.ax, c.ay, c.az))
      const half = other.halfH * align + other.r * Math.sqrt(Math.max(0, 1 - align * align))
      t0 = Math.max(t0, mid - half)
      t1 = Math.min(t1, mid + half)
    } else if (other.kind === 'capsule') {
      const mid = dot(other.cx - c.cx, other.cy - c.cy, other.cz - c.cz, c.ax, c.ay, c.az)
      const align = Math.abs(dot(other.ax, other.ay, other.az, c.ax, c.ay, c.az))
      const half = other.halfSeg * align
      t0 = Math.max(t0, mid - half)
      t1 = Math.min(t1, mid + half)
    }
    if (t1 - t0 <= 1e-6 * Math.max(1e-3, c.halfH)) return single(hit)
    for (const [id, t] of [t0, t1].entries()) {
      const x = c.cx + ux + c.ax * t
      const y = c.cy + uy + c.ay * t
      const z = c.cz + uz + c.az * t
      let depth = depthOnOther(other, x, y, z, nx, ny, nz)
      if (other.kind === 'capsule') {
        // Capsule: distance from the rim point to the capsule axis.
        const tb = dot(x - other.cx, y - other.cy, z - other.cz, other.ax, other.ay, other.az)
        const tc = Math.min(other.halfSeg, Math.max(0 - other.halfSeg, tb))
        const qx = other.cx + other.ax * tc
        const qy = other.cy + other.ay * tc
        const qz = other.cz + other.az * tc
        depth = other.r - dot(x - qx, y - qy, z - qz, nx, ny, nz)
      }
      if (depth <= 0) continue
      points.push({ px: x + nx * depth * 0.5, py: y + ny * depth * 0.5, pz: z + nz * depth * 0.5, depth, id: 0x70000 + (flipped ? 0x800 : 0) + id })
    }
  } else {
    return single(hit)
  }
  if (points.length < 2) return single(hit)
  return finish(hit.nx, hit.ny, hit.nz, points, hit)
}

function capsuleCylinderManifold(c: CapsuleShape, y: CylinderShape, hit: Hit, flipped: boolean): Manifold {
  // Capsule on a cylinder: two points when the capsule lies along the cylinder's side or across its cap.
  const nx = flipped ? 0 - hit.nx : hit.nx
  const ny = flipped ? 0 - hit.ny : hit.ny
  const nz = flipped ? 0 - hit.nz : hit.nz
  const along = dot(c.ax, c.ay, c.az, nx, ny, nz)
  if (Math.abs(along) > 0.087 || c.halfSeg <= 0) return single(hit)
  const cylAlong = dot(y.ax, y.ay, y.az, nx, ny, nz)
  // The capsule segment in cylinder local space, clipped to the cylinder.
  const r = y.rot
  const dx = c.cx - y.cx
  const dy = c.cy - y.cy
  const dz = c.cz - y.cz
  const lo: Vec = [dot(dx, dy, dz, r[0], r[3], r[6]), dot(dx, dy, dz, r[1], r[4], r[7]), dot(dx, dy, dz, r[2], r[5], r[8])]
  const la: Vec = [dot(c.ax, c.ay, c.az, r[0], r[3], r[6]), dot(c.ax, c.ay, c.az, r[1], r[4], r[7]), dot(c.ax, c.ay, c.az, r[2], r[5], r[8])]
  let t0 = 0 - c.halfSeg
  let t1 = c.halfSeg
  if (Math.abs(cylAlong) > 0.95) {
    // Across the cap: the segment's part inside the rim, as a circle.
    const p = lo[0] * lo[0] + lo[2] * lo[2] - y.r * y.r
    const q = 2 * (lo[0] * la[0] + lo[2] * la[2])
    const s = la[0] * la[0] + la[2] * la[2]
    if (s < 1e-12) {
      if (p > 0) return single(hit)
    } else {
      const disc = q * q - 4 * s * p
      if (disc < 0) return single(hit)
      const root = Math.sqrt(disc)
      t0 = Math.max(t0, (0 - q - root) / (2 * s))
      t1 = Math.min(t1, (0 - q + root) / (2 * s))
    }
  } else if (Math.abs(cylAlong) < 0.05) {
    if (Math.abs(la[1]) < 1e-12) {
      if (Math.abs(lo[1]) > y.halfH) return single(hit)
    } else {
      let ta = (0 - y.halfH - lo[1]) / la[1]
      let tb = (y.halfH - lo[1]) / la[1]
      if (ta > tb) [ta, tb] = [tb, ta]
      t0 = Math.max(t0, ta)
      t1 = Math.min(t1, tb)
    }
  } else {
    return single(hit)
  }
  if (t1 - t0 <= 1e-6 * Math.max(1e-3, c.halfSeg)) return single(hit)
  const points: ContactPoint[] = []
  for (const [id, t] of [t0, t1].entries()) {
    const sx = c.cx + c.ax * t
    const sy = c.cy + c.ay * t
    const sz = c.cz + c.az * t
    const depth = c.r + depthOnOther(y, sx, sy, sz, nx, ny, nz)
    if (depth <= 0) continue
    const gap = c.r - depth
    points.push({ px: sx - nx * (gap + c.r) * 0.5, py: sy - ny * (gap + c.r) * 0.5, pz: sz - nz * (gap + c.r) * 0.5, depth, id: 0x80000 + id })
  }
  if (points.length < 2) return single(hit)
  return finish(hit.nx, hit.ny, hit.nz, points, hit)
}

// The manifold for a pair whose deepest contact is hit, with hit's normal from B to A.
export function manifoldOf(a: WorldShape, b: WorldShape, hit: Hit): Manifold {
  if (a.kind === 'box' && b.kind === 'box') return boxBoxManifold(a, b, hit)
  if (a.kind === 'capsule' && b.kind === 'box') return capsuleBoxManifold(a, b, hit, false)
  if (a.kind === 'box' && b.kind === 'capsule') return capsuleBoxManifold(b, a, hit, true)
  if (a.kind === 'capsule' && b.kind === 'capsule') return capsuleCapsuleManifold(a, b, hit)
  if (a.kind === 'capsule' && b.kind === 'cylinder') return capsuleCylinderManifold(a, b, hit, false)
  if (a.kind === 'cylinder' && b.kind === 'capsule') return capsuleCylinderManifold(b, a, hit, true)
  if (a.kind === 'cylinder' && (b.kind === 'box' || b.kind === 'cylinder')) {
    if (b.kind === 'cylinder' && Math.abs(dot(b.ax, b.ay, b.az, hit.nx, hit.ny, hit.nz)) > 0.95 && Math.abs(dot(a.ax, a.ay, a.az, hit.nx, hit.ny, hit.nz)) <= 0.95) {
      return cylinderManifold(b, a, hit, true)
    }
    return cylinderManifold(a, b, hit, false)
  }
  if (a.kind === 'box' && b.kind === 'cylinder') return cylinderManifold(b, a, hit, true)
  return single(hit)
}
