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
  readonly textures?: readonly { readonly source?: number; readonly sampler?: number }[]
  readonly samplers?: readonly { readonly magFilter?: number; readonly minFilter?: number; readonly wrapS?: number; readonly wrapT?: number }[]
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
  readonly normalized?: boolean
  readonly sparse?: {
    readonly count?: number
    readonly indices?: { readonly bufferView?: number; readonly byteOffset?: number; readonly componentType?: number }
    readonly values?: { readonly bufferView?: number; readonly byteOffset?: number }
  }
}

export type { GlbAccessor }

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

interface GlbMesh {
  readonly primitives?: readonly { readonly attributes?: Readonly<Record<string, number>>; readonly targets?: readonly Readonly<Record<string, number>>[] }[]
  readonly weights?: readonly number[]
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
  readonly samplers?: readonly { readonly input?: number; readonly output?: number; readonly interpolation?: string }[]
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
  validateAccessors(where, doc, bin)
  validateStructure(where, doc, bin)
  const animations = readAnimations(where, doc, bin)
  const bounds = readBounds(where, doc, bin)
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

function int(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

// Rejects accessors whose data would be read outside the GLB's binary, and sparse accessors that don't fit.
function validateAccessors(where: string, doc: GlbDocument, bin: Uint8Array): void {
  const accessors = doc.accessors ?? []
  if (!Array.isArray(accessors)) throw new GameError(`${where} has an invalid accessors list`)
  let zeros = 0
  const views = doc.bufferViews ?? []
  const viewRange = (i: number, what: string, viewIndex: unknown, byteOffset: unknown, stride: number | undefined, count: number, elem: number) => {
    if (!int(viewIndex) || viewIndex >= views.length) throw new GameError(`${where} accessor ${i} has no valid bufferView for ${what}`)
    const bv = views[viewIndex]
    const off = byteOffset ?? 0
    if (!int(off)) throw new GameError(`${where} accessor ${i} has an invalid byteOffset`)
    const step = stride ?? bv.byteStride ?? elem
    if (!int(step) || (count > 1 && step < elem)) throw new GameError(`${where} accessor ${i} has a byteStride shorter than its elements`)
    const need = count === 0 ? off : off + (count - 1) * step + elem
    if (need > (bv.byteLength ?? 0)) throw new GameError(`${where} accessor ${i} reads past its bufferView`)
    if ((bv.byteOffset ?? 0) + need > bin.byteLength) throw new GameError(`${where} accessor ${i} reads past its BIN chunk`)
  }
  for (const [i, raw] of accessors.entries()) {
    if (!isRecord(raw)) throw new GameError(`${where} has an invalid accessor ${i}`)
    const acc: GlbAccessor = raw
    if (acc.componentType === undefined || acc.count === undefined || acc.type === undefined) throw new GameError(`${where} accessor ${i} needs a componentType, a count, and a type`)
    if (typeof acc.componentType !== 'number' || typeof acc.type !== 'string' || !Object.hasOwn(COMPONENT_SIZES, acc.componentType) || !Object.hasOwn(TYPE_COMPONENTS, acc.type)) throw new GameError(`${where} accessor ${i} has an unknown componentType or type`)
    const size = COMPONENT_SIZES[acc.componentType]
    const comps = TYPE_COMPONENTS[acc.type]
    if (!int(acc.count)) throw new GameError(`${where} accessor ${i} has an invalid count`)
    const elem = size * comps
    if (acc.bufferView !== undefined) viewRange(i, 'its values', acc.bufferView, acc.byteOffset, undefined, acc.count, elem)
    else {
      zeros += acc.count * comps
      if (zeros > ZEROS_MOST) throw new GameError(`${where} accessor ${i} has no bufferView and takes the accessors with none past ${ZEROS_MOST} values`)
    }
    const sparse = acc.sparse
    if (sparse !== undefined) {
      if (!isRecord(sparse) || !int(sparse.count) || sparse.count < 1 || sparse.count > acc.count || !isRecord(sparse.indices) || !isRecord(sparse.values)) {
        throw new GameError(`${where} accessor ${i} has an invalid sparse list`)
      }
      const ct = sparse.indices.componentType
      if (ct !== 5121 && ct !== 5123 && ct !== 5125) throw new GameError(`${where} accessor ${i} has sparse indices of an invalid type`)
      viewRange(i, 'its sparse indices', sparse.indices.bufferView, sparse.indices.byteOffset, COMPONENT_SIZES[ct], sparse.count, COMPONENT_SIZES[ct])
      viewRange(i, 'its sparse values', sparse.values.bufferView, sparse.values.byteOffset, elem, sparse.count, elem)
    }
  }
  const animations = doc.animations ?? []
  if (!Array.isArray(animations)) return
  for (const anim of animations) {
    if (!isRecord(anim) || !Array.isArray(anim.samplers)) continue
    for (const channel of Array.isArray(anim.channels) ? anim.channels : []) {
      const sampler = isRecord(channel) && int(channel.sampler) ? anim.samplers[channel.sampler] : undefined
      if (!isRecord(sampler) || sampler.interpolation !== 'CUBICSPLINE') continue
      const input = int(sampler.input) ? accessors[sampler.input] : undefined
      const output = int(sampler.output) ? accessors[sampler.output] : undefined
      if (!isRecord(input) || !isRecord(output)) continue
      let per = 3
      const target = isRecord(channel.target) ? channel.target : undefined
      if (target?.path === 'weights' && int(target.node)) {
        const node = Array.isArray(doc.nodes) ? doc.nodes[target.node] : undefined
        const mesh = isRecord(node) && int(node.mesh) && Array.isArray(doc.meshes) ? doc.meshes[node.mesh] : undefined
        const prim = isRecord(mesh) && Array.isArray(mesh.primitives) ? mesh.primitives[0] : undefined
        const targets = isRecord(prim) && Array.isArray(prim.targets) ? prim.targets.length : 1
        per = 3 * Math.max(1, targets)
      }
      if (output.count !== Number(input.count ?? 0) * per) {
        throw new GameError(`${where} has a CUBICSPLINE sampler whose output count ${String(output.count)} isn't ${per} times its input count ${String(input.count)}`)
      }
    }
  }
}

// Rejects nodes, skins, meshes, and indices that name things the file does not have.
function validateStructure(where: string, doc: GlbDocument, bin: Uint8Array): void {
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  const list = (value: unknown, what: string): readonly unknown[] => {
    if (value === undefined) return []
    if (!Array.isArray(value)) throw new GameError(`${where} has an invalid ${what} list`)
    return value
  }
  const nodes = list(doc.nodes, 'nodes')
  const skins = list(doc.skins, 'skins')
  const meshes = list(doc.meshes, 'meshes')
  const accessors = list(doc.accessors, 'accessors')
  const ref = (value: unknown, count: number) => int(value) && value < count
  for (const [i, node] of nodes.entries()) {
    if (!isRecord(node)) throw new GameError(`${where} has an invalid node ${i}`)
    if (node.children !== undefined) {
      for (const child of list(node.children, `children of node ${i}`)) if (!ref(child, nodes.length)) throw new GameError(`${where} node ${i} has a child that is not a node`)
    }
    if (node.mesh !== undefined && !ref(node.mesh, meshes.length)) throw new GameError(`${where} node ${i} names a mesh it does not have`)
    if (node.skin !== undefined && !ref(node.skin, skins.length)) throw new GameError(`${where} node ${i} names a skin it does not have`)
    if (node.weights !== undefined && !list(node.weights, `weights of node ${i}`).every((w) => typeof w === 'number')) throw new GameError(`${where} node ${i} has invalid weights`)
  }
  for (const [i, skin] of skins.entries()) {
    if (!isRecord(skin) || !Array.isArray(skin.joints) || skin.joints.length === 0) throw new GameError(`${where} skin ${i} needs a list of joints`)
    if (!skin.joints.every((j) => ref(j, nodes.length))) throw new GameError(`${where} skin ${i} has a joint that is not a node`)
    if (skin.skeleton !== undefined && !ref(skin.skeleton, nodes.length)) throw new GameError(`${where} skin ${i} has a skeleton that is not a node`)
    if (skin.inverseBindMatrices !== undefined) {
      const acc = ref(skin.inverseBindMatrices, accessors.length) ? (accessors[skin.inverseBindMatrices as number] as GlbAccessor) : undefined
      if (acc === undefined || acc.type !== 'MAT4' || acc.componentType !== 5126 || (acc.count ?? 0) < skin.joints.length) {
        throw new GameError(`${where} skin ${i} needs inverseBindMatrices that are MAT4 floats, one per joint`)
      }
    }
  }
  for (const [i, mesh] of meshes.entries()) {
    if (!isRecord(mesh) || !Array.isArray(mesh.primitives)) throw new GameError(`${where} mesh ${i} needs a list of primitives`)
    if (mesh.weights !== undefined && !list(mesh.weights, `weights of mesh ${i}`).every((w) => typeof w === 'number')) throw new GameError(`${where} mesh ${i} has invalid weights`)
    for (const [k, prim] of mesh.primitives.entries()) {
      if (!isRecord(prim)) throw new GameError(`${where} mesh ${i} has an invalid primitive ${k}`)
      const attributes = prim.attributes
      if (attributes !== undefined) {
        if (!isRecord(attributes)) throw new GameError(`${where} mesh ${i} has invalid attributes`)
        for (const value of Object.values(attributes)) if (!ref(value, accessors.length)) throw new GameError(`${where} mesh ${i} has an attribute that is not an accessor`)
      }
      if (prim.indices !== undefined) {
        const acc = ref(prim.indices, accessors.length) ? (accessors[prim.indices as number] as GlbAccessor) : undefined
        if (acc === undefined || acc.type !== 'SCALAR' || (acc.componentType !== 5121 && acc.componentType !== 5123 && acc.componentType !== 5125)) {
          throw new GameError(`${where} mesh ${i} has indices that are not unsigned integers`)
        }
        const pos = isRecord(attributes) && ref(attributes.POSITION, accessors.length) ? (accessors[attributes.POSITION as number] as GlbAccessor) : undefined
        const indices = pos === undefined ? undefined : readIndices(doc, view, prim.indices as number)
        if (indices !== undefined && pos !== undefined) {
          for (const index of indices) if (index >= (pos.count ?? 0)) throw new GameError(`${where} mesh ${i} has an index ${index} past its ${pos.count ?? 0} vertices`)
        }
      }
      if (prim.targets !== undefined) {
        for (const target of list(prim.targets, `targets of mesh ${i}`)) {
          if (!isRecord(target)) throw new GameError(`${where} mesh ${i} has an invalid morph target`)
          for (const value of Object.values(target)) if (!ref(value, accessors.length)) throw new GameError(`${where} mesh ${i} has a morph target that is not an accessor`)
        }
      }
    }
  }
  const materials = list(doc.materials, 'materials')
  const textures = list(doc.textures, 'textures')
  const samplers = list(doc.samplers, 'samplers')
  const images = list(doc.images, 'images')
  for (const [i, m] of materials.entries()) {
    if (!isRecord(m)) throw new GameError(`${where} has an invalid material ${i}`)
    if (m.pbrMetallicRoughness !== undefined && !isRecord(m.pbrMetallicRoughness)) throw new GameError(`${where} material ${i} has an invalid pbrMetallicRoughness`)
  }
  for (const [i, t] of textures.entries()) {
    if (!isRecord(t)) throw new GameError(`${where} has an invalid texture ${i}`)
    if (t.source !== undefined && !ref(t.source, images.length)) throw new GameError(`${where} texture ${i} names an image it does not have`)
    if (t.sampler !== undefined && !ref(t.sampler, samplers.length)) throw new GameError(`${where} texture ${i} names a sampler it does not have`)
  }
  for (const [i, s] of samplers.entries()) if (!isRecord(s)) throw new GameError(`${where} has an invalid sampler ${i}`)
  for (const [i, m] of images.entries()) if (!isRecord(m)) throw new GameError(`${where} has an invalid image ${i}`)
  for (const [i, anim] of list(doc.animations, 'animations').entries()) {
    if (!isRecord(anim)) throw new GameError(`${where} has an invalid animation ${i}`)
    const as = list(anim.samplers, `samplers of animation ${i}`)
    for (const [k, s] of as.entries()) if (!isRecord(s)) throw new GameError(`${where} animation ${i} has an invalid sampler ${k}`)
    for (const [k, c] of list(anim.channels, `channels of animation ${i}`).entries()) {
      if (!isRecord(c) || !isRecord(c.target) || !ref(c.sampler, as.length)) throw new GameError(`${where} animation ${i} has an invalid channel ${k}`)
    }
  }
  for (const [i, scene] of list(doc.scenes, 'scenes').entries()) {
    if (!isRecord(scene)) throw new GameError(`${where} has an invalid scene ${i}`)
    for (const node of list(scene.nodes, `nodes of scene ${i}`)) if (!ref(node, nodes.length)) throw new GameError(`${where} scene ${i} names a node it does not have`)
  }
}

function readComponent(view: DataView, type: number, off: number, normalized: boolean): number {
  switch (type) {
    case 5126:
      return view.getFloat32(off, true)
    case 5121: {
      const v = view.getUint8(off)
      return normalized ? v / 255 : v
    }
    case 5120: {
      const v = view.getInt8(off)
      return normalized ? Math.max(-1, v / 127) : v
    }
    case 5123: {
      const v = view.getUint16(off, true)
      return normalized ? v / 65535 : v
    }
    case 5122: {
      const v = view.getInt16(off, true)
      return normalized ? Math.max(-1, v / 32767) : v
    }
    case 5125:
      return view.getUint32(off, true)
    default:
      return 0
  }
}

// The most values a file's accessors with no bufferView may hold together, since nothing in the file bounds them.
const ZEROS_MOST = 1 << 22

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

function readValues(doc: GlbDocument, bin: DataView, index: number, scale: boolean): Float64Array | undefined {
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
function boundValue(acc: GlbAccessor, v: number): number {
  if (acc.normalized !== true) return v
  switch (acc.componentType) {
    case 5121:
      return v / 255
    case 5120:
      return Math.max(-1, v / 127)
    case 5123:
      return v / 65535
    case 5122:
      return Math.max(-1, v / 32767)
    default:
      return v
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

function readBounds(where: string, doc: GlbDocument, bin: Uint8Array): ModelBounds {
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
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)

  const grow = (m: Mat4, acc: GlbAccessor) => {
    const lo = acc.min as number[]
    const hi = acc.max as number[]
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
        if (!acc || !Array.isArray(acc.min) || !Array.isArray(acc.max) || acc.min.length < 3 || acc.max.length < 3) continue
        if (![...acc.min.slice(0, 3), ...acc.max.slice(0, 3)].every((n: unknown) => typeof n === 'number' && Number.isFinite(n))) {
          throw new GameError(`${where} has a mesh whose bounds aren't finite`)
        }
        const skinned = skins !== undefined && prim.attributes?.JOINTS_0 !== undefined && prim.attributes?.WEIGHTS_0 !== undefined
        for (const m of skinned ? skins : [world]) grow(m, acc)
      }
    }
  }
  if (!Number.isFinite(minX)) return EMPTY_BOUNDS
  const min = Object.freeze({ x: minX, y: minY, z: minZ })
  const max = Object.freeze({ x: maxX, y: maxY, z: maxZ })
  const size = Object.freeze({ x: maxX - minX, y: maxY - minY, z: maxZ - minZ })
  return Object.freeze({ min, max, size })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
