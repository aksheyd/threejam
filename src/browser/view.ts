import * as THREE from 'three'
import { FONT_ADVANCE, FONT_ROWS, glyph } from '../font.ts'
import type { Drawable, Entities, EntitiesOf, Eye, Fog, Game, Light, ReadonlyDeep, Shape, World } from '../types.ts'
import { cloneModel, disposePrimitiveSkin, isModelObject, updatePrimitiveSkins, type LoadedModel } from './models.ts'

// Flat shapes and text show their color as it is, with a MeshBasicMaterial, and lights shade solids, with a MeshStandardMaterial.
export type EntityMesh = THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial | THREE.MeshStandardMaterial>

export type ViewCamera = THREE.OrthographicCamera | THREE.PerspectiveCamera

export interface ViewSetup<G extends Game = Game> {
  readonly THREE: typeof THREE
  // What the camera sees, and what hud entities are in, which is drawn over it.
  readonly scene: THREE.Scene
  readonly hud: THREE.Scene
  // The one the frame is drawn through, placed and turned as the game's is.
  readonly camera: ViewCamera
  readonly renderer: THREE.WebGLRenderer
  readonly objects: ReadonlyMap<string, EntityMesh>
  readonly models: ReadonlyMap<string, THREE.Group>
  readonly world: ReadonlyDeep<World<EntitiesOf<G>>>
}

export interface ViewFrame<G extends Game = Game> extends ViewSetup<G> {
  readonly tick: number
}

export interface ViewModule {
  init?(setup: ViewSetup): void
  draw?(frame: ViewFrame): void
}

export interface Scene {
  readonly drawables: readonly Drawable[]
  readonly eye: Eye
  readonly lights: readonly Light[]
  readonly world: ReadonlyDeep<World<Entities>>
  readonly tick: number
}

// Each flat geometry spans a unit square and each solid one a unit cube, and an image fills a flat shape's w by h box, cut to its shape, and wraps a solid.
const GEOMETRY: Readonly<Record<Shape, { readonly solid: boolean; readonly geometry: THREE.BufferGeometry }>> = {
  square: { solid: false, geometry: new THREE.PlaneGeometry(1, 1) },
  circle: { solid: false, geometry: new THREE.CircleGeometry(0.5, 48) },
  triangle: {
    solid: false,
    geometry: new THREE.BufferGeometry()
      .setAttribute('position', new THREE.Float32BufferAttribute([-0.5, -0.5, 0, 0.5, -0.5, 0, 0, 0.5, 0], 3))
      .setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0.5, 1], 2)),
  },
  box: { solid: true, geometry: new THREE.BoxGeometry(1, 1, 1) },
  sphere: { solid: true, geometry: new THREE.SphereGeometry(0.5, 32, 20) },
  cylinder: { solid: true, geometry: new THREE.CylinderGeometry(0.5, 0.5, 1, 32) },
  cone: { solid: true, geometry: new THREE.ConeGeometry(0.5, 1, 32) },
}

// Solids draw before everything flat, view.ts's meshes among the entities included.
const SOLID_ORDER = -1000
const SHADOW_PIXELS = 2048
// A light of power 1 shows a surface that faces it in its full color, which in Three.js takes an intensity of pi.
const FULL = Math.PI
// What lights the solids of a game that declares no lights.
const DEFAULT_LIGHTS: readonly Light[] = [
  { name: '', light: 'ambient', visible: true, color: '#ffffff', power: 0.45, range: 10, cone: 0.6, x: 0, y: 0, z: 0, angle: 0, yaw: 0, pitch: 0 },
  { name: '', light: 'sun', visible: true, color: '#ffffff', power: 0.75, range: 10, cone: 0.6, x: 0, y: 0, z: 0, angle: 0, yaw: -0.5, pitch: -0.9 },
]

interface Materials {
  readonly flat: THREE.MeshBasicMaterial
  solid: THREE.MeshStandardMaterial | undefined
}

interface Label {
  readonly text: string
  readonly texture: THREE.CanvasTexture
  readonly columns: number
  readonly geometry: THREE.BufferGeometry | undefined
}

interface ModelInstance {
  readonly modelName: string
  readonly root: THREE.Group
  readonly mixer: THREE.AnimationMixer
  readonly clips: readonly THREE.AnimationClip[]
  readonly actions: Map<number, THREE.AnimationAction>
  activeClip: number
  tint: string
  opacity: number
  readonly unlit: Map<THREE.MeshStandardMaterial, THREE.MeshBasicMaterial>
}

