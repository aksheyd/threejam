import * as THREE from 'three'
import { isModelFile } from '../assets.ts'
import { parseGlb, type ModelInfo, type ParsedGlb } from '../glb.ts'
import type { Assets } from './assets.ts'

export interface LoadedModel {
  readonly scene: THREE.Group
  readonly animations: readonly THREE.AnimationClip[]
  readonly info: ModelInfo
}

type GlbDoc = Omit<ParsedGlb['json'], 'materials' | 'meshes' | 'nodes' | 'skins' | 'animations'> & {
  readonly textures?: readonly { readonly source?: number; readonly sampler?: number }[]
  readonly samplers?: readonly { readonly magFilter?: number; readonly minFilter?: number; readonly wrapS?: number; readonly wrapT?: number }[]
  readonly materials?: readonly GlbMaterial[]
  readonly meshes?: readonly { readonly name?: string; readonly primitives?: readonly GlbPrimitive[] }[]
  readonly nodes?: readonly {
    readonly name?: string
    readonly mesh?: number
    readonly skin?: number
    readonly children?: readonly number[]
    readonly matrix?: readonly number[]
    readonly translation?: readonly number[]
    readonly rotation?: readonly number[]
    readonly scale?: readonly number[]
  }[]
  readonly skins?: readonly { readonly joints?: readonly number[]; readonly inverseBindMatrices?: number; readonly skeleton?: number }[]
  readonly animations?: readonly {
    readonly name?: string
    readonly samplers?: readonly { readonly input?: number; readonly output?: number; readonly interpolation?: string }[]
    readonly channels?: readonly { readonly sampler?: number; readonly target?: { readonly node?: number; readonly path?: string } }[]
  }[]
}

interface GlbMaterial {
  readonly name?: string
  readonly pbrMetallicRoughness?: {
    readonly baseColorFactor?: readonly number[]
    readonly baseColorTexture?: { readonly index?: number }
    readonly metallicFactor?: number
    readonly roughnessFactor?: number
    readonly metallicRoughnessTexture?: { readonly index?: number }
  }
  readonly normalTexture?: { readonly index?: number; readonly scale?: number }
  readonly emissiveFactor?: readonly number[]
  readonly emissiveTexture?: { readonly index?: number }
  readonly alphaMode?: string
  readonly alphaCutoff?: number
  readonly doubleSided?: boolean
  readonly extensions?: { readonly KHR_materials_unlit?: unknown }
}

interface GlbPrimitive {
  readonly attributes?: Readonly<Record<string, number>>
  readonly indices?: number
  readonly material?: number
  readonly mode?: number
}

const COMPONENT_SIZES: Readonly<Record<number, number>> = {
  5120: 1, // BYTE
  5121: 1, // UNSIGNED_BYTE
  5122: 2, // SHORT
  5123: 2, // UNSIGNED_SHORT
  5125: 4, // UNSIGNED_INT
  5126: 4, // FLOAT
}

const TYPE_COMPONENTS: Readonly<Record<string, number>> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT4: 16,
}

export async function loadModels(assets: Assets): Promise<ReadonlyMap<string, LoadedModel>> {
  const entries = Object.entries(assets).filter(([name]) => isModelFile(name))
  if (entries.length === 0) return new Map()
  const loaded = await Promise.all(
    entries.map(async ([name, url]) => {
      const response = await fetch(url)
      if (!response.ok) throw new Error(`the model ${name} couldn't be loaded (HTTP ${response.status})`)
      const buffer = await response.arrayBuffer()
      const parsed = parseGlb(name, new Uint8Array(buffer))
      const model = await buildThreeModel(parsed)
      return [name, model] as const
    }),
  )
  return new Map(loaded)
}

