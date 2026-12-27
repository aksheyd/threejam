// Built-in entity fields, their defaults, and validation of changes to them.
import { imageProblem, modelProblem, type Images } from './assets.ts'
import { isColor } from './colors.ts'
import { GameError, show } from './errors.ts'
import { undrawable } from './font.ts'
import { findAnimation } from './glb.ts'
import type { Align, CameraFields, ColliderKind, EngineFields, Entity, Eye, Lens, LightFields, LightKind, Point3, RigidbodyKind, Shape } from './types.ts'
import { isPlain, finite, positive, type Fields, type Schema } from './entity-data.ts'

export type Kind = 'shape' | 'text' | 'camera' | 'light' | 'model' | 'data'

type Engine = EngineFields & CameraFields & LightFields

export type EngineField = keyof Engine

const PLACE = ['x', 'y', 'z', 'angle', 'yaw', 'pitch', 'visible'] as const

export const FIELDS_OF: Readonly<Record<Kind, ReadonlySet<EngineField>>> = {
  shape: new Set([...PLACE, 'w', 'h', 'd', 'shape', 'color', 'opacity', 'image', 'roughness', 'metalness', 'emissive', 'emissiveIntensity', 'wireframe', 'castShadow', 'receiveShadow', 'hud']),
  text: new Set([...PLACE, 'text', 'size', 'align', 'color', 'opacity', 'hud']),
  camera: new Set([...PLACE, 'lens', 'fov', 'zoom', 'near', 'far']),
  light: new Set([...PLACE, 'light', 'color', 'power', 'range', 'cone']),
  model: new Set([...PLACE, 'model', 'w', 'h', 'd', 'color', 'opacity', 'animation', 'animSpeed', 'animLoop', 'animTime', 'castShadow', 'receiveShadow', 'hud']),
  data: new Set([...PLACE, 'hud']),
}

export const PHYSICS_FIELDS: ReadonlySet<EngineField> = new Set([
  'rigidbody',
  'collider',
  'trigger',
  'colliderSize',
  'colliderOffset',
  'layer',
  'mask',
  'vx',
  'vy',
  'vz',
  'vYaw',
  'vPitch',
  'vAngle',
  'mass',
  'bounce',
  'friction',
  'linearDrag',
  'angularDrag',
  'gravityScale',
  'lockPositionX',
  'lockPositionY',
  'lockPositionZ',
  'lockRotation',
  'lockRotationX',
  'lockRotationY',
  'lockRotationZ',
  'grounded',
  'groundedOn',
])

const ENGINE_FIELDS: ReadonlySet<EngineField> = new Set(Object.values(FIELDS_OF).flatMap((fields) => [...fields]))

// Words a game may well want for fields of its own, so only specific entity kinds give them a meaning.
const OWN_FIELDS: ReadonlySet<string> = new Set<EngineField>([
  'fov',
  'zoom',
  'near',
  'far',
  'power',
  'range',
  'cone',
  'roughness',
  'metalness',
  'emissive',
  'emissiveIntensity',
  'wireframe',
  'castShadow',
  'receiveShadow',
  'animation',
  'animSpeed',
  'animLoop',
  'animTime',
])

export const KIND_NOTE: Readonly<Record<Kind, string>> = {
  shape: 'is a shape',
  text: 'is text',
  camera: 'is a camera',
  light: 'is a light',
  model: 'is a model',
  data: 'has no shape, text, or model',
}

const SHAPES: Readonly<Record<Shape, true>> = { square: true, circle: true, triangle: true, box: true, sphere: true, cylinder: true, cone: true }

const RIGIDBODIES: Readonly<Record<RigidbodyKind, true>> = { none: true, dynamic: true, kinematic: true, static: true }

const COLLIDERS: Readonly<Record<ColliderKind, true>> = { none: true, box: true, sphere: true, capsule: true, cylinder: true }

// What state shows for every entity drawn or holding parts, whatever it declares.
export const PLACED = ['x', 'y', 'visible'] as const

export const SHAPE_FIELDS = ['w', 'h', 'd', 'shape', 'color', 'opacity', 'image']

const ZERO3: Point3 = Object.freeze({ x: 0, y: 0, z: 0 })