export class View {
  readonly #renderer: THREE.WebGLRenderer
  readonly #scene = new THREE.Scene()
  readonly #hud = new THREE.Scene()
  readonly #hudCamera = new THREE.OrthographicCamera(-2, 2, 1.5, -1.5, -1000, 1000)
  // Seeing as far behind it as ahead, so where a flat view's camera is along its own line of sight never hides anything.
  readonly #orthographic = new THREE.OrthographicCamera(-2, 2, 1.5, -1.5, -1000, 1000)
  readonly #perspective = new THREE.PerspectiveCamera(60, 4 / 3, 0.05, 1000)
  readonly #materials = new WeakMap<EntityMesh, Materials>()
  readonly #modelOpacity = new WeakMap<THREE.Material, { readonly opacity: number; readonly transparent: boolean }>()
  readonly #modelColors = new WeakMap<THREE.Material, THREE.Color>()
  readonly #lit = new WeakMap<THREE.Material, THREE.MeshStandardMaterial>()
  #lights: THREE.Light[] = []
  #kinds = ''
  readonly #objects = new Map<string, EntityMesh>()
  readonly #modelInstances = new Map<string, ModelInstance>()
  readonly #modelRoots = new Map<string, THREE.Group>()
  readonly #labels = new Map<string, Label>()
  readonly #images: ReadonlyMap<string, THREE.Texture>
  readonly #models: ReadonlyMap<string, LoadedModel>
  readonly #custom: ViewModule
  #started = false

  constructor({
    canvas,
    game,
    custom,
    images,
    models = new Map(),
  }: {
    canvas: HTMLCanvasElement
    game: Game
    custom: ViewModule
    images: ReadonlyMap<string, THREE.Texture>
    models?: ReadonlyMap<string, LoadedModel>
  }) {
    this.#renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true })
    const background = game.background ?? '#08080d'
    this.#scene.background = new THREE.Color(background)
    if (game.fog !== undefined) this.#scene.fog = makeFog(game.fog, background)
    this.#images = images
    this.#models = models
    this.#custom = custom
  }

  resize(width: number, height: number, ratio = devicePixelRatio): void {
    this.#renderer.setPixelRatio(ratio)
    this.#renderer.setSize(width, height)
  }