async function buildThreeModel(parsed: ParsedGlb): Promise<LoadedModel> {
  const doc = parsed.json as GlbDoc
  const bin = parsed.bin
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)

  // Decode embedded images.
  const images: (HTMLImageElement | undefined)[] = []
  for (const img of doc.images ?? []) {
    const bv = doc.bufferViews?.[img.bufferView ?? -1]
    if (!bv || bv.byteLength === undefined) {
      images.push(undefined)
      continue
    }
    const start = bv.byteOffset ?? 0
    const bytes = bin.slice(start, start + bv.byteLength)
    const blob = new Blob([bytes], { type: img.mimeType ?? 'image/png' })
    const url = URL.createObjectURL(blob)
    try {
      const el = new Image()
      el.src = url
      await el.decode()
      images.push(el)
    } finally {
      URL.revokeObjectURL(url)
    }
  }

  // Build textures.
  const textures: (THREE.Texture | undefined)[] = (doc.textures ?? []).map((tex) => {
    const img = tex.source !== undefined ? images[tex.source] : undefined
    if (!img) return undefined
    const t = new THREE.Texture(img)
    t.flipY = false
    t.wrapS = THREE.RepeatWrapping
    t.wrapT = THREE.RepeatWrapping
    t.minFilter = THREE.LinearMipmapLinearFilter
    t.magFilter = THREE.LinearFilter
    t.needsUpdate = true
    return t
  })

  // Build materials.
  const materials: THREE.Material[] = (doc.materials ?? []).map((m) => {
    const pbr = m.pbrMetallicRoughness
    const base = pbr?.baseColorFactor ?? [1, 1, 1, 1]
    const map = pbr?.baseColorTexture?.index !== undefined ? textures[pbr.baseColorTexture.index] : undefined
    if (map) map.colorSpace = THREE.SRGBColorSpace
    const side = m.doubleSided ? THREE.DoubleSide : THREE.FrontSide
    const transparent = m.alphaMode === 'BLEND' || base[3] < 1
    if (m.extensions && 'KHR_materials_unlit' in m.extensions) {
      return new THREE.MeshBasicMaterial({
        color: new THREE.Color(base[0], base[1], base[2]),
        opacity: base[3],
        map: map ?? null,
        transparent,
        alphaTest: m.alphaMode === 'MASK' ? (m.alphaCutoff ?? 0.5) : 0,
        side,
      })
    }
    const emissive = m.emissiveFactor ?? [0, 0, 0]
    return new THREE.MeshStandardMaterial({
      color: new THREE.Color(base[0], base[1], base[2]),
      opacity: base[3],
      map: map ?? null,
      metalness: pbr?.metallicFactor ?? 0,
      roughness: pbr?.roughnessFactor ?? 0.7,
      emissive: new THREE.Color(emissive[0], emissive[1], emissive[2]),
      transparent,
      alphaTest: m.alphaMode === 'MASK' ? (m.alphaCutoff ?? 0.5) : 0,
      side,
    })
  })
  const defaultMaterial = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.75 })

  // Build nodes as Three Object3D / Bone / Group.
  const rawNodes = doc.nodes ?? []
  const jointSet = new Set<number>()
  for (const skin of doc.skins ?? []) {
    for (const j of skin.joints ?? []) jointSet.add(j)
  }
  const nodeObjects: THREE.Object3D[] = rawNodes.map((n, i) => {
    const obj: THREE.Object3D = jointSet.has(i) ? new THREE.Bone() : new THREE.Group()
    obj.name = n.name ?? `node_${i}`
    if (Array.isArray(n.matrix) && n.matrix.length === 16) {
      const mat = new THREE.Matrix4().fromArray(n.matrix)
      mat.decompose(obj.position, obj.quaternion, obj.scale)
    } else {
      if (Array.isArray(n.translation) && n.translation.length === 3) obj.position.set(n.translation[0], n.translation[1], n.translation[2])
      if (Array.isArray(n.rotation) && n.rotation.length === 4) obj.quaternion.set(n.rotation[0], n.rotation[1], n.rotation[2], n.rotation[3])
      if (Array.isArray(n.scale) && n.scale.length === 3) obj.scale.set(n.scale[0], n.scale[1], n.scale[2])
    }
    return obj
  })

  // Attach child hierarchy.
  for (const [i, n] of rawNodes.entries()) {
    for (const child of n.children ?? []) {
      if (nodeObjects[child]) nodeObjects[i].add(nodeObjects[child])
    }
  }

  // Build skins.
  const skeletons: THREE.Skeleton[] = (doc.skins ?? []).map((s) => {
    const bones = (s.joints ?? []).map((j) => nodeObjects[j] as THREE.Bone)
    const ibm = s.inverseBindMatrices !== undefined ? readFloatAccessor(doc, view, s.inverseBindMatrices) : undefined
    const inverses: THREE.Matrix4[] = []
    if (ibm) {
      for (let k = 0; k < bones.length; k++) inverses.push(new THREE.Matrix4().fromArray(ibm, k * 16))
    }
    return new THREE.Skeleton(bones, inverses.length === bones.length ? inverses : undefined)
  })

  // Attach meshes to nodes.
  for (const [i, n] of rawNodes.entries()) {
    if (n.mesh === undefined) continue
    const meshDef = doc.meshes?.[n.mesh]
    if (!meshDef || !meshDef.primitives) continue
    const skeleton = n.skin !== undefined ? skeletons[n.skin] : undefined
    for (const prim of meshDef.primitives) {
      const geometry = buildGeometry(doc, view, prim)
      const material = prim.material !== undefined ? (materials[prim.material] ?? defaultMaterial) : defaultMaterial
      if (skeleton && prim.attributes?.JOINTS_0 !== undefined && prim.attributes?.WEIGHTS_0 !== undefined) {
        const skinned = new THREE.SkinnedMesh(geometry, material)
        skinned.bind(skeleton)
        nodeObjects[i].add(skinned)
      } else {
        nodeObjects[i].add(new THREE.Mesh(geometry, material))
      }
    }
  }

  // Build root scene group.
  const scene = new THREE.Group()
  const sceneIdx = doc.scene ?? 0
  const rootIndices = doc.scenes?.[sceneIdx]?.nodes ?? rawNodes.map((_, idx) => idx)
  for (const idx of rootIndices) {
    if (nodeObjects[idx]) scene.add(nodeObjects[idx])
  }
  scene.updateMatrixWorld(true)

  // Build animation clips.
  const animations: THREE.AnimationClip[] = (doc.animations ?? []).map((anim, idx) => {
    const tracks: THREE.KeyframeTrack[] = []
    for (const ch of anim.channels ?? []) {
      const target = ch.target
      const sampler = ch.sampler !== undefined ? anim.samplers?.[ch.sampler] : undefined
      if (!target || target.node === undefined || !target.path || !sampler || sampler.input === undefined || sampler.output === undefined) continue
      const nodeObj = nodeObjects[target.node]
      if (!nodeObj) continue
      const times = readFloatAccessor(doc, view, sampler.input)
      const values = readFloatAccessor(doc, view, sampler.output)
      if (!times || !values) continue
      const interp = sampler.interpolation === 'STEP' ? THREE.InterpolateDiscrete : THREE.InterpolateLinear
      const trackTarget = `${nodeObj.name}`
      if (target.path === 'translation') {
        tracks.push(new THREE.VectorKeyframeTrack(`${trackTarget}.position`, Array.from(times), Array.from(values), interp))
      } else if (target.path === 'rotation') {
        tracks.push(new THREE.QuaternionKeyframeTrack(`${trackTarget}.quaternion`, Array.from(times), Array.from(values), interp))
      } else if (target.path === 'scale') {
        tracks.push(new THREE.VectorKeyframeTrack(`${trackTarget}.scale`, Array.from(times), Array.from(values), interp))
      }
    }
    const clipName = anim.name && anim.name.length > 0 ? anim.name : String(idx)
    const duration = parsed.info.animations[idx]?.duration ?? -1
    return new THREE.AnimationClip(clipName, duration, tracks)
  })

  return { scene, animations, info: parsed.info }
}

