import * as THREE from 'three'
import { isModelFile } from '../assets.ts'
import { TYPE_COMPONENTS, readAccessor, readIndices, type GlbDocument, type GlbPrimitive, type GlbTextureRef, type ModelInfo, type ParsedGlb } from '../glb-data.ts'
import { parseGlb } from '../glb.ts'
import type { Assets } from './assets.ts'

export interface LoadedModel {
  readonly scene: THREE.Group
  readonly animations: readonly THREE.AnimationClip[]
  readonly info: ModelInfo
  // The model's clips bound to one clone of its scene.
  clipsFor(root: THREE.Object3D): readonly THREE.AnimationClip[]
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
  const doc = parsed.json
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

  const textures: (THREE.Texture | undefined)[] = (doc.textures ?? []).map((tex) => {
    const img = tex.source !== undefined ? images[tex.source] : undefined
    if (!img) return undefined
    const t = new THREE.Texture(img)
    t.flipY = false
    const sampler = tex.sampler !== undefined ? doc.samplers?.[tex.sampler] : undefined
    t.wrapS = WRAPS[sampler?.wrapS ?? 10497] ?? THREE.RepeatWrapping
    t.wrapT = WRAPS[sampler?.wrapT ?? 10497] ?? THREE.RepeatWrapping
    t.magFilter = sampler?.magFilter === 9728 ? THREE.NearestFilter : THREE.LinearFilter
    const min = MIN_FILTERS[sampler?.minFilter ?? 9987] ?? THREE.LinearMipmapLinearFilter
    t.minFilter = min
    t.generateMipmaps = min !== THREE.NearestFilter && min !== THREE.LinearFilter
    t.needsUpdate = true
    return t
  })

  // One texture per color space and UV set, so a texture used both ways keeps each.
  const variants = new Map<string, THREE.Texture>()
  const textureOf = (ref: GlbTextureRef | undefined, srgb: boolean): THREE.Texture | null => {
    if (ref?.index === undefined) return null
    const base = textures[ref.index]
    if (!base) return null
    const channel = ref.texCoord === 1 ? 1 : 0
    if (ref.texCoord !== undefined && ref.texCoord > 1) return null
    const key = `${ref.index}:${srgb ? 'srgb' : 'linear'}:${channel}`
    let t = variants.get(key)
    if (t === undefined) {
      t = variants.size > 0 && [...variants.keys()].some((k) => k.startsWith(`${ref.index}:`)) ? base.clone() : base
      t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace
      t.channel = channel
      t.needsUpdate = true
      variants.set(key, t)
    }
    return t
  }

