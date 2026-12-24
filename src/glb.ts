// Self-contained GLB (glTF 2.0 binary) validator and metadata parser, shared by sim and the browser page.
import { GameError, show } from './errors.ts'
import type { Point3 } from './types.ts'

const GLB_MAGIC = 0x46546c67
const GLB_VERSION = 2
const CHUNK_JSON = 0x4e4f534a
const CHUNK_BIN = 0x004e4942
export const MAX_GLB_BYTES = 64 * 1024 * 1024
const EMBEDDED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])

export interface ModelAnimation {
  readonly name: string
  readonly duration: number
}

export interface ModelBounds {
  readonly min: Point3
  readonly max: Point3
  readonly size: Point3
}

export interface ModelInfo {
  readonly animations: readonly ModelAnimation[]
  readonly bounds: ModelBounds
}

export type Models = Readonly<Record<string, ModelInfo>>

export interface ParsedGlb {
  readonly json: GlbDocument
  readonly bin: Uint8Array
  readonly info: ModelInfo
}

export interface GlbDocument {
  readonly buffers?: readonly GlbBuffer[]
  readonly bufferViews?: readonly GlbBufferView[]
  readonly accessors?: readonly GlbAccessor[]
  readonly images?: readonly GlbImage[]
  readonly meshes?: readonly GlbMesh[]
  readonly nodes?: readonly GlbNode[]
  readonly scenes?: readonly GlbScene[]
  readonly scene?: number
  readonly skins?: readonly GlbSkin[]
  readonly animations?: readonly GlbAnimation[]
  readonly materials?: readonly Record<string, unknown>[]
}

interface GlbBuffer {
  readonly byteLength?: number
  readonly uri?: string
}

interface GlbBufferView {
  readonly buffer?: number
  readonly byteOffset?: number
  readonly byteLength?: number
  readonly byteStride?: number
}

interface GlbAccessor {
  readonly bufferView?: number
  readonly byteOffset?: number
  readonly componentType?: number
  readonly count?: number
  readonly type?: string
  readonly min?: readonly number[]
  readonly max?: readonly number[]
}

interface GlbImage {
  readonly bufferView?: number
  readonly mimeType?: string
  readonly uri?: string
}

interface GlbMesh {
  readonly primitives?: readonly { readonly attributes?: Readonly<Record<string, number>> }[]
}

interface GlbNode {
  readonly mesh?: number
  readonly skin?: number
  readonly children?: readonly number[]
  readonly matrix?: readonly number[]
  readonly translation?: readonly number[]
  readonly rotation?: readonly number[]
  readonly scale?: readonly number[]
}

interface GlbScene {
  readonly nodes?: readonly number[]
}

interface GlbSkin {
  readonly joints?: readonly number[]
  readonly inverseBindMatrices?: number
}

interface GlbAnimation {
  readonly name?: string
  readonly samplers?: readonly { readonly input?: number; readonly output?: number }[]
  readonly channels?: readonly { readonly sampler?: number; readonly target?: { readonly node?: number; readonly path?: string } }[]
}

const EMPTY_BOUNDS: ModelBounds = Object.freeze({
  min: Object.freeze({ x: 0, y: 0, z: 0 }),
  max: Object.freeze({ x: 0, y: 0, z: 0 }),
  size: Object.freeze({ x: 0, y: 0, z: 0 }),
})

