import * as THREE from 'three'
import { FONT_ADVANCE, FONT_ROWS, glyph } from '../font.ts'
import type { Drawable, Entities, EntitiesOf, Eye, Game, Light, ReadonlyDeep, Shape, World } from '../types.ts'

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
  { name: '', light: 'ambient', color: '#ffffff', power: 0.45, range: 10, x: 0, y: 0, z: 0, angle: 0, yaw: 0, pitch: 0 },
  { name: '', light: 'sun', color: '#ffffff', power: 0.75, range: 10, x: 0, y: 0, z: 0, angle: 0, yaw: -0.5, pitch: -0.9 },
]

interface Materials {
  readonly flat: THREE.MeshBasicMaterial
  solid: THREE.MeshStandardMaterial | undefined
}

interface Label {
  readonly text: string
  readonly texture: THREE.CanvasTexture
  readonly columns: number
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
  #lights: THREE.Light[] = []
  #kinds = ''
  readonly #objects = new Map<string, EntityMesh>()
  readonly #labels = new Map<string, Label>()
  readonly #images: ReadonlyMap<string, THREE.Texture>
  readonly #custom: ViewModule
  #started = false

  constructor({ canvas, game, custom, images }: { canvas: HTMLCanvasElement; game: Game; custom: ViewModule; images: ReadonlyMap<string, THREE.Texture> }) {
    this.#renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true })
    this.#scene.background = new THREE.Color(game.background ?? '#08080d')
    this.#images = images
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
      const mesh = this.#objects.get(drawable.name) ?? this.#create(drawable)
      this.#place(mesh, drawable, { eye, solids })
      mesh.renderOrder = orders.get(drawable) ?? SOLID_ORDER
    }
    const setup: ViewSetup = { THREE, scene: this.#scene, hud: this.#hud, camera, renderer: this.#renderer, objects: this.#objects, world }
    if (!this.#started) {
      this.#started = true
      custom('init', () => this.#custom.init?.(setup))
    }
    custom(`draw at tick ${tick}`, () => this.#custom.draw?.({ ...setup, tick }))
    this.#renderer.render(this.#scene, camera)
    if (this.#hud.children.length === 0) return
    this.#renderer.autoClear = false
    this.#renderer.clearDepth()
    this.#renderer.render(this.#hud, this.#hudCamera)
    this.#renderer.autoClear = true
  }

  #aim(eye: Eye): ViewCamera {
    const camera = eye.lens === 'perspective' ? this.#perspective : this.#orthographic
    if (camera instanceof THREE.PerspectiveCamera) camera.fov = THREE.MathUtils.radToDeg(eye.fov)
    camera.zoom = eye.zoom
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
        if (made instanceof THREE.DirectionalLight) this.#scene.remove(made.target)
        made.dispose()
      }
      this.#kinds = kinds
      this.#lights = lights.map(({ light }) => {
        const made = light === 'sun' ? sun() : light === 'point' ? new THREE.PointLight() : new THREE.AmbientLight()
        this.#scene.add(made)
        if (made instanceof THREE.DirectionalLight) this.#scene.add(made.target)
        return made
      })
      if (lights.some(({ light }) => light === 'sun')) this.#renderer.shadowMap.enabled = true
    }
    for (const [i, light] of lights.entries()) {
      const made = this.#lights[i]
      made.color.set(light.color)
      made.intensity = light.power * FULL
      if (made instanceof THREE.PointLight) {
        made.position.set(light.x, light.y, light.z)
        made.distance = light.range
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

  #place(mesh: EntityMesh, drawable: Drawable, { eye, solids }: { eye: Eye; solids: boolean }): void {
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
        mesh.receiveShadow = solid
        mesh.castShadow = solid && drawable.opacity === 1
        if (material instanceof THREE.MeshStandardMaterial) fade(material, drawable.opacity < 1)
        else material.depthTest = solids
        this.#texture(material, drawable.image === '' ? null : this.#image(drawable.image), solid && drawable.image !== '' ? 0.5 : 0)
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
        mesh.geometry = GEOMETRY.square.geometry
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
        this.#texture(material, label.texture, 0.5)
        return
      }
      default: {
        const _exhaustive: never = drawable
        void _exhaustive
      }
    }
  }

  #material(mesh: EntityMesh, drawable: Drawable): THREE.MeshBasicMaterial | THREE.MeshStandardMaterial {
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
    material.map = texture
    material.alphaTest = alphaTest
    material.needsUpdate = true
  }

  #label(name: string, text: string): Label | undefined {
    if (text === '') return undefined
    const cached = this.#labels.get(name)
    if (cached?.text === text) return cached
    const columns = text.length * FONT_ADVANCE - 1
    const canvas = document.createElement('canvas')
    canvas.width = columns
    canvas.height = FONT_ROWS
    const context = canvas.getContext('2d')
    if (!context) throw new Error('this browser has no 2D canvas for text')
    context.fillStyle = '#ffffff'
    for (const [index, char] of [...text].entries()) {
      for (const [row, pixels] of (glyph(char) ?? []).entries()) {
        for (const [column, pixel] of [...pixels].entries()) if (pixel === '#') context.fillRect(index * FONT_ADVANCE + column, row, 1, 1)
      }
    }
    const texture = new THREE.CanvasTexture(canvas)
    texture.magFilter = THREE.NearestFilter
    texture.minFilter = THREE.NearestFilter
    texture.generateMipmaps = false
    texture.colorSpace = THREE.SRGBColorSpace
    cached?.texture.dispose()
    const label = { text, texture, columns }
    this.#labels.set(name, label)
    return label
  }
}

function isSolid(drawable: Drawable): boolean {
  return drawable.kind === 'shape' && !drawable.hud && GEOMETRY[drawable.shape].solid
}

function isLevel({ angle, yaw, pitch }: { readonly angle: number; readonly yaw: number; readonly pitch: number }): boolean {
  return angle === 0 && yaw === 0 && pitch === 0
}

function turn(object: THREE.Object3D, { x, y, z, angle, yaw, pitch }: Pick<Eye, 'x' | 'y' | 'z' | 'angle' | 'yaw' | 'pitch'>): void {
  object.position.set(x, y, z)
  object.rotation.set(pitch, yaw, angle, 'YXZ')
}

// Flat and faded entities are painted from the farthest from the camera to the nearest, and in the order they're declared where they're equally far, so a flat game's draw in declared order. They share out the orders they were declared with, so a view.ts can put a mesh between two of them.
function paintOrders(drawables: readonly Drawable[], camera: ViewCamera): Map<Drawable, number> {
  const painted = drawables.filter((drawable) => !isSolid(drawable) || drawable.opacity < 1)
  const [, , , , , , , , bx, by, bz] = camera.matrixWorld.elements
  // Rounded, so rounding errors in a turned camera's axes don't reorder entities on one plane.
  const nearness = new Map(painted.map((drawable) => {
    const { x, y, z, hud } = drawable
    return [drawable, hud ? z : Math.round((bx * x + by * y + bz * z) * 1e6)]
  }))
  const sorted = painted.toSorted((a, b) => (nearness.get(a) ?? 0) - (nearness.get(b) ?? 0) || a.order - b.order)
  const orders = painted.map(({ order }) => order)
  return new Map(sorted.map((drawable, i) => [drawable, orders[i]]))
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
  if (box.right === range) return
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
