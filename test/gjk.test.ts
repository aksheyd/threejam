import assert from 'node:assert/strict'
import { test } from 'node:test'
import { convexHit, type BoxShape, type CapsuleShape, type CylinderShape, type WorldShape } from '../src/gjk.ts'
import { manifoldOf } from '../src/manifold.ts'
import { matrixOf, type Mat3 } from '../src/space.ts'

type Vec = [number, number, number]

const EMPTY = { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 }

function rng(seed: number) {
  let s = seed
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 4294967296
  }
}

function turn(r: () => number): Mat3 {
  return matrixOf({ yaw: r() * 6.28, pitch: r() * 3 - 1.5, angle: r() * 6.28 })
}

function box(c: Vec, h: Vec, rot: Mat3): BoxShape {
  return { kind: 'box', cx: c[0], cy: c[1], cz: c[2], hx: h[0], hy: h[1], hz: h[2], rot, aabb: EMPTY }
}

function capsule(c: Vec, r: number, halfSeg: number, rot: Mat3): CapsuleShape {
  return { kind: 'capsule', cx: c[0], cy: c[1], cz: c[2], r, halfSeg, ax: rot[1], ay: rot[4], az: rot[7], aabb: EMPTY }
}

function cylinder(c: Vec, r: number, halfH: number, rot: Mat3): CylinderShape {
  return { kind: 'cylinder', cx: c[0], cy: c[1], cz: c[2], r, halfH, ax: rot[1], ay: rot[4], az: rot[7], rot, aabb: EMPTY }
}

// The shape's extent along a direction, from its exact support.
function extent(s: WorldShape, d: Vec): number {
  const local = (m: Mat3): Vec => [m[0] * d[0] + m[3] * d[1] + m[6] * d[2], m[1] * d[0] + m[4] * d[1] + m[7] * d[2], m[2] * d[0] + m[5] * d[1] + m[8] * d[2]]
  const c = s.cx * d[0] + s.cy * d[1] + s.cz * d[2]
  switch (s.kind) {
    case 'box': {
      const l = local(s.rot)
      return c + Math.abs(l[0]) * s.hx + Math.abs(l[1]) * s.hy + Math.abs(l[2]) * s.hz
    }
    case 'sphere':
      return c + s.r
    case 'capsule':
      return c + Math.abs(s.ax * d[0] + s.ay * d[1] + s.az * d[2]) * s.halfSeg + s.r
    case 'cylinder': {
      const l = local(s.rot)
      return c + Math.abs(l[1]) * s.halfH + s.r * Math.sqrt(l[0] * l[0] + l[2] * l[2])
    }
  }
}

// The penetration of B into A along n, where n points from B to A.
const along = (a: WorldShape, b: WorldShape, n: Vec) => extent(b, n) + extent(a, [0 - n[0], 0 - n[1], 0 - n[2]])

// A sampled minimum translation: directions on a sphere, then a shrinking search around the best.
function bruteDepth(a: WorldShape, b: WorldShape): number {
  let best: Vec = [1, 0, 0]
  let depth = Number.POSITIVE_INFINITY
  const tryDir = (x: number, y: number, z: number) => {
    const len = Math.sqrt(x * x + y * y + z * z)
    if (len === 0) return
    const n: Vec = [x / len, y / len, z / len]
    const d = along(a, b, n)
    if (d < depth) {
      depth = d
      best = n
    }
  }
  const N = 400
  for (let i = 0; i < N; i++) {
    const z = 1 - (2 * (i + 0.5)) / N
    const r = Math.sqrt(1 - z * z)
    const t = i * 2.399963229728653
    tryDir(r * Math.cos(t), r * Math.sin(t), z)
  }
  let step = 0.1
  for (let round = 0; round < 40; round++) {
    const c = best
    for (const [x, y, z] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) tryDir(c[0] + x * step, c[1] + y * step, c[2] + z * step)
    step *= 0.75
  }
  return depth
}

function shapes(r: () => number, kind: 'box' | 'capsule' | 'cylinder', c: Vec): WorldShape {
  const size = () => 0.2 + r() * 0.6
  if (kind === 'box') return box(c, [size(), size(), size()], turn(r))
  if (kind === 'capsule') return capsule(c, 0.15 + r() * 0.3, r() * 0.5, turn(r))
  return cylinder(c, 0.15 + r() * 0.4, 0.1 + r() * 0.5, turn(r))
}