function buildGeometry(doc: GlbDoc, view: DataView, prim: GlbPrimitive): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry()
  const attrs = prim.attributes ?? {}
  if (attrs.POSITION !== undefined) {
    const arr = readFloatAccessor(doc, view, attrs.POSITION)
    if (arr) geometry.setAttribute('position', new THREE.BufferAttribute(arr, 3))
  }
  if (attrs.NORMAL !== undefined) {
    const arr = readFloatAccessor(doc, view, attrs.NORMAL)
    if (arr) geometry.setAttribute('normal', new THREE.BufferAttribute(arr, 3))
  }
  if (attrs.TEXCOORD_0 !== undefined) {
    const arr = readFloatAccessor(doc, view, attrs.TEXCOORD_0)
    if (arr) geometry.setAttribute('uv', new THREE.BufferAttribute(arr, 2))
  }
  if (attrs.COLOR_0 !== undefined) {
    const acc = doc.accessors?.[attrs.COLOR_0]
    const arr = readFloatAccessor(doc, view, attrs.COLOR_0)
    if (arr && acc) geometry.setAttribute('color', new THREE.BufferAttribute(arr, TYPE_COMPONENTS[acc.type ?? 'VEC4'] ?? 4))
  }
  if (attrs.JOINTS_0 !== undefined) {
    const arr = readUint16Accessor(doc, view, attrs.JOINTS_0)
    if (arr) geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(arr, 4))
  }
  if (attrs.WEIGHTS_0 !== undefined) {
    const arr = readFloatAccessor(doc, view, attrs.WEIGHTS_0)
    if (arr) geometry.setAttribute('skinWeight', new THREE.BufferAttribute(arr, 4))
  }
  if (prim.indices !== undefined) {
    const idx = readIndexAccessor(doc, view, prim.indices)
    if (idx) geometry.setIndex(new THREE.BufferAttribute(idx, 1))
  }
  if (!geometry.getAttribute('normal')) geometry.computeVertexNormals()
  return geometry
}