// Checks a GLB binary, validates that it is completely self-contained, and extracts animation metadata and local bounds.
export function parseGlb(name: string, bytes: Uint8Array): ParsedGlb {
  const where = `model ${show(name)} in the game's folder`
  if (bytes.byteLength === 0) throw new GameError(`${where} is empty, so the page can't draw it`)
  if (bytes.byteLength < 12) throw new GameError(`${where} doesn't start like a GLB (glTF 2.0 binary) file`)
  if (bytes.byteLength > MAX_GLB_BYTES) throw new GameError(`${where} is larger than ${MAX_GLB_BYTES / 1024 / 1024} MB`)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const magic = view.getUint32(0, true)
  const version = view.getUint32(4, true)
  const totalLength = view.getUint32(8, true)
  if (magic !== GLB_MAGIC) throw new GameError(`${where} doesn't start like a GLB (glTF 2.0 binary) file`)
  if (version !== GLB_VERSION) throw new GameError(`${where} uses GLB version ${version}; only GLB version 2 is supported`)
  if (totalLength !== bytes.byteLength) throw new GameError(`${where} is truncated or malformed (header length ${totalLength}, file size ${bytes.byteLength})`)

  let offset = 12
  let jsonBytes: Uint8Array | undefined
  let binBytes: Uint8Array | undefined
  let chunkIndex = 0
  while (offset < totalLength) {
    if (offset + 8 > totalLength) throw new GameError(`${where} has a truncated chunk header`)
    const chunkLength = view.getUint32(offset, true)
    const chunkType = view.getUint32(offset + 4, true)
    offset += 8
    if (offset + chunkLength > totalLength) throw new GameError(`${where} has a truncated chunk`)
    const slice = bytes.subarray(offset, offset + chunkLength)
    offset += chunkLength
    if (chunkIndex === 0) {
      if (chunkType !== CHUNK_JSON) throw new GameError(`${where} must start with a JSON chunk`)
      jsonBytes = slice
    } else if (chunkType === CHUNK_BIN) {
      if (binBytes !== undefined) throw new GameError(`${where} has more than one BIN chunk`)
      binBytes = slice
    }
    chunkIndex += 1
  }
  if (jsonBytes === undefined) throw new GameError(`${where} has no JSON chunk`)

  let parsed: unknown
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(jsonBytes)
    parsed = JSON.parse(text)
  } catch {
    throw new GameError(`${where} has invalid glTF JSON`)
  }
  if (!isRecord(parsed)) throw new GameError(`${where} glTF JSON must be an object`)
  const asset = parsed.asset
  if (!isRecord(asset) || typeof asset.version !== 'string' || !asset.version.startsWith('2.')) {
    throw new GameError(`${where} must declare glTF asset version 2.x`)
  }
  const doc = parsed as GlbDocument
  validateSelfContained(where, doc, binBytes)
  const bin = binBytes ?? new Uint8Array(0)
  const animations = readAnimations(where, doc, bin)
  const bounds = readBounds(doc)
  return { json: doc, bin, info: Object.freeze({ animations: Object.freeze(animations), bounds }) }
}