  // Build materials.
  const materials: (THREE.MeshBasicMaterial | THREE.MeshStandardMaterial)[] = (doc.materials ?? []).map((m) => {
    const pbr = m.pbrMetallicRoughness
    const base = pbr?.baseColorFactor ?? [1, 1, 1, 1]
    const map = textureOf(pbr?.baseColorTexture, true)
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
    const mr = textureOf(pbr?.metallicRoughnessTexture, false)
    const normal = textureOf(m.normalTexture, false)
    const scale = m.normalTexture?.scale ?? 1
    const material = new THREE.MeshStandardMaterial({
      color: new THREE.Color(base[0], base[1], base[2]),
      opacity: base[3],
      map: map ?? null,
      metalness: pbr?.metallicFactor ?? 0,
      roughness: pbr?.roughnessFactor ?? 0.7,
      metalnessMap: mr,
      roughnessMap: mr,
      normalMap: normal,
      normalScale: new THREE.Vector2(scale, -scale),
      emissive: new THREE.Color(emissive[0], emissive[1], emissive[2]),
      emissiveMap: textureOf(m.emissiveTexture, true),
      aoMap: textureOf(m.occlusionTexture, false),
      aoMapIntensity: m.occlusionTexture?.strength ?? 1,
      transparent,
      alphaTest: m.alphaMode === 'MASK' ? (m.alphaCutoff ?? 0.5) : 0,
      side,
    })
    return material
  })
  const defaultMaterial = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.75 })
  const vertexColored = new Map<THREE.MeshBasicMaterial | THREE.MeshStandardMaterial, THREE.MeshBasicMaterial | THREE.MeshStandardMaterial>()

  // Build nodes as Three Object3D / Bone / Group.
  const rawNodes = doc.nodes ?? []
  const jointSet = new Set<number>()
  for (const skin of doc.skins ?? []) {
    for (const j of skin.joints ?? []) jointSet.add(j)
  }
  const nodeObjects: THREE.Object3D[] = rawNodes.map((n, i) => {
    const obj: THREE.Object3D = jointSet.has(i) ? new THREE.Bone() : new THREE.Group()
    obj.name = n.name ?? `node_${i}`
    obj.userData[NODE] = i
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
    const bones = (s.joints ?? []).map((j) => {
      const bone = nodeObjects[j]
      if (!(bone instanceof THREE.Bone)) throw new Error(`the model's skin names joint ${j}, which is not one of its nodes`)
      return bone
    })
    const ibm = s.inverseBindMatrices !== undefined ? readAccessor(doc, view, s.inverseBindMatrices) : undefined
    const inverses: THREE.Matrix4[] = []
    if (ibm) {
      for (let k = 0; k < bones.length; k++) inverses.push(new THREE.Matrix4().fromArray(ibm, k * 16))
    }
    return new THREE.Skeleton(bones, inverses.length === bones.length ? inverses : undefined)
  })

  // Build root scene group.
  const scene = new THREE.Group()
  const sceneIdx = doc.scene ?? 0
  const rootIndices = doc.scenes?.[sceneIdx]?.nodes ?? rawNodes.map((_, idx) => idx)
  for (const idx of rootIndices) {
    if (nodeObjects[idx]) scene.add(nodeObjects[idx])
  }

  // Attach meshes to nodes; skinned meshes go to the scene root, since glTF ignores their node's transform.
  const geometries = new Map<GlbPrimitive, THREE.BufferGeometry>()
  const lineMaterials = new Map<THREE.Material, THREE.LineBasicMaterial>()
  const pointMaterials = new Map<THREE.Material, THREE.PointsMaterial>()
  for (const [i, n] of rawNodes.entries()) {
    if (n.mesh === undefined) continue
    if (n.skin !== undefined && nodeObjects[i].parent === null) continue
    const meshDef = doc.meshes?.[n.mesh]
    if (!meshDef || !meshDef.primitives) continue
    const skeleton = n.skin !== undefined ? skeletons[n.skin] : undefined
    const weights = n.weights ?? meshDef.weights
    for (const [k, prim] of meshDef.primitives.entries()) {
      let geometry = geometries.get(prim)
      if (geometry === undefined) {
        geometry = buildGeometry(doc, view, prim)
        geometries.set(prim, geometry)
      }
      let material = prim.material !== undefined ? (materials[prim.material] ?? defaultMaterial) : defaultMaterial
      if (geometry.hasAttribute('color')) {
        let colored = vertexColored.get(material)
        if (colored === undefined) {
          colored = material.clone()
          colored.vertexColors = true
          vertexColored.set(material, colored)
        }
        material = colored
      }
      let mesh: THREE.Mesh
      const isSkinned = skeleton !== undefined && prim.attributes?.JOINTS_0 !== undefined && prim.attributes?.WEIGHTS_0 !== undefined
      const isLineOrPoints = prim.mode !== undefined && prim.mode <= 3
      if (skeleton && isSkinned && !isLineOrPoints) {
        const skinned = new THREE.SkinnedMesh(geometry, material)
        skinned.bindMode = THREE.AttachedBindMode
        skinned.bind(skeleton, new THREE.Matrix4())
        scene.add(skinned)
        mesh = skinned
      } else if (isLineOrPoints) {
        const source = material
        const options = {
          color: source.color,
          map: source.map,
          opacity: source.opacity,
          transparent: source.transparent,
          alphaTest: source.alphaTest,
          vertexColors: source.vertexColors,
        }
        let object: THREE.Line | THREE.Points
        if (prim.mode === 0) {
          let points = pointMaterials.get(material)
          if (points === undefined) {
            points = new THREE.PointsMaterial({ ...options, size: 1, sizeAttenuation: false })
            pointMaterials.set(material, points)
          }
          object = new THREE.Points(geometry, points)
        } else {
          let line = lineMaterials.get(material)
          if (line === undefined) {
            line = new THREE.LineBasicMaterial(options)
            lineMaterials.set(material, line)
          }
          object = prim.mode === 1 ? new THREE.LineSegments(geometry, line) : prim.mode === 2 ? new THREE.LineLoop(geometry, line) : new THREE.Line(geometry, line)
        }
        if (skeleton && isSkinned) {
          primitiveSkins.set(object, { geometry, bones: skeleton.bones, inverses: skeleton.boneInverses })
          object.frustumCulled = false
          scene.add(object)
        } else {
          nodeObjects[i].add(object)
        }
        setPrimitive(object, i, k, weights)
        continue
      } else {
        mesh = new THREE.Mesh(geometry, material)
        nodeObjects[i].add(mesh)
      }
      setPrimitive(mesh, i, k, weights)
    }
  }
  scene.updateMatrixWorld(true)

  // Build animation clips, their tracks aimed at nodes by index and bound to each clone's UUIDs.
  const animations: THREE.AnimationClip[] = (doc.animations ?? []).map((anim, idx) => {
    const tracks: THREE.KeyframeTrack[] = []
    for (const ch of anim.channels ?? []) {
      const target = ch.target
      const sampler = ch.sampler !== undefined ? anim.samplers?.[ch.sampler] : undefined
      if (!target || target.node === undefined || !target.path || !sampler || sampler.input === undefined || sampler.output === undefined) continue
      const nodeObj = nodeObjects[target.node]
      if (!nodeObj) continue
      const times = readAccessor(doc, view, sampler.input)
      const values = readAccessor(doc, view, sampler.output)
      if (!times || !values) continue
      const cubic = sampler.interpolation === 'CUBICSPLINE'
      const interp = sampler.interpolation === 'STEP' ? THREE.InterpolateDiscrete : THREE.InterpolateLinear
      const t = Array.from(times)
      const at = `${NODE_KEY}${target.node}`
      const add = (Base: typeof THREE.VectorKeyframeTrack | typeof THREE.QuaternionKeyframeTrack | typeof THREE.NumberKeyframeTrack, name: string, data: number[]) => {
        if (cubic) tracks.push(cubicTrack(Base, name, t, data))
        else tracks.push(new Base(name, t, data, interp))
      }
      if (target.path === 'translation') add(THREE.VectorKeyframeTrack, `${at}.position`, Array.from(values))
      else if (target.path === 'rotation') add(THREE.QuaternionKeyframeTrack, `${at}.quaternion`, Array.from(values))
      else if (target.path === 'scale') add(THREE.VectorKeyframeTrack, `${at}.scale`, Array.from(values))
      else if (target.path === 'weights') {
        const meshDef = doc.meshes?.[rawNodes[target.node]?.mesh ?? -1]
        const prims = meshDef?.primitives ?? []
        const count = prims[0]?.targets?.length ?? 0
        if (count === 0) continue
        const stride = cubic ? 3 : 1
        for (let k = 0; k < prims.length; k++) {
          for (let w = 0; w < count; w++) {
            const data: number[] = []
            for (let key = 0; key < t.length; key++) {
              for (let s = 0; s < stride; s++) data.push(values[(key * stride + s) * count + w])
            }
            add(THREE.NumberKeyframeTrack, `${MESH_KEY}${target.node}.${k}.${w}`, data)
          }
        }
      }
    }
    const clipName = anim.name && anim.name.length > 0 ? anim.name : String(idx)
    const duration = parsed.info.animations[idx]?.duration ?? -1
    return new THREE.AnimationClip(clipName, duration, tracks)
  })

  return { scene, animations, info: parsed.info, clipsFor: (root) => clipsFor(animations, root) }
}