function readFloatAccessor(doc: GlbDoc, view: DataView, accessorIndex: number): Float32Array | undefined {
  const acc = doc.accessors?.[accessorIndex]
  if (!acc || acc.bufferView === undefined || acc.count === undefined || acc.componentType === undefined || acc.type === undefined) return undefined
  const bv = doc.bufferViews?.[acc.bufferView]
  if (!bv) return undefined
  const compCount = TYPE_COMPONENTS[acc.type] ?? 1
  const compSize = COMPONENT_SIZES[acc.componentType] ?? 4
  const stride = bv.byteStride ?? compCount * compSize
  const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0)
  const out = new Float32Array(acc.count * compCount)
  for (let i = 0; i < acc.count; i++) {
    const rowOff = base + i * stride
    for (let c = 0; c < compCount; c++) {
      const off = rowOff + c * compSize
      let v = 0
      switch (acc.componentType) {
        case 5126:
          v = view.getFloat32(off, true)
          break
        case 5121:
          v = view.getUint8(off) / 255
          break
        case 5120:
          v = Math.max(-1, view.getInt8(off) / 127)
          break
        case 5123:
          v = view.getUint16(off, true) / 65535
          break
        case 5122:
          v = Math.max(-1, view.getInt16(off, true) / 32767)
          break
        case 5125:
          v = view.getUint32(off, true)
          break
      }
      out[i * compCount + c] = v
    }
  }
  return out
}

function readUint16Accessor(doc: GlbDoc, view: DataView, accessorIndex: number): Uint16Array | undefined {
  const acc = doc.accessors?.[accessorIndex]
  if (!acc || acc.bufferView === undefined || acc.count === undefined || acc.componentType === undefined || acc.type === undefined) return undefined
  const bv = doc.bufferViews?.[acc.bufferView]
  if (!bv) return undefined
  const compCount = TYPE_COMPONENTS[acc.type] ?? 1
  const compSize = COMPONENT_SIZES[acc.componentType] ?? 2
  const stride = bv.byteStride ?? compCount * compSize
  const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0)
  const out = new Uint16Array(acc.count * compCount)
  for (let i = 0; i < acc.count; i++) {
    const rowOff = base + i * stride
    for (let c = 0; c < compCount; c++) {
      const off = rowOff + c * compSize
      out[i * compCount + c] = acc.componentType === 5121 ? view.getUint8(off) : view.getUint16(off, true)
    }
  }
  return out
}

function readIndexAccessor(doc: GlbDoc, view: DataView, accessorIndex: number): Uint16Array | Uint32Array | undefined {
  const acc = doc.accessors?.[accessorIndex]
  if (!acc || acc.bufferView === undefined || acc.count === undefined || acc.componentType === undefined) return undefined
  const bv = doc.bufferViews?.[acc.bufferView]
  if (!bv) return undefined
  const compSize = COMPONENT_SIZES[acc.componentType] ?? 2
  const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0)
  if (acc.componentType === 5125) {
    const out = new Uint32Array(acc.count)
    for (let i = 0; i < acc.count; i++) out[i] = view.getUint32(base + i * compSize, true)
    return out
  }
  const out = new Uint16Array(acc.count)
  for (let i = 0; i < acc.count; i++) out[i] = acc.componentType === 5121 ? view.getUint8(base + i) : view.getUint16(base + i * compSize, true)
  return out
}

export function cloneModel(model: LoadedModel): THREE.Group {
  const cloned = model.scene.clone(true)
  // Re-bind SkinnedMesh skeletons to cloned bones.
  const bonesByName = new Map<string, THREE.Bone>()
  cloned.traverse((obj) => {
    if (obj instanceof THREE.Bone) bonesByName.set(obj.name, obj)
  })
  cloned.traverse((obj) => {
    if (obj instanceof THREE.SkinnedMesh && obj.skeleton) {
      const bones = obj.skeleton.bones.map((b) => bonesByName.get(b.name) ?? b)
      const skeleton = new THREE.Skeleton(bones, obj.skeleton.boneInverses)
      obj.bind(skeleton, obj.bindMatrix)
    }
  })
  return cloned
}