export const DEFAULTS: Readonly<Engine> = {
  x: 0,
  y: 0,
  z: 0,
  angle: 0,
  yaw: 0,
  pitch: 0,
  visible: true,
  w: 1,
  h: 1,
  d: 1,
  shape: 'square',
  color: '#ffffff',
  opacity: 1,
  image: '',
  roughness: 0.75,
  metalness: 0,
  emissive: '#000000',
  emissiveIntensity: 1,
  wireframe: false,
  castShadow: true,
  receiveShadow: true,
  text: '',
  size: 0.14,
  align: 'center',
  model: '',
  animation: '',
  animSpeed: 1,
  animLoop: true,
  animTime: 0,
  hud: false,
  lens: 'orthographic',
  fov: 1,
  zoom: 1,
  near: 0.05,
  far: 1000,
  light: 'sun',
  power: 1,
  range: 10,
  cone: 0.6,
  rigidbody: 'none',
  collider: 'none',
  trigger: false,
  colliderSize: null,
  colliderOffset: ZERO3,
  layer: 1,
  mask: 0xffffffff,
  vx: 0,
  vy: 0,
  vz: 0,
  vYaw: 0,
  vPitch: 0,
  vAngle: 0,
  mass: 1,
  bounce: 0,
  friction: 0.5,
  linearDrag: 0,
  angularDrag: 0.05,
  gravityScale: 1,
  lockPositionX: false,
  lockPositionY: false,
  lockPositionZ: false,
  lockRotation: false,
  lockRotationX: false,
  lockRotationY: false,
  lockRotationZ: false,
  grounded: false,
  groundedOn: '',
}

// The camera of a game that declares none, or hides every one it has: flat, showing x from -2 to 2 and y from -1.5 to 1.5.
export const DEFAULT_EYE: Eye = { name: '', x: 0, y: 0, z: 0, angle: 0, yaw: 0, pitch: 0, lens: 'orthographic', fov: DEFAULTS.fov, zoom: DEFAULTS.zoom, near: -1000, far: 1000 }

export interface Base {
  readonly name: string
  readonly kind: Kind
  readonly hasPhysics: boolean
  // A part's entity, which it draws relative to.
  readonly owner: Base | undefined
  readonly order: number
  readonly engine: Engine
  readonly custom: Fields
  readonly declared: readonly string[]
  readonly initial: Readonly<Fields>
  readonly schemas: ReadonlyMap<string, Schema>
  // The files in the game's folder, when the game came from one, and the game's sprites, which image may name.
  readonly images: Images
  readonly gate: Gate
  readonly anim: { explicitTime: boolean }
  // How many times spawn has reset it, so physics can drop what it kept for the last life.
  readonly spawns: { count: number }
}

// Open only while start, update, or --set runs, so code that runs between ticks, like a promise's callback, can't change the game.
export interface Gate {
  open: boolean
}

export interface Stored extends Base {
  readonly parts: readonly Stored[] | undefined
  readonly live: Entity
  readonly frozen: Entity
  // The values spawn puts back, which settle records once --set has applied and before start runs.
  readonly starting: { readonly engine: Engine; readonly custom: Fields }
}

export function defaultColliderFor(kind: Kind, shape: Shape): ColliderKind {
  if (kind === 'shape') {
    if (shape === 'sphere') return 'sphere'
    if (shape === 'cylinder') return 'cylinder'
  }
  return 'box'
}

export function hasEngineField(entity: Base, field: EngineField): boolean {
  return FIELDS_OF[entity.kind].has(field) || (entity.hasPhysics && PHYSICS_FIELDS.has(field))
}

function point3Value(where: string, field: string, value: unknown, positiveOnly: boolean): Point3 {
  if (!isPlain(value) || typeof value.x !== 'number' || !Number.isFinite(value.x) || typeof value.y !== 'number' || !Number.isFinite(value.y) || typeof value.z !== 'number' || !Number.isFinite(value.z)) {
    throw new GameError(`${where}: ${field} must be { x, y, z } of finite numbers, got ${show(value)}`)
  }
  if (positiveOnly && (value.x <= 0 || value.y <= 0 || value.z <= 0)) {
    throw new GameError(`${where}: ${field} dimensions must be greater than 0, got ${show(value)}`)
  }
  return Object.freeze({ x: value.x, y: value.y, z: value.z })
}

function checkAnimation(entity: Base, model: string, animation: string): void {
  if (model === '' || animation === '') return
  const info = entity.images.models?.[model]
  if (info === undefined) return
  if (findAnimation(info, animation) === undefined) {
    const names = info.animations.map((a) => show(a.name))
    const detail = names.length === 0 ? 'which has no animations' : `which has ${names.join(', ')}`
    throw new GameError(`entity "${entity.name}": no animation ${show(animation)} in model ${show(model)}, ${detail}`)
  }
}

