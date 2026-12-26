// Computes the bounds of a GLB model, including its initial morph weights.
import { GameError } from './errors.ts'
import { isRecord, readValues, boundValue, readAccessor, type GlbAccessor, type ModelBounds, type GlbDocument, type GlbNode } from './glb-data.ts'

const EMPTY_BOUNDS: ModelBounds = Object.freeze({
  min: Object.freeze({ x: 0, y: 0, z: 0 }),
  max: Object.freeze({ x: 0, y: 0, z: 0 }),
  size: Object.freeze({ x: 0, y: 0, z: 0 }),
})

type Mat4 = readonly number[]
const IDENTITY: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]

function mulMat4(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16)
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3]
    }
  }
  return out
}

function nodeMatrix(node: GlbNode): Mat4 {
  if (Array.isArray(node.matrix) && node.matrix.length === 16 && node.matrix.every((n) => typeof n === 'number' && Number.isFinite(n))) return node.matrix
  const [tx, ty, tz] = Array.isArray(node.translation) && node.translation.length === 3 ? node.translation : [0, 0, 0]
  const [qx, qy, qz, qw] = Array.isArray(node.rotation) && node.rotation.length === 4 ? node.rotation : [0, 0, 0, 1]
  const [sx, sy, sz] = Array.isArray(node.scale) && node.scale.length === 3 ? node.scale : [1, 1, 1]
  const x2 = qx + qx
  const y2 = qy + qy
  const z2 = qz + qz
  const xx = qx * x2
  const xy = qx * y2
  const xz = qx * z2
  const yy = qy * y2
  const yz = qy * z2
  const zz = qz * z2
  const wx = qw * x2
  const wy = qw * y2
  const wz = qw * z2
  return [
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    tx, ty, tz, 1,
  ]
}

function transformPoint(m: Mat4, x: number, y: number, z: number): [number, number, number] {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ]
}

type Bounds = { readonly min: readonly number[]; readonly max: readonly number[] }

type ReadValues = (index: number) => Float64Array | undefined

// The most decoded values bounds keep for reuse; past it, an accessor is decoded again when needed.
const CACHED_VALUES = 1 << 23

const BLOCK_VALUES = 32 * 3

// The least and most of each axis in blocks of vertices, or undefined for an accessor with a value that isn't finite.
const summaries = new WeakMap<Float64Array, Float64Array | null>()

function summaryOf(values: Float64Array): Float64Array | null {
  const known = summaries.get(values)
  if (known !== undefined) return known
  const out = new Float64Array(Math.ceil(values.length / BLOCK_VALUES) * 6)
  for (let start = 0, at = 0; start < values.length; start += BLOCK_VALUES, at += 6) {
    out.fill(Number.POSITIVE_INFINITY, at, at + 3)
    out.fill(Number.NEGATIVE_INFINITY, at + 3, at + 6)
    for (let i = start; i < Math.min(values.length, start + BLOCK_VALUES); i++) {
      const value = values[i]
      if (!Number.isFinite(value)) {
        summaries.set(values, null)
        return null
      }
      const axis = i % 3
      if (value < out[at + axis]) out[at + axis] = value
      if (value > out[at + 3 + axis]) out[at + 3 + axis] = value
    }
  }
  summaries.set(values, out)
  return out
}

interface Delta {
  readonly values: Float64Array
  readonly weight: number
}