function setPrimitive(object: THREE.Mesh | THREE.Line | THREE.Points, node: number, prim: number, weights: readonly number[] | undefined): void {
  object.userData[NODE] = node
  object.userData[PRIM] = prim
  const influences = object.morphTargetInfluences
  if (influences !== undefined && Array.isArray(weights)) {
    for (let w = 0; w < influences.length; w++) influences[w] = typeof weights[w] === 'number' ? weights[w] : 0
  }
}

export function isModelObject(obj: THREE.Object3D): obj is THREE.Mesh | THREE.Line | THREE.Points {
  return obj instanceof THREE.Mesh || obj instanceof THREE.Line || obj instanceof THREE.Points
}

const NODE = 'threejamNode'
const PRIM = 'threejamPrim'
const NODE_KEY = '#node'
const MESH_KEY = '#mesh'

const WRAPS: Readonly<Record<number, THREE.Wrapping>> = {
  10497: THREE.RepeatWrapping,
  33071: THREE.ClampToEdgeWrapping,
  33648: THREE.MirroredRepeatWrapping,
}

const MIN_FILTERS: Readonly<Record<number, THREE.MinificationTextureFilter>> = {
  9728: THREE.NearestFilter,
  9729: THREE.LinearFilter,
  9984: THREE.NearestMipmapNearestFilter,
  9985: THREE.LinearMipmapNearestFilter,
  9986: THREE.NearestMipmapLinearFilter,
  9987: THREE.LinearMipmapLinearFilter,
}