  draw({ drawables, eye, lights, world, tick }: Scene): void {
    const camera = this.#aim(eye)
    const solids = drawables.some(isSolid)
    // A view.ts can light meshes of its own, so nothing lights a game without solids unless it declares lights.
    this.#light(lights.length > 0 || !solids ? lights : DEFAULT_LIGHTS, camera)
    const orders = paintOrders(drawables, camera)
    for (const drawable of drawables) {
      if (drawable.kind === 'model') {
        this.#placeModel(drawable, orders.get(drawable) ?? SOLID_ORDER)
        continue
      }
      const mesh = this.#objects.get(drawable.name) ?? this.#create(drawable)
      this.#place(mesh, drawable, { eye, solids })
      mesh.renderOrder = orders.get(drawable) ?? SOLID_ORDER
    }
    for (const root of this.#modelRoots.values()) if (root.visible) updatePrimitiveSkins(root)
    const setup: ViewSetup = { THREE, scene: this.#scene, hud: this.#hud, camera, renderer: this.#renderer, objects: this.#objects, models: this.#modelRoots, world }
    if (!this.#started) {
      this.#started = true
      custom('init', () => this.#custom.init?.(setup))
    }
    custom(`draw at tick ${tick}`, () => this.#custom.draw?.({ ...setup, tick }))
    this.#renderer.render(this.#scene, camera)
    if (this.#hud.children.length === 0) return
    this.#renderer.autoClear = false
    try {
      this.#renderer.clearDepth()
      this.#renderer.render(this.#hud, this.#hudCamera)
    } finally {
      this.#renderer.autoClear = true
    }
  }

  #aim(eye: Eye): ViewCamera {
    const camera = eye.lens === 'perspective' ? this.#perspective : this.#orthographic
    if (camera instanceof THREE.PerspectiveCamera) camera.fov = THREE.MathUtils.radToDeg(eye.fov)
    camera.zoom = eye.zoom
    camera.near = eye.near
    camera.far = eye.far
    camera.updateProjectionMatrix()
    turn(camera, eye)
    camera.updateMatrixWorld()
    return camera
  }

  #light(lights: readonly Light[], camera: ViewCamera): void {
    const kinds = lights.map(({ light }) => light).join()
    if (kinds !== this.#kinds) {
      for (const made of this.#lights) {
        this.#scene.remove(made)
        if (made instanceof THREE.DirectionalLight || made instanceof THREE.SpotLight) this.#scene.remove(made.target)
        made.dispose()
      }
      this.#kinds = kinds
      this.#lights = lights.map(({ light }) => {
        const made = light === 'sun' ? sun() : light === 'point' ? new THREE.PointLight() : light === 'spot' ? new THREE.SpotLight() : new THREE.AmbientLight()
        this.#scene.add(made)
        if (made instanceof THREE.DirectionalLight || made instanceof THREE.SpotLight) this.#scene.add(made.target)
        return made
      })
      if (lights.some(({ light }) => light === 'sun')) this.#renderer.shadowMap.enabled = true
    }
    for (const [i, light] of lights.entries()) {
      const made = this.#lights[i]
      made.visible = light.visible
      made.color.set(light.color)
      made.intensity = light.power * FULL
      if (made instanceof THREE.PointLight) {
        made.position.set(light.x, light.y, light.z)
        made.distance = light.range
      } else if (made instanceof THREE.SpotLight) {
        made.position.set(light.x, light.y, light.z)
        made.distance = light.range
        made.angle = light.cone
        const turned = new THREE.Quaternion().setFromEuler(new THREE.Euler(light.pitch, light.yaw, light.angle, 'YXZ'))
        const dir = new THREE.Vector3(0, 0, -1).applyQuaternion(turned)
        made.target.position.set(light.x + dir.x * light.range, light.y + dir.y * light.range, light.z + dir.z * light.range)
      } else if (made instanceof THREE.DirectionalLight) aimSun(made, light, camera)
    }
  }

  #create(drawable: Drawable): EntityMesh {
    // Custom blending fades without joining Three's transparent pass, so faded meshes keep their order among the rest.
    const flat = new THREE.MeshBasicMaterial({ depthTest: false, depthWrite: false, blending: THREE.CustomBlending, side: THREE.DoubleSide })
    const mesh: EntityMesh = new THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial | THREE.MeshStandardMaterial>(GEOMETRY.square.geometry, flat)
    mesh.name = drawable.name
    this.#materials.set(mesh, { flat, solid: undefined })
    this.#objects.set(drawable.name, mesh)
    return mesh
  }