function positionBounds(where: string, doc: GlbDocument, read: ReadValues, index: number, targets: readonly Readonly<Record<string, number>>[] = [], weights: readonly number[] = [], prune = false): Bounds | undefined {
  const values = read(index)
  if (values === undefined || values.length === 0) return undefined
  const deltas: Delta[] = []
  for (const [k, target] of targets.entries()) {
    const weight = weights[k]
    if (typeof weight !== 'number' || weight === 0 || target?.POSITION === undefined) continue
    if (doc.accessors?.[target.POSITION]?.type !== 'VEC3') continue
    const delta = read(target.POSITION)
    if (delta !== undefined) deltas.push({ values: delta, weight })
  }
  const min = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY]
  const max = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY]
  const count = deltas.length
  const scan = (start: number, end: number): void => {
    let [minX, minY, minZ] = min
    let [maxX, maxY, maxZ] = max
    for (let i = start; i < end; i += 3) {
      let x = values[i]
      let y = values[i + 1]
      let z = values[i + 2]
      for (let k = 0; k < count; k++) {
        const delta = deltas[k].values
        if (i >= delta.length) continue
        const weight = deltas[k].weight
        x += weight * delta[i]
        y += weight * delta[i + 1]
        z += weight * delta[i + 2]
      }
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) throw new GameError(`${where} has a mesh whose bounds aren't finite`)
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
      if (z < minZ) minZ = z
      if (z > maxZ) maxZ = z
    }
    min[0] = minX
    min[1] = minY
    min[2] = minZ
    max[0] = maxX
    max[1] = maxY
    max[2] = maxZ
  }
  const base = prune && count > 0 && values.length >= BLOCK_VALUES * 4 ? summaryOf(values) : null
  const parts = base === null ? [] : deltas.map((delta) => summaryOf(delta.values))
  if (base === null || parts.some((part) => part === null) || deltas.some((delta) => !Number.isFinite(delta.weight))) {
    scan(0, values.length)
    return { min, max }
  }
  // A block whose outer bounds lie inside the bounds found so far can't change them.
  for (let start = 0, at = 0; start < values.length; start += BLOCK_VALUES, at += 6) {
    const end = Math.min(values.length, start + BLOCK_VALUES)
    let inside = start > 0
    for (let axis = 0; axis < 3 && inside; axis++) {
      let lo = base[at + axis]
      let hi = base[at + 3 + axis]
      for (let k = 0; k < count; k++) {
        const delta = deltas[k]
        if (delta.values.length <= start) continue
        const part = parts[k] as Float64Array
        const partial = delta.values.length < end
        const a = delta.weight * (partial ? Math.min(0, part[at + axis]) : part[at + axis])
        const b = delta.weight * (partial ? Math.max(0, part[at + 3 + axis]) : part[at + 3 + axis])
        lo += Math.min(a, b)
        hi += Math.max(a, b)
      }
      if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo < min[axis] || hi > max[axis]) inside = false
    }
    if (!inside) scan(start, end)
  }
  return { min, max }
}