// Summary check used by checkAssets; returns the problem message or undefined when valid.
export function glbProblem(name: string, bytes: Uint8Array): string | undefined {
  try {
    parseGlb(name, bytes)
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

export function modelInfoOf(name: string, bytes: Uint8Array): ModelInfo {
  return parseGlb(name, bytes).info
}

export function findAnimation(info: ModelInfo, target: string | number): ModelAnimation | undefined {
  if (typeof target === 'number') return Number.isInteger(target) ? info.animations[target] : undefined
  const byName = info.animations.find((anim) => anim.name === target)
  if (byName !== undefined) return byName
  if (/^(?:0|[1-9]\d*)$/.test(target)) return info.animations[Number(target)]
  return undefined
}

function validateSelfContained(where: string, doc: GlbDocument, bin: Uint8Array | undefined): void {
  const buffers = doc.buffers ?? []
  if (!Array.isArray(buffers)) throw new GameError(`${where} has an invalid buffers list`)
  if (buffers.length > 1) throw new GameError(`${where} references external buffers; GLB models must be self-contained`)
  if (buffers.length === 1) {
    const buffer = buffers[0]
    if (!isRecord(buffer)) throw new GameError(`${where} has an invalid buffer entry`)
    if (buffer.uri !== undefined) throw new GameError(`${where} references an external buffer URI; GLB models must be self-contained`)
    if (typeof buffer.byteLength !== 'number' || !Number.isInteger(buffer.byteLength) || buffer.byteLength < 0) {
      throw new GameError(`${where} has an invalid buffer length`)
    }
    const binLen = bin?.byteLength ?? 0
    if (buffer.byteLength > binLen) throw new GameError(`${where} buffer length ${buffer.byteLength} exceeds its BIN chunk (${binLen})`)
  }
  const views = doc.bufferViews ?? []
  if (!Array.isArray(views)) throw new GameError(`${where} has an invalid bufferViews list`)
  for (const [i, bv] of views.entries()) {
    if (!isRecord(bv)) throw new GameError(`${where} has an invalid bufferView ${i}`)
    if (bv.buffer !== 0) throw new GameError(`${where} bufferView ${i} references buffer ${String(bv.buffer)}, which is not in the GLB`)
    const off = bv.byteOffset ?? 0
    const len = bv.byteLength
    if (typeof off !== 'number' || !Number.isInteger(off) || off < 0 || typeof len !== 'number' || !Number.isInteger(len) || len < 0) {
      throw new GameError(`${where} has an invalid byte range on bufferView ${i}`)
    }
    if (off + len > (bin?.byteLength ?? 0)) throw new GameError(`${where} bufferView ${i} exceeds its BIN chunk`)
  }
  const images = doc.images ?? []
  if (!Array.isArray(images)) throw new GameError(`${where} has an invalid images list`)
  for (const [i, image] of images.entries()) {
    if (!isRecord(image)) throw new GameError(`${where} has an invalid image ${i}`)
    if (image.uri !== undefined) throw new GameError(`${where} references an external image URI; embed textures inside the GLB`)
    if (typeof image.bufferView !== 'number' || !Number.isInteger(image.bufferView) || image.bufferView < 0 || image.bufferView >= views.length) {
      throw new GameError(`${where} image ${i} has no valid embedded bufferView`)
    }
    if (typeof image.mimeType !== 'string' || !EMBEDDED_IMAGE_TYPES.has(image.mimeType)) {
      throw new GameError(`${where} image ${i} has unsupported mimeType ${show(image.mimeType)}; use image/png, image/jpeg, or image/webp`)
    }
  }
  const required = (doc as Record<string, unknown>).extensionsRequired
  if (Array.isArray(required) && required.length > 0) {
    const unsupported = required.filter((ext) => typeof ext === 'string' && ext !== 'KHR_materials_unlit' && ext !== 'KHR_mesh_quantization')
    if (unsupported.length > 0) throw new GameError(`${where} requires unsupported glTF extensions: ${unsupported.join(', ')}`)
  }
}

function readAnimations(where: string, doc: GlbDocument, bin: Uint8Array): ModelAnimation[] {
  const animations = doc.animations ?? []
  if (!Array.isArray(animations)) throw new GameError(`${where} has an invalid animations list`)
  const accessors = doc.accessors ?? []
  const views = doc.bufferViews ?? []
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  const out: ModelAnimation[] = []
  for (const [i, anim] of animations.entries()) {
    if (!isRecord(anim)) throw new GameError(`${where} has an invalid animation ${i}`)
    const name = typeof anim.name === 'string' && anim.name.length > 0 ? anim.name : String(i)
    let duration = 0
    const samplers = anim.samplers ?? []
    if (!Array.isArray(samplers)) throw new GameError(`${where} animation ${show(name)} has invalid samplers`)
    for (const sampler of samplers) {
      if (!isRecord(sampler) || typeof sampler.input !== 'number') continue
      const accessor = accessors[sampler.input]
      if (!isRecord(accessor)) throw new GameError(`${where} animation ${show(name)} references invalid input accessor ${sampler.input}`)
      const maxTime = accessorMaxTime(accessor, views, view)
      if (maxTime > duration) duration = maxTime
    }
    out.push(Object.freeze({ name, duration }))
  }
  return out
}

function accessorMaxTime(accessor: GlbAccessor, views: readonly GlbBufferView[], bin: DataView): number {
  if (Array.isArray(accessor.max) && typeof accessor.max[0] === 'number' && Number.isFinite(accessor.max[0])) return accessor.max[0]
  if (accessor.componentType !== 5126 || typeof accessor.bufferView !== 'number' || typeof accessor.count !== 'number' || accessor.count <= 0) return 0
  const bv = views[accessor.bufferView]
  if (!bv) return 0
  const base = (bv.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
  const stride = bv.byteStride ?? 4
  let max = 0
  for (let k = 0; k < accessor.count; k++) {
    const at = base + k * stride
    if (at + 4 > bin.byteLength) break
    const t = bin.getFloat32(at, true)
    if (Number.isFinite(t) && t > max) max = t
  }
  return max
}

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

function readBounds(doc: GlbDocument): ModelBounds {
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

  const visit = (index: number, parent: Mat4): void => {
    if (seen.has(index)) return
    const node = nodes[index]
    if (!isRecord(node)) return
    seen.add(index)
    const world = mulMat4(parent, nodeMatrix(node))
    if (typeof node.mesh === 'number' && meshes[node.mesh] && Array.isArray(meshes[node.mesh].primitives)) {
      for (const prim of meshes[node.mesh].primitives!) {
        const posIdx = prim?.attributes?.POSITION
        if (typeof posIdx !== 'number') continue
        const acc = accessors[posIdx]
        if (!acc || !Array.isArray(acc.min) || !Array.isArray(acc.max) || acc.min.length < 3 || acc.max.length < 3) continue
        const [ax, ay, az] = acc.min
        const [bx, by, bz] = acc.max
        for (const cx of [ax, bx]) {
          for (const cy of [ay, by]) {
            for (const cz of [az, bz]) {
              const [wx, wy, wz] = transformPoint(world, cx, cy, cz)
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
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) if (typeof child === 'number') visit(child, world)
    }
    seen.delete(index)
  }

  for (const root of rootNodes ?? []) if (typeof root === 'number') visit(root, IDENTITY)
  if (!Number.isFinite(minX)) return EMPTY_BOUNDS
  const min = Object.freeze({ x: minX, y: minY, z: minZ })
  const max = Object.freeze({ x: maxX, y: maxY, z: maxZ })
  const size = Object.freeze({ x: maxX - minX, y: maxY - minY, z: maxZ - minZ })
  return Object.freeze({ min, max, size })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