// The clips of a clone, their tracks bound to the clone's own objects by UUID.
function clipsFor(animations: readonly THREE.AnimationClip[], root: THREE.Object3D): readonly THREE.AnimationClip[] {
  const nodes = new Map<number, string>()
  const meshes = new Map<string, string>()
  root.traverse((obj) => {
    const node: unknown = obj.userData[NODE]
    if (typeof node !== 'number') return
    const prim: unknown = obj.userData[PRIM]
    if (typeof prim === 'number') meshes.set(`${node}.${prim}`, obj.uuid)
    else nodes.set(node, obj.uuid)
  })
  return animations.map((clip) => {
    const copy = clip.clone()
    copy.tracks = clip.tracks.flatMap((track) => {
      const [head, ...rest] = track.name.split('.')
      let name: string | undefined
      if (head.startsWith(NODE_KEY)) {
        const uuid = nodes.get(Number(head.slice(NODE_KEY.length)))
        if (uuid !== undefined) name = `${uuid}.${rest.join('.')}`
      } else if (head.startsWith(MESH_KEY)) {
        const uuid = meshes.get(`${head.slice(MESH_KEY.length)}.${rest[0]}`)
        if (uuid !== undefined) name = `${uuid}.morphTargetInfluences[${rest[1]}]`
      }
      if (name === undefined) return []
      const bound = track.clone()
      bound.name = name
      return [bound]
    })
    return copy
  })
}

// glTF's CUBICSPLINE: Hermite curves through [in-tangent, value, out-tangent] per key.
type Samples = THREE.Interpolant['sampleValues']

class CubicSplineInterpolant extends THREE.Interpolant {
  readonly #quaternion: boolean

  constructor(times: Samples, values: Samples, size: number, result: Samples | undefined, quaternion: boolean) {
    super(times, values, size, result)
    this.#quaternion = quaternion
  }