export function readBounds(where: string, doc: GlbDocument, bin: Uint8Array): ModelBounds {
  const nodes = doc.nodes ?? []
  const meshes = doc.meshes ?? []
  const accessors = doc.accessors ?? []
  const scenes = doc.scenes ?? []
  if (!Array.isArray(nodes) || !Array.isArray(meshes) || !Array.isArray(accessors)) return EMPTY_BOUNDS
  const sceneIndex = typeof doc.scene === 'number' ? doc.scene : 0
  const rootNodes = Array.isArray(scenes) && scenes[sceneIndex]?.nodes ? scenes[sceneIndex].nodes : nodes.map((_, i) => i)
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  const seen = new Set<number>()
  const worlds = new Map<number, Mat4>()
  const derived = new Map<number, { readonly min: readonly number[]; readonly max: readonly number[] } | undefined>()
  const morphed = new Map<object, Map<string, { readonly min: readonly number[]; readonly max: readonly number[] } | undefined>>()
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  const decoded = new Map<number, Float64Array | undefined>()
  let cachedValues = 0
  const read: ReadValues = (index) => {
    if (decoded.has(index)) return decoded.get(index)
    const values = readValues(doc, view, index, true)
    if (cachedValues + (values?.length ?? 0) <= CACHED_VALUES) {
      decoded.set(index, values)
      cachedValues += values?.length ?? 0
    }
    return values
  }

  const grow = (m: Mat4, acc: GlbAccessor & { readonly min: readonly number[]; readonly max: readonly number[] }) => {
    const lo = acc.min
    const hi = acc.max
    const [ax, ay, az] = [boundValue(acc, lo[0]), boundValue(acc, lo[1]), boundValue(acc, lo[2])]
    const [bx, by, bz] = [boundValue(acc, hi[0]), boundValue(acc, hi[1]), boundValue(acc, hi[2])]
    for (const cx of [ax, bx]) {
      for (const cy of [ay, by]) {
        for (const cz of [az, bz]) {
          const [wx, wy, wz] = transformPoint(m, cx, cy, cz)
          if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz)) throw new GameError(`${where} has a mesh whose bounds aren't finite`)
          if (wx < minX) minX = wx
          if (wy < minY) minY = wy
          if (wz < minZ) minZ = wz
          if (wx > maxX) maxX = wx
          if (wy > maxY) maxY = wy
          if (wz > maxZ) maxZ = wz
        }
      }
    }
  }

  const place = (index: number, parent: Mat4): void => {
    if (seen.has(index)) return
    const node = nodes[index]
    if (!isRecord(node)) return
    seen.add(index)
    const world = mulMat4(parent, nodeMatrix(node))
    worlds.set(index, world)
    if (Array.isArray(node.children)) {
      for (const child of node.children) if (typeof child === 'number') place(child, world)
    }
  }
  for (const root of rootNodes ?? []) if (typeof root === 'number') place(root, IDENTITY)

  // A skinned mesh ignores its node's transform; its joints place it.
  const skinMatrices = (skinIndex: number): Mat4[] => {
    const skin = Array.isArray(doc.skins) ? doc.skins[skinIndex] : undefined
    if (!isRecord(skin) || !Array.isArray(skin.joints) || skin.joints.length === 0) return [IDENTITY]
    const ibm = typeof skin.inverseBindMatrices === 'number' ? readAccessor(doc, view, skin.inverseBindMatrices) : undefined
    return skin.joints.flatMap((j: unknown, k: number) => {
      const joint = typeof j === 'number' ? worlds.get(j) : undefined
      if (joint === undefined) return []
      return [ibm === undefined ? joint : mulMat4(joint, Array.from(ibm.subarray(k * 16, k * 16 + 16)))]
    })
  }

  for (const [index, world] of worlds) {
    const node = nodes[index]
    if (typeof node.mesh === 'number' && meshes[node.mesh] && Array.isArray(meshes[node.mesh].primitives)) {
      const skins = typeof node.skin === 'number' ? skinMatrices(node.skin) : undefined
      for (const prim of meshes[node.mesh].primitives!) {
        const posIdx = prim?.attributes?.POSITION
        if (typeof posIdx !== 'number') continue
        const acc = accessors[posIdx]
        if (!acc) continue
        let bounded: GlbAccessor & { readonly min: readonly number[]; readonly max: readonly number[] }
        if (Array.isArray(acc.min) && Array.isArray(acc.max) && acc.min.length >= 3 && acc.max.length >= 3) {
          if (![...acc.min.slice(0, 3), ...acc.max.slice(0, 3)].every((n: unknown) => typeof n === 'number' && Number.isFinite(n))) {
            throw new GameError(`${where} has a mesh whose bounds aren't finite`)
          }
          bounded = { ...acc, min: acc.min, max: acc.max }
        } else {
          // Without declared bounds, the positions themselves give them, so physics surrounds what the page draws.
          if (acc.type !== 'VEC3') continue
          if (!derived.has(posIdx)) derived.set(posIdx, positionBounds(where, doc, read, posIdx))
          const bounds = derived.get(posIdx)
          if (bounds === undefined) continue
          bounded = { ...acc, min: bounds.min, max: bounds.max, normalized: false }
        }
        const weights = node.weights ?? meshes[node.mesh].weights
        if (acc.type === 'VEC3' && Array.isArray(weights) && Array.isArray(prim.targets) && prim.targets.some((target: Readonly<Record<string, number>>, k: number) => target?.POSITION !== undefined && typeof weights[k] === 'number' && weights[k] !== 0)) {
          const key = JSON.stringify(weights)
          let byWeights = morphed.get(prim)
          if (byWeights === undefined) morphed.set(prim, (byWeights = new Map()))
          if (!byWeights.has(key)) byWeights.set(key, positionBounds(where, doc, read, posIdx, prim.targets, weights, byWeights.size > 0))
          const bounds = byWeights.get(key)
          if (bounds !== undefined) bounded = { ...acc, min: bounds.min, max: bounds.max, normalized: false }
        }
        const skinned = skins !== undefined && prim.attributes?.JOINTS_0 !== undefined && prim.attributes?.WEIGHTS_0 !== undefined
        for (const m of skinned ? skins : [world]) grow(m, bounded)
      }
    }
  }
  if (!Number.isFinite(minX)) return EMPTY_BOUNDS
  const min = Object.freeze({ x: minX, y: minY, z: minZ })
  const max = Object.freeze({ x: maxX, y: maxY, z: maxZ })
  const size = Object.freeze({ x: maxX - minX, y: maxY - minY, z: maxZ - minZ })
  return Object.freeze({ min, max, size })
}