export function setEngine(entity: Base, field: EngineField, value: unknown): void {
  const where = `entity "${entity.name}"`
  if (!hasEngineField(entity, field)) throw new GameError(`${where} ${KIND_NOTE[entity.kind]}, so it can't have ${field}`)
  const fields = entity.engine
  switch (field) {
    case 'x':
    case 'y':
    case 'z':
    case 'angle':
    case 'yaw':
    case 'pitch':
    case 'vx':
    case 'vy':
    case 'vz':
    case 'vYaw':
    case 'vPitch':
    case 'vAngle':
    case 'gravityScale':
    case 'animSpeed':
      fields[field] = finite(where, field, value)
      return
    case 'animTime':
      fields.animTime = finite(where, field, value)
      entity.anim.explicitTime = true
      return
    case 'w':
    case 'h':
    case 'd':
    case 'size':
    case 'zoom':
    case 'range':
    case 'mass':
    case 'far':
      fields[field] = positive(where, field, value)
      return
    case 'near': {
      const near = finite(where, field, value)
      if (fields.lens === 'perspective' && near <= 0) throw new GameError(`${where}: near must be greater than 0 for a perspective camera, got ${show(value)}`)
      fields.near = near
      return
    }
    case 'cone': {
      const cone = finite(where, field, value)
      if (cone <= 0 || cone >= Math.PI / 2) throw new GameError(`${where}: cone must be between 0 and pi/2, since it's in radians, got ${show(value)}`)
      fields.cone = cone
      return
    }
    case 'opacity':
    case 'roughness':
    case 'metalness':
    case 'bounce': {
      const ratio = finite(where, field, value)
      if (ratio < 0 || ratio > 1) throw new GameError(`${where}: ${field} must be from 0 to 1, got ${show(value)}`)
      fields[field] = ratio
      return
    }
    case 'emissiveIntensity':
    case 'friction':
    case 'linearDrag':
    case 'angularDrag':
    case 'power': {
      const nonNeg = finite(where, field, value)
      if (nonNeg < 0) throw new GameError(`${where}: ${field} must be 0 or more, got ${show(value)}`)
      fields[field] = nonNeg
      return
    }
    case 'layer':
    case 'mask': {
      const bits = finite(where, field, value)
      if (!Number.isInteger(bits) || bits < 0 || bits > 0xffffffff) throw new GameError(`${where}: ${field} must be a 32-bit unsigned integer, got ${show(value)}`)
      fields[field] = bits >>> 0
      return
    }
    case 'fov': {
      const fov = finite(where, field, value)
      if (fov <= 0 || fov >= Math.PI) throw new GameError(`${where}: fov must be between 0 and pi, since it's in radians, got ${show(value)}`)
      fields.fov = fov
      return
    }
    case 'visible':
    case 'wireframe':
    case 'castShadow':
    case 'receiveShadow':
    case 'animLoop':
    case 'trigger':
    case 'lockPositionX':
    case 'lockPositionY':
    case 'lockPositionZ':
    case 'lockRotation':
    case 'lockRotationX':
    case 'lockRotationY':
    case 'lockRotationZ':
      if (typeof value !== 'boolean') throw new GameError(`${where}: ${field} must be true or false, got ${show(value)}`)
      fields[field] = value
      return
    case 'hud':
      if (entity.owner !== undefined) throw new GameError(`${where}: a part is on the screen or in the world with its entity, so set hud on "${entity.owner.name}"`)
      if (typeof value !== 'boolean') throw new GameError(`${where}: hud must be true or false, got ${show(value)}`)
      fields.hud = value
      return
    case 'grounded':
    case 'groundedOn':
      throw new GameError(`${where}: ${field} is updated by the physics engine and cannot be assigned`)
    case 'lens':
      if (!isLens(value)) throw new GameError(`${where}: lens must be "orthographic" or "perspective", got ${show(value)}`)
      if (value === 'perspective' && fields.near <= 0) throw new GameError(`${where}: near must be greater than 0 for a perspective camera, got ${show(fields.near)}`)
      fields.lens = value
      return
    case 'light':
      if (!isLight(value)) throw new GameError(`${where}: light must be "sun", "point", "spot", or "ambient", got ${show(value)}`)
      fields.light = value
      return
    case 'shape':
      if (!isShape(value)) throw new GameError(`${where}: shape must be "square", "circle", "triangle", "box", "sphere", "cylinder", or "cone", got ${show(value)}`)
      fields.shape = value
      return
    case 'rigidbody':
      if (!isRigidbody(value)) throw new GameError(`${where}: rigidbody must be "none", "dynamic", "kinematic", or "static", got ${show(value)}`)
      fields.rigidbody = value
      return
    case 'collider':
      if (!isCollider(value)) throw new GameError(`${where}: collider must be "none", "box", "sphere", "capsule", or "cylinder", got ${show(value)}`)
      fields.collider = value
      return
    case 'colliderSize':
      fields.colliderSize = value === null ? null : point3Value(where, 'colliderSize', value, true)
      return
    case 'colliderOffset':
      fields.colliderOffset = point3Value(where, 'colliderOffset', value, false)
      return
    case 'align':
      if (!isAlign(value)) throw new GameError(`${where}: align must be "left", "center", or "right", got ${show(value)}`)
      fields.align = value
      return
    case 'color':
    case 'emissive':
      if (typeof value !== 'string' || !isColor(value)) {
        throw new GameError(`${where}: ${field} must be a CSS color like "#ff8800" or "orange", got ${show(value)}`)
      }
      fields[field] = value
      return
    case 'image': {
      if (typeof value !== 'string') throw new GameError(`${where}: image must be the name of an image file, like "rock.png", or of a sprite, like "rock", or "" for none, got ${show(value)}`)
      const problem = value === '' ? undefined : imageProblem(value, entity.images)
      if (problem !== undefined) throw new GameError(`${where}: ${problem}`)
      fields.image = value
      return
    }
    case 'model': {
      if (typeof value !== 'string') throw new GameError(`${where}: model must be the name of a GLB file, like "hero.glb", or "" for none, got ${show(value)}`)
      const problem = value === '' ? undefined : modelProblem(value, entity.images)
      if (problem !== undefined) throw new GameError(`${where}: ${problem}`)
      if (fields.animation !== '') checkAnimation(entity, value, fields.animation)
      fields.model = value
      return
    }
    case 'animation': {
      if (typeof value !== 'string') throw new GameError(`${where}: animation must be an animation name or index string, or "" for none, got ${show(value)}`)
      checkAnimation(entity, fields.model, value)
      if (value !== fields.animation && !entity.anim.explicitTime) fields.animTime = 0
      fields.animation = value
      return
    }
    case 'text': {
      if (typeof value !== 'string') throw new GameError(`${where}: text must be a string, got ${show(value)}; use String() or a template string`)
      const missing = undrawable(value)
      if (missing !== undefined) {
        throw new GameError(`${where}: text can't draw ${JSON.stringify(missing)}; the font has A-Z, 0-9, space, and . , : ; ! ? - + / ( ) % ' "`)
      }
      fields.text = value
      return
    }
    default: {
      const _exhaustive: never = field
      return _exhaustive
    }
  }
}