  interpolate_(i1: number, t0: number, t: number, t1: number): Samples {
    const result = this.resultBuffer
    const values = this.sampleValues
    const size = this.valueSize
    const td = t1 - t0
    const s = td > 0 ? (t - t0) / td : 0
    const s2 = s * s
    const s3 = s2 * s
    const p0 = 2 * s3 - 3 * s2 + 1
    const m0 = (s3 - 2 * s2 + s) * td
    const p1 = -2 * s3 + 3 * s2
    const m1 = (s3 - s2) * td
    const a = (i1 - 1) * 3 * size
    const b = i1 * 3 * size
    for (let c = 0; c < size; c++) {
      result[c] = p0 * values[a + size + c] + m0 * values[a + 2 * size + c] + p1 * values[b + size + c] + m1 * values[b + c]
    }
    if (this.#quaternion) {
      const len = Math.sqrt(result[0] * result[0] + result[1] * result[1] + result[2] * result[2] + result[3] * result[3])
      if (len > 0) for (let c = 0; c < 4; c++) result[c] /= len
    }
    return result
  }

  override copySampleValue_(index: number): Samples {
    const result = this.resultBuffer
    const values = this.sampleValues
    const size = this.valueSize
    for (let c = 0; c < size; c++) result[c] = values[(index * 3 + 1) * size + c]
    return result
  }
}

// Keyframe tracks whose linear factory builds the cubic spline, so clones and setInterpolation keep it.
class CubicVectorTrack extends THREE.VectorKeyframeTrack {
  override getValueSize(): number {
    return super.getValueSize() / 3
  }

  override InterpolantFactoryMethodLinear(result?: Samples): THREE.Interpolant {
    return new CubicSplineInterpolant(this.times, this.values, this.getValueSize(), result, false)
  }
}

class CubicQuaternionTrack extends THREE.QuaternionKeyframeTrack {
  override getValueSize(): number {
    return super.getValueSize() / 3
  }

  override InterpolantFactoryMethodLinear(result?: Samples): THREE.Interpolant {
    return new CubicSplineInterpolant(this.times, this.values, this.getValueSize(), result, true)
  }
}

class CubicNumberTrack extends THREE.NumberKeyframeTrack {
  override getValueSize(): number {
    return super.getValueSize() / 3
  }

  override InterpolantFactoryMethodLinear(result?: Samples): THREE.Interpolant {
    return new CubicSplineInterpolant(this.times, this.values, this.getValueSize(), result, false)
  }
}

function cubicTrack(Base: typeof THREE.VectorKeyframeTrack | typeof THREE.QuaternionKeyframeTrack | typeof THREE.NumberKeyframeTrack, name: string, times: number[], values: number[]): THREE.KeyframeTrack {
  if (Base === THREE.QuaternionKeyframeTrack) return new CubicQuaternionTrack(name, times, values)
  if (Base === THREE.NumberKeyframeTrack) return new CubicNumberTrack(name, times, values)
  return new CubicVectorTrack(name, times, values)
}