  #place(mesh: EntityMesh, drawable: Exclude<Drawable, { kind: 'model' }>, { eye, solids }: { eye: Eye; solids: boolean }): void {
    const parent = drawable.hud ? this.#hud : this.#scene
    if (mesh.parent !== parent) parent.add(mesh)
    const material = this.#material(mesh, drawable)
    mesh.material = material
    material.opacity = drawable.opacity
    material.color.set(drawable.color)
    turn(mesh, drawable)
    switch (drawable.kind) {
      case 'shape': {
        const { solid, geometry } = GEOMETRY[drawable.shape]
        mesh.geometry = geometry
        mesh.scale.set(drawable.w, drawable.h, solid ? drawable.d : 1)
        mesh.visible = drawable.visible
        mesh.receiveShadow = solid && drawable.receiveShadow
        mesh.castShadow = solid && drawable.castShadow && drawable.opacity === 1
        if (material instanceof THREE.MeshStandardMaterial) {
          material.roughness = drawable.roughness
          material.metalness = drawable.metalness
          material.emissive.set(drawable.emissive)
          material.emissiveIntensity = drawable.emissiveIntensity
          material.wireframe = drawable.wireframe
          fade(material, drawable.opacity < 1)
        } else {
          material.depthTest = solids
        }
        this.#texture(material, drawable.image === '' ? null : this.#image(drawable.image), solid && drawable.image !== '' ? 0.5 * drawable.opacity : 0)
        return
      }
      case 'text': {
        const label = this.#label(drawable.name, drawable.text)
        mesh.visible = drawable.visible && label !== undefined
        mesh.receiveShadow = false
        mesh.castShadow = false
        if (label === undefined) return
        const height = drawable.size
        const width = (label.columns * height) / FONT_ROWS
        // From x to the middle of the letters, which align sets.
        const shift = drawable.align === 'left' ? width / 2 : drawable.align === 'right' ? -width / 2 : 0
        mesh.geometry = label.geometry ?? GEOMETRY.square.geometry
        mesh.scale.set(width, height, 1)
        material.depthTest = solids
        const view = drawable.hud ? { x: 0, y: 0, zoom: 1 } : eye
        if (isLevel(drawable) && (drawable.hud || (eye.lens === 'orthographic' && isLevel(eye)))) {
          // Snapping the corner to a whole screen pixel keeps the font's pixels sharp.
          const pixel = 4 / view.zoom / this.#renderer.domElement.width
          const snap = (value: number, from: number) => Math.round((value - from) / pixel) * pixel + from
          mesh.position.x = snap(drawable.x + shift - width / 2, view.x) + width / 2
          mesh.position.y = snap(drawable.y - height / 2, view.y) + height / 2
        } else {
          // Text that's turned, or seen at an angle, can't line up with screen pixels, so it turns about its place unsnapped.
          mesh.translateX(shift)
        }
        this.#texture(material, label.texture, 0.5 * drawable.opacity)
        return
      }
      default: {
        const _exhaustive: never = drawable
        void _exhaustive
      }
    }
  }

  #placeModel(drawable: Extract<Drawable, { kind: 'model' }>, renderOrder: number): void {
    let inst = this.#modelInstances.get(drawable.name)
    if (drawable.model === '') {
      if (inst !== undefined) inst.root.visible = false
      return
    }
    if (inst === undefined || inst.modelName !== drawable.model) {
      if (inst !== undefined) {
        inst.root.parent?.remove(inst.root)
        // Geometry and textures belong to the loaded model and are shared by its instances.
        inst.mixer.stopAllAction()
        inst.mixer.uncacheRoot(inst.root)
        const materials = new Set<THREE.Material>()
        const skeletons = new Set<THREE.Skeleton>()
        inst.root.traverse((obj) => {
          if (isModelObject(obj)) {
            for (const material of Array.isArray(obj.material) ? obj.material : [obj.material]) if (material) materials.add(material)
          }
          if (obj instanceof THREE.SkinnedMesh) skeletons.add(obj.skeleton)
          disposePrimitiveSkin(obj)
        })
        for (const [original, unlit] of inst.unlit) {
          materials.add(original)
          materials.add(unlit)
        }
        for (const material of materials) material.dispose()
        for (const skeleton of skeletons) skeleton.dispose()
      }
      const loaded = this.#models.get(drawable.model)
      if (loaded === undefined) throw new Error(`the page has no model ${drawable.model}; save a file of that name next to game.ts`)
      const root = cloneModel(loaded)
      root.name = drawable.name
      // Clone materials per instance so tint and opacity changes stay isolated.
      root.traverse((obj) => {
        if (isModelObject(obj)) {
          if (Array.isArray(obj.material)) obj.material = obj.material.map((m) => m.clone())
          else if (obj.material) obj.material = obj.material.clone()
        }
      })
      const mixer = new THREE.AnimationMixer(root)
      inst = { modelName: drawable.model, root, mixer, clips: loaded.clipsFor(root), actions: new Map(), activeClip: -1, tint: '#ffffff', opacity: 1, unlit: new Map() }
      this.#modelInstances.set(drawable.name, inst)
      this.#modelRoots.set(drawable.name, root)
    }
    const parent = drawable.hud ? this.#hud : this.#scene
    if (inst.root.parent !== parent) parent.add(inst.root)
    inst.root.visible = drawable.visible
    turn(inst.root, drawable)
    inst.root.scale.set(drawable.w, drawable.h, drawable.d)
    inst.root.renderOrder = renderOrder

    const tintChanged = inst.tint !== drawable.color
    const opacityChanged = inst.opacity !== drawable.opacity
    inst.tint = drawable.color
    inst.opacity = drawable.opacity
    const tintColor = tintChanged ? new THREE.Color(drawable.color) : undefined
    const unlit = inst.unlit
    inst.root.traverse((obj) => {
      if (!isModelObject(obj)) return
      obj.castShadow = obj instanceof THREE.Mesh && !drawable.hud && drawable.castShadow && drawable.opacity === 1
      obj.receiveShadow = !drawable.hud && drawable.receiveShadow
      obj.renderOrder = renderOrder
      if (obj instanceof THREE.Mesh && unlit.size > 0) setMaterials(obj, (mat) => this.#lit.get(mat) ?? mat)
      const mats = tintChanged || opacityChanged ? (Array.isArray(obj.material) ? obj.material : [obj.material]) : []
      for (const mat of mats) {
        if (!mat) continue
        if (opacityChanged) {
          let base = this.#modelOpacity.get(mat)
          if (base === undefined) {
            base = { opacity: mat.opacity, transparent: mat.transparent }
            this.#modelOpacity.set(mat, base)
          }
          mat.transparent = base.transparent || drawable.opacity < 1
          mat.opacity = base.opacity * drawable.opacity
          mat.needsUpdate = true
        }
        if (tintColor !== undefined && 'color' in mat && mat.color instanceof THREE.Color) {
          let base = this.#modelColors.get(mat)
          if (base === undefined) {
            base = mat.color.clone()
            this.#modelColors.set(mat, base)
          }
          mat.color.copy(base).multiply(tintColor)
        }
      }
      if (obj instanceof THREE.Mesh && drawable.hud) setMaterials(obj, (mat) => this.#unlitMaterial(mat, unlit))
    })

    // Deterministic skeletal / node animation pose from engine animTime.
    if (drawable.animation === '' || inst.clips.length === 0) {
      if (inst.activeClip !== -1) {
        inst.mixer.stopAllAction()
        inst.activeClip = -1
      }
      return
    }
    let clipIndex = inst.clips.findIndex((c) => c.name === drawable.animation)
    if (clipIndex === -1 && /^(?:0|[1-9]\d*)$/.test(drawable.animation)) {
      const idx = Number(drawable.animation)
      if (idx >= 0 && idx < inst.clips.length) clipIndex = idx
    }
    if (clipIndex === -1) return
    const clip = inst.clips[clipIndex]
    let action = inst.actions.get(clipIndex)
    if (action === undefined) {
      action = inst.mixer.clipAction(clip)
      inst.actions.set(clipIndex, action)
    }
    if (inst.activeClip !== clipIndex) {
      inst.mixer.stopAllAction()
      action.play()
      inst.activeClip = clipIndex
    }
    action.setLoop(drawable.animLoop ? THREE.LoopRepeat : THREE.LoopOnce, drawable.animLoop ? Number.POSITIVE_INFINITY : 1)
    action.clampWhenFinished = !drawable.animLoop
    const duration = clip.duration
    const t = duration <= 0 ? 0 : drawable.animLoop ? ((drawable.animTime % duration) + duration) % duration : Math.max(0, Math.min(duration, drawable.animTime))
    action.time = t
    inst.mixer.update(0)
  }

  // The HUD has no lights, so its models show their own colors, as its solid shapes do.
  #unlitMaterial(mat: THREE.Material, unlit: ModelInstance['unlit']): THREE.Material {
    if (!(mat instanceof THREE.MeshStandardMaterial)) return mat
    let flat = unlit.get(mat)
    if (flat === undefined) {
      flat = new THREE.MeshBasicMaterial({
        color: mat.color.clone(),
        map: mat.map,
        opacity: mat.opacity,
        transparent: mat.transparent,
        alphaTest: mat.alphaTest,
        side: mat.side,
        vertexColors: mat.vertexColors,
        wireframe: mat.wireframe,
      })
      unlit.set(mat, flat)
      this.#lit.set(flat, mat)
    } else {
      flat.color.copy(mat.color)
      flat.opacity = mat.opacity
      if (flat.transparent !== mat.transparent) {
        flat.transparent = mat.transparent
        flat.needsUpdate = true
      }
    }
    return flat
  }

  #material(mesh: EntityMesh, drawable: Exclude<Drawable, { kind: 'model' }>): THREE.MeshBasicMaterial | THREE.MeshStandardMaterial {
    const made = this.#materials.get(mesh)
    if (made === undefined) throw new Error(`the page made no material for ${mesh.name}`)
    // On the screen nothing lights a solid, so there it shows its color as a flat shape does.
    if (drawable.hud || drawable.kind !== 'shape' || !GEOMETRY[drawable.shape].solid) return made.flat
    return (made.solid ??= new THREE.MeshStandardMaterial({ roughness: 0.75 }))
  }

  #image(name: string): THREE.Texture {
    const texture = this.#images.get(name)
    if (texture === undefined) throw new Error(`the page has no image ${name}; save a file of that name next to game.ts`)
    return texture
  }

  #texture(material: THREE.MeshBasicMaterial | THREE.MeshStandardMaterial, texture: THREE.Texture | null, alphaTest: number): void {
    if (material.map === texture && material.alphaTest === alphaTest) return
    if (material.map !== texture) material.needsUpdate = true
    material.map = texture
    material.alphaTest = alphaTest
  }

  #label(name: string, text: string): Label | undefined {
    if (text === '') return undefined
    const cached = this.#labels.get(name)
    if (cached?.text === text) return cached
    const columns = text.length * FONT_ADVANCE - 1
    const limit = this.#renderer.capabilities.maxTextureSize
    // A label wider than a texture can be goes into rows of one texture, which its own geometry puts side by side; rows of at most 1024 pixels keep the font's pixels in place.
    const tile = columns <= limit ? columns : Math.max(1, Math.floor(Math.min(limit, 1024) / FONT_ADVANCE)) * FONT_ADVANCE
    const rows = Math.ceil(columns / tile)
    const canvas = document.createElement('canvas')
    canvas.width = tile
    canvas.height = rows * FONT_ROWS
    const context = canvas.getContext('2d')
    if (!context) throw new Error('this browser has no 2D canvas for text')
    context.fillStyle = '#ffffff'
    for (const [index, char] of [...text].entries()) {
      const part = Math.floor((index * FONT_ADVANCE) / tile)
      const left = index * FONT_ADVANCE - part * tile
      for (const [row, pixels] of (glyph(char) ?? []).entries()) {
        for (const [column, pixel] of [...pixels].entries()) if (pixel === '#') context.fillRect(left + column, part * FONT_ROWS + row, 1, 1)
      }
    }
    const texture = new THREE.CanvasTexture(canvas)
    texture.magFilter = THREE.NearestFilter
    texture.minFilter = THREE.NearestFilter
    texture.generateMipmaps = false
    texture.colorSpace = THREE.SRGBColorSpace
    cached?.texture.dispose()
    cached?.geometry?.dispose()
    const geometry = rows === 1 ? undefined : tiledLabel(columns, tile, rows)
    const label = { text, texture, columns, geometry }
    this.#labels.set(name, label)
    return label
  }
}

