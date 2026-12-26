// The structure of a GLB document and the reading of its accessors.
import type { Point3 } from './types.ts'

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
  readonly materials?: readonly GlbMaterial[]
  readonly textures?: readonly { readonly source?: number; readonly sampler?: number }[]
  readonly samplers?: readonly { readonly magFilter?: number; readonly minFilter?: number; readonly wrapS?: number; readonly wrapT?: number }[]
}

interface GlbBuffer {
  readonly byteLength?: number
  readonly uri?: string
}

export interface GlbBufferView {
  readonly buffer?: number
  readonly byteOffset?: number
  readonly byteLength?: number
  readonly byteStride?: number
}

export interface GlbAccessor {
  readonly bufferView?: number
  readonly byteOffset?: number
  readonly componentType?: number
  readonly count?: number
  readonly type?: string
  readonly min?: readonly number[]
  readonly max?: readonly number[]
  readonly normalized?: boolean
  readonly sparse?: {
    readonly count?: number
    readonly indices?: { readonly bufferView?: number; readonly byteOffset?: number; readonly componentType?: number }
    readonly values?: { readonly bufferView?: number; readonly byteOffset?: number }
  }
}

export const COMPONENT_SIZES: Readonly<Record<number, number>> = {
  5120: 1, // BYTE
  5121: 1, // UNSIGNED_BYTE
  5122: 2, // SHORT
  5123: 2, // UNSIGNED_SHORT
  5125: 4, // UNSIGNED_INT
  5126: 4, // FLOAT
}

export const TYPE_COMPONENTS: Readonly<Record<string, number>> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
}

interface GlbImage {
  readonly bufferView?: number
  readonly mimeType?: string
  readonly uri?: string
}

export interface GlbTextureRef {
  readonly index?: number
  readonly texCoord?: number
}

interface GlbMaterial {
  readonly name?: string
  readonly pbrMetallicRoughness?: {
    readonly baseColorFactor?: readonly number[]
    readonly baseColorTexture?: GlbTextureRef
    readonly metallicFactor?: number
    readonly roughnessFactor?: number
    readonly metallicRoughnessTexture?: GlbTextureRef
  }
  readonly normalTexture?: GlbTextureRef & { readonly scale?: number }
  readonly occlusionTexture?: GlbTextureRef & { readonly strength?: number }
  readonly emissiveFactor?: readonly number[]
  readonly emissiveTexture?: GlbTextureRef
  readonly alphaMode?: string
  readonly alphaCutoff?: number
  readonly doubleSided?: boolean
  readonly extensions?: { readonly KHR_materials_unlit?: unknown }
}

export interface GlbPrimitive {
  readonly attributes?: Readonly<Record<string, number>>
  readonly indices?: number
  readonly material?: number
  readonly mode?: number
  readonly targets?: readonly Readonly<Record<string, number>>[]
}

interface GlbMesh {
  readonly name?: string
  readonly primitives?: readonly GlbPrimitive[]
  readonly weights?: readonly number[]
}

export interface GlbNode {
  readonly name?: string
  readonly weights?: readonly number[]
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
  readonly samplers?: readonly { readonly input?: number; readonly output?: number; readonly interpolation?: string }[]
  readonly channels?: readonly { readonly sampler?: number; readonly target?: { readonly node?: number; readonly path?: string } }[]
}

function readComponent(view: DataView, type: number, off: number, normalized: boolean): number {
  let value: number
  switch (type) {
    case 5126:
      return view.getFloat32(off, true)
    case 5121:
      value = view.getUint8(off)
      break
    case 5120:
      value = view.getInt8(off)
      break
    case 5123:
      value = view.getUint16(off, true)
      break
    case 5122:
      value = view.getInt16(off, true)
      break
    case 5125:
      return view.getUint32(off, true)
    default:
      return 0
  }
  return normalized ? normalizeComponent(type, value) : value
}

function normalizeComponent(type: number | undefined, value: number): number {
  switch (type) {
    case 5121:
      return value / 255
    case 5120:
      return Math.max(-1, value / 127)
    case 5123:
      return value / 65535
    case 5122:
      return Math.max(-1, value / 32767)
    default:
      return value
  }
}

// The most values a file's accessors with no bufferView may hold together, since nothing in the file bounds them.
export const ZEROS_MOST = 1 << 22

// An accessor's values as floats, its sparse values laid over the rest, and normalized integers scaled to their range.
export function readAccessor(doc: GlbDocument, bin: DataView, index: number): Float32Array | undefined {
  const out = readValues(doc, bin, index, true)
  return out === undefined ? undefined : Float32Array.from(out)
}

// An unsigned integer accessor's values, as they are stored.
export function readIndices(doc: GlbDocument, bin: DataView, index: number): Uint32Array | undefined {
  const out = readValues(doc, bin, index, false)
  return out === undefined ? undefined : Uint32Array.from(out)
}

export function readValues(doc: GlbDocument, bin: DataView, index: number, scale: boolean): Float64Array | undefined {
  const raw = doc.accessors?.[index]
  if (!isRecord(raw)) return undefined
  const acc: GlbAccessor = raw
  if (acc.count === undefined || acc.componentType === undefined || acc.type === undefined) return undefined
  const comps = TYPE_COMPONENTS[acc.type] ?? 1
  const size = COMPONENT_SIZES[acc.componentType] ?? 4
  const views = doc.bufferViews ?? []
  const out = new Float64Array(acc.count * comps)
  const normalized = scale && acc.normalized === true
  if (acc.bufferView !== undefined) {
    const bv = views[acc.bufferView]
    if (bv === undefined) return undefined
    const stride = bv.byteStride ?? comps * size
    const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0)
    for (let i = 0; i < acc.count; i++) {
      for (let c = 0; c < comps; c++) out[i * comps + c] = readComponent(bin, acc.componentType, base + i * stride + c * size, normalized)
    }
  }
  const sparse = acc.sparse
  if (sparse !== undefined && sparse.indices !== undefined && sparse.values !== undefined && sparse.count !== undefined) {
    const iv = views[sparse.indices.bufferView ?? -1]
    const vv = views[sparse.values.bufferView ?? -1]
    if (iv !== undefined && vv !== undefined) {
      const it = sparse.indices.componentType ?? 5125
      const is = COMPONENT_SIZES[it] ?? 4
      const ibase = (iv.byteOffset ?? 0) + (sparse.indices.byteOffset ?? 0)
      const vbase = (vv.byteOffset ?? 0) + (sparse.values.byteOffset ?? 0)
      for (let k = 0; k < sparse.count; k++) {
        const at = readComponent(bin, it, ibase + k * is, false)
        if (at >= acc.count) continue
        for (let c = 0; c < comps; c++) out[at * comps + c] = readComponent(bin, acc.componentType, vbase + (k * comps + c) * size, normalized)
      }
    }
  }
  return out
}

// A min or max value of an accessor, scaled when the accessor is normalized.
export function boundValue(acc: GlbAccessor, v: number): number {
  return acc.normalized !== true ? v : normalizeComponent(acc.componentType, v)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