function buildGeometry(doc: GlbDocument, view: DataView, prim: GlbPrimitive): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry()
  const attrs = prim.attributes ?? {}
  const read = (index: number) => readAccessor(doc, view, index)
  const put = (attr: string, name: string, size: number) => {
    const index = attrs[attr]
    if (index === undefined) return
    const arr = read(index)
    if (arr) geometry.setAttribute(name, new THREE.BufferAttribute(arr, size))
  }
  put('POSITION', 'position', 3)
  put('NORMAL', 'normal', 3)
  put('TEXCOORD_0', 'uv', 2)
  put('TEXCOORD_1', 'uv1', 2)
  if (attrs.COLOR_0 !== undefined) {
    const acc = doc.accessors?.[attrs.COLOR_0]
    const arr = read(attrs.COLOR_0)
    if (arr && acc) geometry.setAttribute('color', new THREE.BufferAttribute(arr, TYPE_COMPONENTS[acc.type ?? 'VEC4'] ?? 4))
  }
  if (attrs.JOINTS_0 !== undefined) {
    const arr = read(attrs.JOINTS_0)
    if (arr) geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(Uint16Array.from(arr), 4))
  }
  put('WEIGHTS_0', 'skinWeight', 4)
  if (prim.indices !== undefined) {
    const idx = readIndexAccessor(doc, view, prim.indices, geometry.getAttribute('position')?.count ?? 0)
    if (idx) geometry.setIndex(new THREE.BufferAttribute(idx, 1))
  }
  if (prim.mode === 5 || prim.mode === 6) {
    const index = geometry.getIndex()
    const count = index?.count ?? geometry.getAttribute('position')?.count ?? 0
    const at = (i: number): number => (index === null ? i : index.getX(i))
    const triangles = new Uint32Array(Math.max(0, count - 2) * 3)
    for (let i = 0; i + 2 < count; i++) {
      const odd = prim.mode === 5 && i % 2 === 1
      triangles[i * 3] = prim.mode === 6 ? at(0) : at(odd ? i + 1 : i)
      triangles[i * 3 + 1] = at(odd ? i : i + 1)
      triangles[i * 3 + 2] = at(i + 2)
    }
    geometry.setIndex(new THREE.BufferAttribute(triangles, 1))
  }
  if (!geometry.getAttribute('normal')) geometry.computeVertexNormals()
  const targets = prim.targets ?? []
  if (targets.length > 0) {
    const positions: THREE.BufferAttribute[] = []
    const normals: THREE.BufferAttribute[] = []
    const count = geometry.getAttribute('position')?.count ?? 0
    for (const target of targets) {
      const p = target.POSITION !== undefined ? read(target.POSITION) : undefined
      positions.push(new THREE.BufferAttribute(p ?? new Float32Array(count * 3), 3))
      const n = target.NORMAL !== undefined ? read(target.NORMAL) : undefined
      normals.push(new THREE.BufferAttribute(n ?? new Float32Array(count * 3), 3))
    }
    geometry.morphAttributes.position = positions
    if (targets.some((t) => t.NORMAL !== undefined)) geometry.morphAttributes.normal = normals
    geometry.morphTargetsRelative = true
  }
  return geometry
}

function readIndexAccessor(doc: GlbDocument, view: DataView, accessorIndex: number, vertices: number): Uint16Array | Uint32Array | undefined {
  const acc = doc.accessors?.[accessorIndex]
  if (!acc || acc.count === undefined || acc.componentType === undefined) return undefined
  const arr = readIndices(doc, view, accessorIndex)
  if (!arr) return undefined
  let most = 0
  for (const i of arr) if (i > most) most = i
  if (arr.length > 0 && most >= vertices) throw new Error(`an index of ${most} is past the ${vertices} vertices`)
  return acc.componentType === 5125 ? arr : Uint16Array.from(arr)
}

export function cloneModel(model: LoadedModel): THREE.Group {
  const cloned = model.scene.clone(true)
  // Bind each cloned SkinnedMesh to the clone's own bones, matched by their place in the hierarchy.
  const original: THREE.Object3D[] = []
  const copy: THREE.Object3D[] = []
  model.scene.traverse((obj) => original.push(obj))
  cloned.traverse((obj) => copy.push(obj))
  const mapped = new Map<THREE.Object3D, THREE.Object3D>()
  for (let i = 0; i < original.length; i++) mapped.set(original[i], copy[i])
  for (let i = 0; i < copy.length; i++) {
    const obj = copy[i]
    const src = original[i]
    // Three.js copies morph targets only for meshes.
    if ((obj instanceof THREE.Line || obj instanceof THREE.Points) && (src instanceof THREE.Line || src instanceof THREE.Points) && src.morphTargetInfluences !== undefined) {
      obj.morphTargetInfluences = src.morphTargetInfluences.slice()
      obj.morphTargetDictionary = { ...src.morphTargetDictionary }
    }
    if (obj instanceof THREE.SkinnedMesh && src instanceof THREE.SkinnedMesh && src.skeleton) {
      const bones = src.skeleton.bones.map((b) => {
        const m = mapped.get(b)
        return m instanceof THREE.Bone ? m : b
      })
      obj.bind(new THREE.Skeleton(bones, src.skeleton.boneInverses), src.bindMatrix)
    }
    const skin = primitiveSkins.get(src)
    if (skin !== undefined && (obj instanceof THREE.Line || obj instanceof THREE.Points)) {
      const bones = skin.bones.map((b) => {
        const m = mapped.get(b)
        return m instanceof THREE.Bone ? m : b
      })
      const update = bindPrimitiveSkin(obj, { geometry: skin.geometry, bones, inverses: skin.inverses })
      if (update !== undefined) {
        const list = updates.get(cloned) ?? []
        list.push(update)
        updates.set(cloned, list)
      }
    }
  }
  return cloned
}