function tiledLabel(columns: number, tile: number, rows: number): THREE.BufferGeometry {
  const positions: number[] = []
  const uvs: number[] = []
  const indices: number[] = []
  // Small quads keep the font's pixels in place; one quad thousands of units wide shifts them.
  const piece = Math.min(tile, 1024)
  for (let start = 0; start < columns; ) {
    const part = Math.floor(start / tile)
    const end = Math.min(columns, start + piece, (part + 1) * tile)
    const left = start / columns - 0.5
    const right = end / columns - 0.5
    const u0 = (start - part * tile) / tile
    const u1 = (end - part * tile) / tile
    const top = 1 - part / rows
    const bottom = 1 - (part + 1) / rows
    positions.push(left, 0.5, 0, left, -0.5, 0, right, -0.5, 0, right, 0.5, 0)
    uvs.push(u0, top, u0, bottom, u1, bottom, u1, top)
    const at = positions.length / 3 - 4
    indices.push(at, at + 1, at + 2, at, at + 2, at + 3)
    start = end
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2))
  geometry.setIndex(indices)
  return geometry
}

function setMaterials(mesh: THREE.Mesh, change: (material: THREE.Material) => THREE.Material): void {
  const current = mesh.material
  if (Array.isArray(current)) {
    const next = current.map(change)
    if (next.some((material, i) => material !== current[i])) mesh.material = next
  } else if (current) {
    const next = change(current)
    if (next !== current) mesh.material = next
  }
}