for (const [ka, kb] of [
  ['box', 'cylinder'],
  ['capsule', 'cylinder'],
  ['cylinder', 'cylinder'],
  ['capsule', 'box'],
] as const) {
  test(`GJK/EPA overlap and depth for ${ka}-${kb} agree with a sampled brute-force reference`, () => {
    const r = rng(ka.length * 13 + kb.length * 29)
    for (let i = 0; i < 500; i++) {
      const a = shapes(r, ka, [0, 0, 0])
      const b = shapes(r, kb, [r() * 2 - 1, r() * 2 - 1, r() * 2 - 1])
      const ref = bruteDepth(a, b)
      const hit = convexHit(a, b)
      if (ref > 2e-3) {
        assert.ok(hit !== null, `${ka}-${kb} ${i}: missed an overlap of ${ref}`)
        // The sampled reference can only overstate the depth, so GJK/EPA may find less.
        assert.ok(hit.depth <= ref + 1e-4, `${ka}-${kb} ${i}: depth ${hit.depth} over ${ref}`)
        assert.ok(Math.abs(along(a, b, [hit.nx, hit.ny, hit.nz]) - hit.depth) < 1e-6, `${ka}-${kb} ${i}: depth does not match its normal`)
      } else if (ref < -2e-3) {
        assert.equal(hit, null, `${ka}-${kb} ${i}: reported a separation of ${ref}`)
      }
    }
  })
}

test('GJK/EPA tells rotated edges 1e-4 apart from 1e-4 overlapping', () => {
  const I = matrixOf({ yaw: 0, pitch: 0, angle: 0 })
  const tilt = matrixOf({ yaw: 0.3, pitch: 0.4, angle: 0.5 })
  const c = cylinder([0, 0, 0], 0.5, 0.5, I)
  const b = box([1.2, 0.1, 0.05], [0.3, 0.3, 0.3], tilt)
  // Slide the box toward the cylinder along x until the brute-force depth is gap past zero.
  const place = <S extends WorldShape>(s: S, gap: number): S => {
    let lo = -1
    let hi = 1
    for (let k = 0; k < 60; k++) {
      const mid = (lo + hi) / 2
      const moved = { ...s, cx: s.cx + mid }
      if (bruteDepth(moved, c) > gap) lo = mid
      else hi = mid
    }
    return { ...s, cx: s.cx + (lo + hi) / 2 }
  }
  for (const gap of [-1e-4, 1e-4]) {
    const hit = convexHit(place(b, gap), c)
    if (gap < 0) assert.equal(hit, null)
    else assert.ok(hit !== null && Math.abs(hit.depth - 1e-4) < 5e-5, `depth ${hit?.depth}`)
  }
  const k = capsule([1.2, 0.05, 0.1], 0.2, 0.4, tilt)
  for (const gap of [-1e-4, 1e-4]) {
    const hit = convexHit(place(k, gap), c)
    if (gap < 0) assert.equal(hit, null)
    else assert.ok(hit !== null && Math.abs(hit.depth - 1e-4) < 5e-5, `depth ${hit?.depth}`)
  }
})

test('every point of a box or cylinder manifold has its own id', () => {
  const r = rng(17)
  let multi = 0
  for (let i = 0; i < 600; i++) {
    const a = box([0, 0, 0], [0.4 + r() * 0.5, 0.4 + r() * 0.5, 0.4 + r() * 0.5], turn(r))
    const at: Vec = [(r() - 0.5) * 1.2, (r() - 0.5) * 1.2, (r() - 0.5) * 1.2]
    const b = i % 3 === 0 ? box(at, [0.3 + r() * 0.5, 0.3 + r() * 0.5, 0.3 + r() * 0.5], turn(r)) : cylinder(at, 0.3 + r() * 0.4, 0.3 + r() * 0.4, turn(r))
    const c = i % 3 === 2 ? cylinder([0, 0, 0], 0.5, 0.4, turn(r)) : a
    const hit = convexHit(c, b)
    if (hit === null) continue
    const m = manifoldOf(c, b, hit)
    const ids = m.points.map((p) => p.id)
    assert.equal(new Set(ids).size, ids.length, `ids ${ids.join(', ')}`)
    if (ids.length > 1) multi++
  }
  assert.ok(multi > 100, `${multi} manifolds with several points`)
})