interface PrimitiveSkin {
  readonly geometry: THREE.BufferGeometry
  readonly bones: readonly THREE.Bone[]
  readonly inverses: readonly THREE.Matrix4[]
}

const primitiveSkins = new WeakMap<THREE.Object3D, PrimitiveSkin>()
const deformed = new WeakMap<THREE.Object3D, THREE.BufferGeometry>()
const updates = new WeakMap<THREE.Object3D, (() => void)[]>()

// Three.js skins only meshes, so each copy of a skinned line or point set deforms its own positions.
function bindPrimitiveSkin(obj: THREE.Line | THREE.Points, skin: PrimitiveSkin): (() => void) | undefined {
  const source = skin.geometry.getAttribute('position')
  const joints = skin.geometry.getAttribute('skinIndex')
  const weights = skin.geometry.getAttribute('skinWeight')
  if (source === undefined || joints === undefined || weights === undefined) return
  const geometry = skin.geometry.clone()
  geometry.morphAttributes = {}
  const position = new THREE.BufferAttribute(new Float32Array(source.count * 3), 3)
  position.setUsage(THREE.DynamicDrawUsage)
  geometry.setAttribute('position', position)
  obj.geometry = geometry
  deformed.set(obj, geometry)

  const morphs = skin.geometry.morphAttributes.position ?? []
  const matrices = skin.bones.map(() => new THREE.Matrix4())
  const inverse = new THREE.Matrix4()
  const vertex = new THREE.Vector3()
  const moved = new THREE.Vector3()
  const result = new THREE.Vector3()
  let previous: number[] = []
  const update = (): void => {
    inverse.copy(obj.matrixWorld).invert()
    const current: number[] = [...(obj.morphTargetInfluences ?? [])]
    for (let k = 0; k < skin.bones.length; k++) {
      matrices[k].multiplyMatrices(inverse, skin.bones[k].matrixWorld).multiply(skin.inverses[k] ?? IDENTITY)
      current.push(...matrices[k].elements)
    }
    if (current.length === previous.length && current.every((value, k) => value === previous[k])) return
    previous = current
    for (let i = 0; i < source.count; i++) {
      vertex.fromBufferAttribute(source, i)
      for (let k = 0; k < morphs.length; k++) {
        const weight = obj.morphTargetInfluences?.[k] ?? 0
        if (weight !== 0) vertex.addScaledVector(moved.fromBufferAttribute(morphs[k], i), weight)
      }
      result.set(0, 0, 0)
      for (let k = 0; k < 4; k++) {
        const weight = weights.getComponent(i, k)
        if (weight === 0) continue
        const matrix = matrices[joints.getComponent(i, k)]
        if (matrix !== undefined) result.addScaledVector(moved.copy(vertex).applyMatrix4(matrix), weight)
      }
      position.setXYZ(i, result.x, result.y, result.z)
    }
    position.needsUpdate = true
    geometry.computeBoundingSphere()
  }
  obj.onBeforeRender = update
  return update
}

const IDENTITY = new THREE.Matrix4()

export function disposePrimitiveSkin(obj: THREE.Object3D): void {
  deformed.get(obj)?.dispose()
}

// Updates skinned points and lines before a custom view reads them.
export function updatePrimitiveSkins(root: THREE.Object3D): void {
  const list = updates.get(root)
  if (list === undefined) return
  root.updateMatrixWorld(true)
  for (const update of list) update()
}