function makeFog(fog: Fog, background: string): THREE.Fog | THREE.FogExp2 {
  const color = new THREE.Color(fog.color ?? background)
  return fog.kind === 'exp2' ? new THREE.FogExp2(color, fog.density) : new THREE.Fog(color, fog.near, fog.far)
}

function isSolid(drawable: Drawable): boolean {
  return !drawable.hud && (drawable.kind === 'model' || (drawable.kind === 'shape' && GEOMETRY[drawable.shape].solid))
}

function isLevel({ angle, yaw, pitch }: { readonly angle: number; readonly yaw: number; readonly pitch: number }): boolean {
  return angle === 0 && yaw === 0 && pitch === 0
}

function turn(object: THREE.Object3D, { x, y, z, angle, yaw, pitch }: Pick<Eye, 'x' | 'y' | 'z' | 'angle' | 'yaw' | 'pitch'>): void {
  object.position.set(x, y, z)
  object.rotation.set(pitch, yaw, angle, 'YXZ')
}

// Within each scene, flat and faded shapes share their declared slots from far to near, so view.ts can still put a mesh between two of them.
function paintOrders(drawables: readonly Drawable[], camera: ViewCamera): Map<Drawable, number> {
  const [, , , , , , , , bx, by, bz] = camera.matrixWorld.elements
  const orders = new Map<Drawable, number>()
  for (const hud of [false, true]) {
    const painted = drawables.filter((item) => item.hud === hud && (!isSolid(item) || item.opacity < 1))
    // Rounding errors in a turned camera's axes shouldn't reorder entities on one plane.
    const depth = ({ x, y, z }: Drawable) => hud ? z : Math.round((bx * x + by * y + bz * z) * 1e6)
    const sorted = painted.toSorted((a, b) => depth(a) - depth(b))
    for (const [i, item] of sorted.entries()) orders.set(item, painted[i].order)
  }
  return orders
}