// For each kind, with and without physics: 1 for a field the entity has, 2 for an engine field it lacks.
const FIELD_LOOKUP = {
  shape: [fieldTable('shape', false), fieldTable('shape', true)],
  text: [fieldTable('text', false), fieldTable('text', true)],
  camera: [fieldTable('camera', false), fieldTable('camera', true)],
  light: [fieldTable('light', false), fieldTable('light', true)],
  model: [fieldTable('model', false), fieldTable('model', true)],
  data: [fieldTable('data', false), fieldTable('data', true)],
} as const

function fieldTable(kind: Kind, physics: boolean): Readonly<Record<string, number>> {
  const lookup: Record<string, number> = Object.create(null)
  for (const field of ENGINE_FIELDS) {
    if (FIELDS_OF[kind].has(field)) lookup[field] = 1
    else if (!OWN_FIELDS.has(field)) lookup[field] = 2
  }
  if (physics) for (const field of PHYSICS_FIELDS) lookup[field] = 1
  return lookup
}

export function fieldLookup(entity: Base): Readonly<Record<string, number>> {
  return FIELD_LOOKUP[entity.kind][entity.hasPhysics ? 1 : 0]
}

export function isEngineField(entity: Base, field: string): field is EngineField {
  return fieldLookup(entity)[field] !== undefined
}

function isShape(value: unknown): value is Shape {
  return typeof value === 'string' && Object.hasOwn(SHAPES, value)
}

function isLens(value: unknown): value is Lens {
  return value === 'orthographic' || value === 'perspective'
}

function isLight(value: unknown): value is LightKind {
  return value === 'sun' || value === 'point' || value === 'spot' || value === 'ambient'
}

function isRigidbody(value: unknown): value is RigidbodyKind {
  return typeof value === 'string' && Object.hasOwn(RIGIDBODIES, value)
}

function isCollider(value: unknown): value is ColliderKind {
  return typeof value === 'string' && Object.hasOwn(COLLIDERS, value)
}

function isAlign(value: unknown): value is Align {
  return value === 'left' || value === 'center' || value === 'right'
}