// A faded solid is painted among the flat entities, so it no longer hides what's behind it.
function fade(material: THREE.MeshStandardMaterial, faded: boolean): void {
  if (material.depthWrite === !faded) return
  material.depthWrite = !faded
  material.blending = faded ? THREE.CustomBlending : THREE.NormalBlending
  material.needsUpdate = true
}

function sun(): THREE.DirectionalLight {
  const light = new THREE.DirectionalLight()
  light.castShadow = true
  light.shadow.mapSize.set(SHADOW_PIXELS, SHADOW_PIXELS)
  light.shadow.bias = -0.0005
  light.shadow.normalBias = 0.02
  return light
}

// A sun shines the way it faces, from no place in particular, and casts shadows within range of what the camera looks at.
function aimSun(light: THREE.DirectionalLight, { angle, yaw, pitch, range }: Light, camera: ViewCamera): void {
  const facing = new THREE.Vector3()
  camera.getWorldDirection(facing)
  // An orthographic camera's place along its line of sight changes nothing on the screen, so the point on that line nearest the world's center stands for it.
  const ahead = camera instanceof THREE.PerspectiveCamera ? range * 0.6 : -camera.position.dot(facing)
  const center = camera.position.clone().addScaledVector(facing, ahead)
  const turned = new THREE.Quaternion().setFromEuler(new THREE.Euler(pitch, yaw, angle, 'YXZ'))
  // Moving by whole pixels of the shadow map keeps the shadows' edges still as the camera moves.
  const pixel = (2 * range) / SHADOW_PIXELS
  center.applyQuaternion(turned.clone().invert())
  center.set(Math.round(center.x / pixel) * pixel, Math.round(center.y / pixel) * pixel, center.z)
  center.applyQuaternion(turned)
  light.target.position.copy(center)
  light.position.set(0, 0, 2 * range).applyQuaternion(turned).add(center)
  const { camera: box } = light.shadow
  if (box.right === range && box.far === 4 * range) return
  Object.assign(box, { left: -range, right: range, top: range, bottom: -range, near: 0, far: 4 * range })
  box.updateProjectionMatrix()
}

export function parseView(value: unknown): ViewModule {
  if (typeof value !== 'object' || value === null) return {}
  const init = 'init' in value ? value.init : undefined
  const draw = 'draw' in value ? value.draw : undefined
  if (init !== undefined && typeof init !== 'function') throw new Error('view.ts: init must be a function')
  if (draw !== undefined && typeof draw !== 'function') throw new Error('view.ts: draw must be a function')
  return {
    init: init === undefined ? undefined : (setup) => void Reflect.apply(init, undefined, [setup]),
    draw: draw === undefined ? undefined : (frame) => void Reflect.apply(draw, undefined, [frame]),
  }
}

function custom(what: string, run: () => void): void {
  try {
    run()
  } catch (error) {
    throw new Error(`view.ts: ${error instanceof Error ? error.message : String(error)} (in ${what})`, { cause: error })
  }
}
