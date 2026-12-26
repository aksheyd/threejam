import { imageProblem, modelProblem, type Images } from './assets.ts'
import { isColor } from './colors.ts'
import { GameError, show } from './errors.ts'
import { undrawable } from './font.ts'
import { clonePlain } from './guard.ts'
import { findAnimation } from './glb.ts'
import { attach } from './space.ts'
import {
  CHOICE,
  GROUP,
  LIST,
  MAYBE,
  isChoice,
  isGroup,
  isList,
  isMaybe,
  type Align,
  type CameraFields,
  type Choice,
  type ColliderKind,
  type Common,
  type Drawable,
  type EngineFields,
  type Entities,
  type Entity,
  type EntityState,
  type Eye,
  type Lens,
  type Light,
  type LightFields,
  type LightKind,
  type Point3,
  type ReadonlyDeep,
  type RigidbodyKind,
  type Shape,
  type Value,
  type World,
} from './types.ts'

export type Kind = 'shape' | 'text' | 'camera' | 'light' | 'model' | 'data'
type Fields = Record<string, Value>
type Engine = EngineFields & CameraFields & LightFields
type EngineField = keyof Engine

// What a value may hold. Fields declared with oneOf, listOf, or maybe have one; plain fields hold any data.
type Schema =
  | { readonly kind: 'any' }
  | { readonly kind: 'number' }
  | { readonly kind: 'string' }
  | { readonly kind: 'boolean' }
  | { readonly kind: 'choice'; readonly options: readonly string[] }
  | { readonly kind: 'tuple'; readonly items: readonly Schema[] }
  | { readonly kind: 'record'; readonly fields: ReadonlyMap<string, Schema> }
  | { readonly kind: 'list'; readonly item: Schema }
  | { readonly kind: 'maybe'; readonly value: Schema }

type Container = Extract<Schema, { readonly kind: 'any' | 'tuple' | 'record' | 'list' }>

const ANY: Container = { kind: 'any' }

const PLACE = ['x', 'y', 'z', 'angle', 'yaw', 'pitch', 'visible'] as const
const FIELDS_OF: Readonly<Record<Kind, ReadonlySet<EngineField>>> = {
  shape: new Set([...PLACE, 'w', 'h', 'd', 'shape', 'color', 'opacity', 'image', 'roughness', 'metalness', 'emissive', 'emissiveIntensity', 'wireframe', 'castShadow', 'receiveShadow', 'hud']),
  text: new Set([...PLACE, 'text', 'size', 'align', 'color', 'opacity', 'hud']),
  camera: new Set([...PLACE, 'lens', 'fov', 'zoom', 'near', 'far']),
  light: new Set([...PLACE, 'light', 'color', 'power', 'range', 'cone']),
  model: new Set([...PLACE, 'model', 'w', 'h', 'd', 'color', 'opacity', 'animation', 'animSpeed', 'animLoop', 'animTime', 'castShadow', 'receiveShadow', 'hud']),
  data: new Set([...PLACE, 'hud']),
}
const PHYSICS_FIELDS: ReadonlySet<EngineField> = new Set([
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
const ENGINE_FIELDS: ReadonlySet<string> = new Set(Object.values(FIELDS_OF).flatMap((fields) => [...fields]))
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
const KIND_NOTE: Readonly<Record<Kind, string>> = {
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
const PLACED = ['x', 'y', 'visible'] as const
const SHAPE_FIELDS = ['w', 'h', 'd', 'shape', 'color', 'opacity', 'image']
const ZERO3: Point3 = Object.freeze({ x: 0, y: 0, z: 0 })
const DEFAULTS: Readonly<Engine> = {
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
const DEFAULT_EYE: Eye = { name: '', x: 0, y: 0, z: 0, angle: 0, yaw: 0, pitch: 0, lens: 'orthographic', fov: DEFAULTS.fov, zoom: DEFAULTS.zoom, near: -1000, far: 1000 }
// Names that inspection, JSON, and promises probe; reading them must not throw.
const PROBED: ReadonlySet<string> = new Set(['toJSON', 'then', 'constructor', 'valueOf', 'toString', 'inspect', 'nodeType', 'asymmetricMatch'])

interface Base {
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
interface Gate {
  open: boolean
}

export interface Stored extends Base {
  readonly parts: readonly Stored[] | undefined
  readonly live: Entity
  readonly frozen: Entity
  // The values spawn puts back, which settle records once --set has applied and before start runs.
  readonly starting: { readonly engine: Engine; readonly custom: Fields }
}

// Each entity's proxies lead back to it, so spawn can reset the member it's handed.
const STORED = new WeakMap<object, Stored>()

export function storedOf(entity: object): Stored | undefined {
  return STORED.get(entity)
}

// Whether start, update, or --set is running, so the game may change.
export function isOpen(entity: Stored): boolean {
  return entity.gate.open
}

interface Parts {
  readonly all: readonly Stored[]
  readonly live: object
  readonly frozen: object
}

type Layout =
  | { readonly kind: 'one'; readonly entity: Stored }
  | { readonly kind: 'list'; readonly entities: readonly Stored[] }
  | { readonly kind: 'grid'; readonly rows: readonly (readonly Stored[])[] }

export interface Store<E extends Entities> {
  readonly all: readonly Stored[]
  readonly byName: ReadonlyMap<string, Stored>
  readonly live: World<E>
  readonly frozen: ReadonlyDeep<World<E>>
  // Runs change with the live world taking writes, which it refuses at any other time.
  edit<T>(change: () => T): T
}

export function createStore<E extends Entities>(entities: E, images: Images): Store<E> {
  const all: Stored[] = []
  const byName = new Map<string, Stored>()
  const gate: Gate = { open: false }
  const add = (name: string, init: unknown): Stored => {
    const entity = createEntity(name, all.length, init, { owner: undefined, images, gate })
    for (const added of [entity, ...(entity.parts ?? [])]) {
      if (byName.has(added.name)) throw new GameError(`two entities are named ${show(added.name)}; each entity needs its own name`)
    }
    all.push(entity, ...(entity.parts ?? []))
    byName.set(entity.name, entity)
    for (const part of entity.parts ?? []) byName.set(part.name, part)
    return entity
  }
  const layouts = new Map<string, Layout>()
  for (const [key, value] of Object.entries(entities)) {
    if (!isGroup(value)) layouts.set(key, { kind: 'one', entity: add(key, value) })
    else if (value[GROUP] === 'list') layouts.set(key, { kind: 'list', entities: value.members.map((init, i) => add(`${key}[${i}]`, init)) })
    else layouts.set(key, { kind: 'grid', rows: value.rows.map((row, r) => row.map((init, c) => add(`${key}[${r}][${c}]`, init))) })
  }
  const edit = <T>(change: () => T): T => {
    const was = gate.open
    gate.open = true
    try {
      return change()
    } finally {
      gate.open = was
    }
  }
  // Both worlds are built from these entities, so they have exactly the shape World<E> describes.
  return { all, byName, live: worldOf(layouts, (e) => e.live) as World<E>, frozen: worldOf(layouts, (e) => e.frozen) as ReadonlyDeep<World<E>>, edit }
}

// The entity each part's state belongs to, kept out of the printed state; other entities have names of their own, which may also contain ".parts".
const owners = new WeakMap<object, string | null>()

export function ownerOf(state: EntityState): string | null | undefined {
  return owners.get(state)
}

export function stateOf(entity: Stored): EntityState {
  const state: { name: string; [field: string]: Value } = { name: entity.name }
  if (entity.name.includes('.parts')) owners.set(state, entity.owner?.name ?? null)
  if (entity.kind !== 'data' || entity.parts !== undefined || entity.hasPhysics) for (const field of PLACED) state[field] = toValue(entity.engine[field])
  for (const field of entity.declared) if (!Object.hasOwn(state, field)) put(state, field, read(entity, field))
  for (const field of FIELDS_OF[entity.kind]) {
    if (!Object.hasOwn(state, field) && differs(field, entity.engine[field], DEFAULTS[field])) state[field] = toValue(entity.engine[field])
  }
  if (entity.hasPhysics) {
    for (const field of PHYSICS_FIELDS) {
      if (!Object.hasOwn(state, field) && differs(field, entity.engine[field], DEFAULTS[field])) state[field] = toValue(entity.engine[field])
    }
  }
  return state
}

function differs(field: EngineField, value: Value | Point3 | null, fallback: Value | Point3 | null): boolean {
  if (field === 'colliderSize' || field === 'colliderOffset') {
    if (value === null || fallback === null) return value !== fallback
    const a = value as Point3
    const b = fallback as Point3
    return a.x !== b.x || a.y !== b.y || a.z !== b.z
  }
  return value !== fallback
}

function toValue(value: Value | Point3 | null): Value {
  if (value !== null && typeof value === 'object' && 'x' in value && 'y' in value && 'z' in value) {
    return { x: value.x, y: value.y, z: value.z }
  }
  return value as Value
}

export function settle(all: readonly Stored[]): void {
  for (const entity of all) {
    Object.assign(entity.starting.engine, entity.engine)
    for (const [field, value] of Object.entries(entity.custom)) put(entity.starting.custom, field, copy(value))
  }
}

// A part sits at its offset turned as its entity is, using the portable sin and cos so every page places it where sim does.
export function drawableOf(entity: Stored): Drawable | undefined {
  const { name, order } = entity
  const { color, opacity, w, h, d, shape, image, roughness, metalness, emissive, emissiveIntensity, wireframe, castShadow, receiveShadow, text, size, align, model, animation, animSpeed, animLoop, animTime } = entity.engine
  const owner = entity.owner?.engine
  const { x, y, z, angle, yaw, pitch } = owner === undefined ? entity.engine : attach(owner, entity.engine)
  const visible = entity.engine.visible && (owner?.visible ?? true)
  const placed = { name, order, x, y, z, angle, yaw, pitch, hud: (owner ?? entity.engine).hud, visible, color, opacity }
  switch (entity.kind) {
    case 'shape':
      return { kind: 'shape', ...placed, w, h, d, shape, image, roughness, metalness, emissive, emissiveIntensity, wireframe, castShadow, receiveShadow }
    case 'text':
      return { kind: 'text', ...placed, text, size, align }
    case 'model':
      return { kind: 'model', ...placed, model, w, h, d, animation, animSpeed, animLoop, animTime, castShadow, receiveShadow }
    case 'camera':
    case 'light':
    case 'data':
      return undefined
    default: {
      const _exhaustive: never = entity.kind
      return _exhaustive
    }
  }
}

export function cameraOf(entity: Stored): Eye {
  const { x, y, z, angle, yaw, pitch, lens, fov, zoom, near, far } = entity.engine
  return { name: entity.name, x, y, z, angle, yaw, pitch, lens, fov, zoom, near: lens === 'orthographic' && near === 0.05 ? -1000 : near, far }
}

// The first visible camera draws the frame, so a game switches cameras with visible.
export function eyeOf(all: readonly Stored[]): Eye {
  const entity = all.find(({ kind, engine }) => kind === 'camera' && engine.visible)
  return entity === undefined ? DEFAULT_EYE : cameraOf(entity)
}

export function lightsOf(all: readonly Stored[]): Light[] {
  return all.flatMap(({ name, kind, engine }) => {
    if (kind !== 'light') return []
    const { x, y, z, angle, yaw, pitch, visible, light, color, power, range, cone } = engine
    return [{ name, x, y, z, angle, yaw, pitch, visible, light, color, power, range, cone }]
  })
}

// Resets the first hidden member of a group to its starting values, parts too, then applies fields and shows it.
export function spawn<T extends Common>(group: readonly T[], fields: Spawn<T> = {}): T | undefined {
  if (!Array.isArray(group)) throw new GameError(`spawn takes a group of entities, like world.bullets, got ${show(group)}`)
  if (!isPlain(fields)) throw new GameError(`spawn takes the fields to set as an object, like { x: 0, y: 1 }, got ${show(fields)}`)
  for (const member of group) {
    const stored = STORED.get(member)
    if (stored === undefined) throw new GameError(`spawn takes a group of entities, like world.bullets, but it holds ${show(member)}`)
    if (stored.engine.visible) continue
    if (stored.live !== member || !stored.gate.open) throw new GameError(`entity "${stored.name}" is read-only here; only start and update change the game`)
    const members = [stored, ...(stored.parts ?? [])]
    const changes = Object.entries(fields)
    const before = (changes.length === 0 ? [] : members).map((entity) => ({
      entity,
      engine: { ...entity.engine },
      custom: Object.entries(entity.custom),
      explicitTime: entity.anim.explicitTime,
    }))
    try {
      for (const entity of members) {
        Object.assign(entity.engine, entity.starting.engine)
        entity.anim.explicitTime = false
        for (const [field, value] of Object.entries(entity.starting.custom)) put(entity.custom, field, copy(value))
      }
      for (const [field, value] of changes) Reflect.set(member, field, value)
      member.visible = true
    } catch (error) {
      for (const saved of before) {
        Object.assign(saved.entity.engine, saved.engine)
        for (const [field, value] of saved.custom) put(saved.entity.custom, field, value)
        saved.entity.anim.explicitTime = saved.explicitTime
      }
      throw error
    }
    stored.spawns.count += 1
    return member
  }
  return undefined
}

// The fields spawn can set on a member: any of its own but its name and parts.
export type Spawn<T> = { -readonly [F in keyof T as F extends 'name' | 'parts' | 'grounded' | 'groundedOn' ? never : F]?: T[F] }

function defaultColliderFor(kind: Kind, shape: Shape): ColliderKind {
  if (kind === 'shape') {
    if (shape === 'sphere') return 'sphere'
    if (shape === 'cylinder') return 'cylinder'
  }
  return 'box'
}

function createEntity(name: string, order: number, init: unknown, { owner, images, gate }: { owner: Base | undefined; images: Images; gate: Gate }): Stored {
  const where = `entity "${name}"`
  if (!isPlain(init)) throw new GameError(`${where} must be an object of fields, got ${show(init)}`)
  if ('name' in init) throw new GameError(`${where}: name is set by the engine, so it can't be declared`)
  const kind: Kind = 'text' in init ? 'text' : 'lens' in init ? 'camera' : 'light' in init ? 'light' : 'model' in init ? 'model' : SHAPE_FIELDS.some((field) => field in init) ? 'shape' : 'data'
  if (owner !== undefined && kind === 'data') {
    throw new GameError(`${where} has no shape, text, or model; give a part w, h, d, shape, color, opacity, image, text, or model`)
  }
  if (owner !== undefined && (kind === 'camera' || kind === 'light')) throw new GameError(`${where} ${KIND_NOTE[kind]}, and a part must be a shape, text, or model; declare it as an entity, and move it in update`)
  const hasPhysics = 'rigidbody' in init || 'collider' in init
  if (hasPhysics && owner !== undefined) throw new GameError(`${where}: parts can't have rigidbody or collider; put physics on "${owner.name}"`)
  if (hasPhysics && (kind === 'camera' || kind === 'light')) throw new GameError(`${where} ${KIND_NOTE[kind]}, so it can't have rigidbody or collider`)
  const fields = Object.entries(init).filter(([field]) => field !== 'parts')
  const custom: Fields = {}
  const initial: Fields = {}
  const schemas = new Map<string, Schema>()
  const base: Base = { name, kind, hasPhysics, owner, order, engine: { ...DEFAULTS }, custom, declared: fields.map(([field]) => field), initial, schemas, images, gate, anim: { explicitTime: false }, spawns: { count: 0 } }
  // Assign model and shape first so dependent defaults (animation validation, default collider) see them.
  const ordered = fields.toSorted(([a], [b]) => (a === 'model' || a === 'shape' ? -1 : b === 'model' || b === 'shape' ? 1 : 0))
  for (const [field, raw] of ordered) {
    if (raw === undefined) throw new GameError(`${where}: ${field} is undefined; give it a starting value`)
    const schema = declaredSchema(where, field, raw)
    if (schema !== undefined) schemas.set(field, schema)
    assign(base, field, isChoice(raw) ? chosen(where, field, raw) : isList(raw) ? raw.items : isMaybe(raw) ? null : raw)
    if (!isEngineField(base, field)) put(initial, field, custom[field])
  }
  if (hasPhysics && !('collider' in init) && base.engine.rigidbody !== 'none') {
    base.engine.collider = defaultColliderFor(kind, base.engine.shape)
  }
  base.anim.explicitTime = false
  if (owner !== undefined && 'parts' in init) throw new GameError(`${where}: parts can't have parts`)
  const parts = 'parts' in init ? createParts(base, init.parts) : undefined
  const live = entityProxy(base, true, parts?.live)
  const frozen = entityProxy(base, false, parts?.frozen)
  const stored: Stored = { ...base, parts: parts?.all, live, frozen, starting: { engine: { ...base.engine }, custom: {} } }
  STORED.set(live, stored)
  STORED.set(frozen, stored)
  return stored
}

function createParts(entity: Base, init: unknown): Parts {
  const part = (suffix: string, index: number, fields: unknown) =>
    createEntity(`${entity.name}.parts${suffix}`, entity.order + 1 + index, fields, { owner: entity, images: entity.images, gate: entity.gate })
  if (Array.isArray(init)) {
    // Every index, holes too, so a missing part fails as a part that isn't an object does.
    const all = Array.from(init, (fields: unknown, i) => part(`[${i}]`, i, fields))
    return { all, live: Object.freeze(all.map((p) => p.live)), frozen: Object.freeze(all.map((p) => p.frozen)) }
  }
  if (!isPlain(init)) throw new GameError(`entity "${entity.name}": parts must be an object of named parts or an array of parts, got ${show(init)}`)
  const named = Object.entries(init).map(([key, fields], i) => [key, part(`.${key}`, i, fields)] as const)
  const members = (pick: (p: Stored) => Entity) =>
    namedMembers(
      new Map(named.map(([key, p]) => [key, pick(p)])),
      (key) => `entity "${entity.name}" has no part "${key}"`,
      (key) => `part "${entity.name}.parts.${key}"`,
    )
  return { all: named.map(([, p]) => p), live: members((p) => p.live), frozen: members((p) => p.frozen) }
}

function chosen(where: string, field: string, choice: Choice<string>): string {
  const options = choice[CHOICE]
  if (!options.includes(choice.initial)) throw new GameError(`${where}: ${field} starts as ${show(choice.initial)}, which isn't one of ${listed(options)}`)
  return choice.initial
}

function declaredSchema(where: string, field: string, raw: unknown): Schema | undefined {
  if (isChoice(raw)) return { kind: 'choice', options: raw[CHOICE] }
  if (isList(raw)) return { kind: 'list', item: exampleSchema(where, field, '', raw[LIST]) }
  if (isMaybe(raw)) return { kind: 'maybe', value: exampleSchema(where, field, '', raw[MAYBE]) }
  return undefined
}

// An example is written like a starting value; each value in it stands for any value of its kind.
function exampleSchema(where: string, field: string, path: string, example: unknown): Schema {
  const problem = (text: string) => new GameError(`${where}: ${field}: example${path} ${text}`)
  if (typeof example === 'number') {
    if (!Number.isFinite(example)) throw problem(`must be a finite number, got ${show(example)}`)
    return { kind: 'number' }
  }
  if (typeof example === 'string') return { kind: 'string' }
  if (typeof example === 'boolean') return { kind: 'boolean' }
  if (isChoice(example)) return { kind: 'choice', options: example[CHOICE] }
  if (isList(example)) return { kind: 'list', item: exampleSchema(where, field, `${path}[*]`, example[LIST]) }
  if (isMaybe(example)) return { kind: 'maybe', value: exampleSchema(where, field, path, example[MAYBE]) }
  if (Array.isArray(example)) return { kind: 'tuple', items: example.map((item: unknown, i) => exampleSchema(where, field, `${path}[${i}]`, item)) }
  if (isPlain(example)) {
    return { kind: 'record', fields: new Map(Object.entries(example).map(([key, item]) => [key, exampleSchema(where, field, `${path}.${key}`, item)])) }
  }
  if (example === null) throw problem("can't be null; use maybe(example) for a value that can be null")
  throw problem(`must be a number, string, boolean, array, plain object, oneOf, listOf, or maybe, got ${show(example)}`)
}

function assign(entity: Base, field: string, value: unknown): void {
  const schema = entity.schemas.get(field)
  if (isEngineField(entity, field)) setEngine(entity, field, schema === undefined ? value : conform(`entity "${entity.name}"`, field, schema, value))
  else put(entity.custom, field, schema === undefined ? customValue(entity, field, value) : conform(`entity "${entity.name}"`, field, schema, value))
}

function hasEngineField(entity: Base, field: EngineField): boolean {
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

function setEngine(entity: Base, field: EngineField, value: unknown): void {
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

function customValue(entity: Base, field: string, value: unknown): Value {
  const clean = data(`entity "${entity.name}"`, field, value)
  const start = Object.hasOwn(entity.initial, field) ? entity.initial[field] : undefined
  if (start === undefined || start === null || kindOfValue(start) === kindOfValue(clean)) return clean
  throw new GameError(`entity "${entity.name}": ${field} started as ${kindOfValue(start)}, so it can't become ${show(value)}`)
}

// Typed lists whose pop, shift, or splice is removing items; those methods delete only items past the new end.
const removing = new WeakMap<object, number>()

function entityProxy(entity: Base, live: boolean, parts: object | undefined): Entity {
  const where = `entity "${entity.name}"`
  const readOnly = () => new GameError(`${where} is read-only here; only start and update change the game`)
  const views = new WeakMap<object, object>()
  // Values are copied on assignment, so each object lives in one place and keeps the schema it was checked with.
  const view = (target: object, path: string, schema: Container): object => {
    const removals = new Map<string, { readonly original: unknown; readonly wrapper: Function }>()
    const proxy: object = new Proxy(target, {
      get(t, prop) {
        const value: unknown = Reflect.get(t, prop)
        if ((prop === 'pop' || prop === 'shift' || prop === 'splice') && (schema.kind === 'list' || (schema.kind === 'any' && Array.isArray(t))) && typeof value === 'function') {
          const known = removals.get(prop)
          if (known !== undefined && known.original === value) return known.wrapper
          const wrapper = function (this: unknown, ...args: unknown[]): unknown {
            if (this !== proxy) return Reflect.apply(value, this, args)
            // splice converts its positions before it changes the array, and a conversion can run game code, which may not delete items.
            if (prop === 'splice') {
              for (let i = 0; i < Math.min(2, args.length); i++) args[i] = Number(args[i])
            }
            const before = removing.get(t) ?? 0
            removing.set(t, before + 1)
            try {
              return Reflect.apply(value, this, args)
            } finally {
              if (before === 0) removing.delete(t)
              else removing.set(t, before)
            }
          }
          removals.set(prop, { original: value, wrapper })
          return wrapper
        }
        if (typeof prop !== 'string' || value === null || typeof value !== 'object') return value
        return views.get(value) ?? view(value, path + step(t, prop), container(within(schema, prop)))
      },
      set(t, prop, value) {
        if (!live || !entity.gate.open) throw readOnly()
        if (typeof prop === 'symbol') throw new GameError(`${where}: ${path} can't hold symbol keys`)
        const stored = change(where, path, schema, t, prop, value)
        if (prop === '__proto__') {
          Object.defineProperty(t, prop, { value: stored, writable: true, enumerable: true, configurable: true })
          return true
        }
        return Reflect.set(t, prop, stored)
      },
      deleteProperty(t, prop) {
        if (!live || !entity.gate.open) throw readOnly()
        if (schema.kind === 'tuple' || schema.kind === 'record') {
          throw new GameError(`${where}: can't delete ${path}${step(t, String(prop))}, since ${path} holds ${describe(schema)}`)
        }
        if ((schema.kind === 'list' || (schema.kind === 'any' && Array.isArray(t))) && typeof prop === 'string' && isIndex(prop) && Object.hasOwn(t, prop) && !removing.has(t)) {
          throw new GameError(`${where}: can't delete ${path}[${prop}], which would leave a gap; use ${path}.splice(${prop}, 1) or ${path}.pop()`)
        }
        return Reflect.deleteProperty(t, prop)
      },
      defineProperty(t, prop) {
        throw new GameError(`${where}: assign ${path}${step(t, String(prop))} instead of defining it`)
      },
      setPrototypeOf(t, proto) {
        if (Object.getPrototypeOf(t) === proto) return true
        throw new GameError(`${where}: ${path} keeps its prototype`)
      },
      preventExtensions() {
        throw new GameError(`${where}: ${path} can't be frozen or sealed`)
      },
    })
    views.set(target, proxy)
    return proxy
  }
  const has = (field: string) =>
    field === 'name' ||
    (field === 'parts' && parts !== undefined) ||
    (isEngineField(entity, field) ? hasEngineField(entity, field) : Object.hasOwn(entity.custom, field))
  const get = (field: string): unknown => {
    if (field === 'name') return entity.name
    if (field === 'hud' && entity.owner !== undefined) return entity.owner.engine.hud
    if (isEngineField(entity, field)) {
      if (!hasEngineField(entity, field)) throw new GameError(`${where} ${KIND_NOTE[entity.kind]}, so it has no ${field}`)
      return entity.engine[field]
    }
    if (!Object.hasOwn(entity.custom, field)) {
      if (field === 'parts' && parts !== undefined) return parts
      if (PROBED.has(field)) return undefined
      throw new GameError(`${where} has no field "${field}"`)
    }
    const value = entity.custom[field]
    if (value === null || typeof value !== 'object') return value
    return views.get(value) ?? view(value, field, container(entity.schemas.get(field) ?? ANY))
  }
  const handler: ProxyHandler<object> = {
    get: (_, prop) => (typeof prop === 'symbol' ? undefined : get(prop)),
    set(_, prop, value) {
      if (!live || !entity.gate.open) throw readOnly()
      if (typeof prop === 'symbol' || prop === 'name') throw new GameError(`${where}: ${String(prop)} is set by the engine`)
      if (prop === 'parts' && parts !== undefined) throw new GameError(`${where}: parts can't be replaced; change the fields of each part instead`)
      if (!isEngineField(entity, prop) && !Object.hasOwn(entity.custom, prop)) {
        throw new GameError(`${where} has no field "${prop}"; declare it in entities`)
      }
      assign(entity, prop, value)
      return true
    },
    has: (_, prop) => typeof prop === 'string' && has(prop),
    ownKeys: () => ['name', ...FIELDS_OF[entity.kind], ...(entity.hasPhysics ? PHYSICS_FIELDS : []), ...Object.keys(entity.custom), ...(parts === undefined ? [] : ['parts'])],
    getOwnPropertyDescriptor(_, prop) {
      if (typeof prop === 'symbol' || !has(prop)) return undefined
      return {
        value: get(prop),
        writable: live && prop !== 'name' && prop !== 'parts' && prop !== 'grounded' && prop !== 'groundedOn' && !(prop === 'hud' && entity.owner),
        enumerable: true,
        configurable: true,
      }
    },
    deleteProperty(_, prop) {
      throw new GameError(`can't delete ${String(prop)} from ${where}; set it to another value`)
    },
    defineProperty(_, prop) {
      throw new GameError(`can't define ${String(prop)} on ${where}; assign it instead`)
    },
    setPrototypeOf(t, proto) {
      if (Object.getPrototypeOf(t) === proto) return true
      throw new GameError(`${where} keeps its prototype`)
    },
    preventExtensions() {
      throw new GameError(`${where} can't be frozen or sealed`)
    },
  }
  // The handler answers for exactly the fields this entity declares plus its engine fields and name.
  return new Proxy({}, handler) as Entity
}

function worldOf(layouts: ReadonlyMap<string, Layout>, pick: (entity: Stored) => Entity): object {
  const members = new Map<string, unknown>()
  for (const [key, layout] of layouts) members.set(key, arrange(layout, pick))
  return namedMembers(
    members,
    (key) => `no entity named "${key}"`,
    (key) => `entity "${key}"`,
  )
}

// A fixed set of named entities, like the world or an entity's named parts: reading a missing name or replacing one fails.
function namedMembers(members: ReadonlyMap<string, unknown>, missing: (key: string) => string, member: (key: string) => string): object {
  return new Proxy(
    {},
    {
      get(_, prop) {
        if (typeof prop === 'symbol') return undefined
        if (members.has(prop)) return members.get(prop)
        if (PROBED.has(prop)) return undefined
        throw new GameError(missing(prop))
      },
      set(_, prop) {
        throw new GameError(`can't replace ${member(String(prop))}; change its fields instead`)
      },
      deleteProperty(_, prop) {
        throw new GameError(`can't delete ${member(String(prop))}; hide it with visible = false`)
      },
      has: (_, prop) => typeof prop === 'string' && members.has(prop),
      ownKeys: () => [...members.keys()],
      getOwnPropertyDescriptor(_, prop) {
        if (typeof prop === 'symbol' || !members.has(prop)) return undefined
        return { value: members.get(prop), writable: false, enumerable: true, configurable: true }
      },
      setPrototypeOf(t, proto) {
        if (Object.getPrototypeOf(t) === proto) return true
        throw new GameError('the engine keeps the prototype of its entities')
      },
      preventExtensions() {
        throw new GameError("the engine's entities can't be frozen or sealed")
      },
    },
  )
}

function arrange(layout: Layout, pick: (entity: Stored) => Entity): unknown {
  switch (layout.kind) {
    case 'one':
      return pick(layout.entity)
    case 'list':
      return Object.freeze(layout.entities.map(pick))
    case 'grid':
      return Object.freeze(layout.rows.map((row) => Object.freeze(row.map(pick))))
    default: {
      const _exhaustive: never = layout
      return _exhaustive
    }
  }
}

function read(entity: Base, field: string): Value {
  return isEngineField(entity, field) ? toValue(entity.engine[field]) : copy(entity.custom[field])
}

function isEngineField(entity: Base, field: string): field is EngineField {
  if (entity.hasPhysics && PHYSICS_FIELDS.has(field as EngineField)) return true
  if (!ENGINE_FIELDS.has(field)) return false
  const fields: ReadonlySet<string> = FIELDS_OF[entity.kind]
  return fields.has(field) || !OWN_FIELDS.has(field)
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

function finite(where: string, field: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new GameError(`${where}: ${field} must be a finite number, got ${show(value)}`)
  return value
}

function positive(where: string, field: string, value: unknown): number {
  const number = finite(where, field, value)
  if (number <= 0) throw new GameError(`${where}: ${field} must be greater than 0, got ${show(value)}`)
  return number
}

function data(where: string, path: string, value: unknown): Value {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return finite(where, path, value)
  if (Array.isArray(value)) {
    const items: Value[] = []
    for (let i = 0; i < value.length; i++) items.push(data(where, `${path}[${i}]`, value[i]))
    return items
  }
  if (isPlain(value)) {
    const out: Fields = {}
    for (const [key, item] of Object.entries(value)) put(out, key, data(where, `${path}.${key}`, item))
    return out
  }
  throw new GameError(`${where}: ${path} must be a number, string, boolean, null, array, or plain object, got ${show(value)}`)
}

// Checks a whole value and returns a clean copy; shown is what a mismatch says the value must be.
function conform(where: string, path: string, schema: Schema, value: unknown, shown: Schema = schema): Value {
  switch (schema.kind) {
    case 'any':
      return data(where, path, value)
    case 'number':
      if (typeof value === 'number' && Number.isFinite(value)) return value
      break
    case 'string':
      if (typeof value === 'string') return value
      break
    case 'boolean':
      if (typeof value === 'boolean') return value
      break
    case 'choice':
      if (typeof value === 'string' && schema.options.includes(value)) return value
      break
    case 'tuple':
      if (Array.isArray(value) && value.length === schema.items.length) {
        return schema.items.map((item, i) => conform(where, `${path}[${i}]`, item, value[i]))
      }
      break
    case 'record': {
      const keys = isPlain(value) ? Object.keys(value) : []
      if (isPlain(value) && keys.length === schema.fields.size && keys.every((key) => schema.fields.has(key))) {
        return Object.fromEntries([...schema.fields].map(([key, field]) => [key, conform(where, `${path}.${key}`, field, value[key])]))
      }
      break
    }
    case 'list':
      if (Array.isArray(value)) {
        const items: Value[] = []
        for (let i = 0; i < value.length; i++) items.push(conform(where, `${path}[${i}]`, schema.item, value[i]))
        return items
      }
      break
    case 'maybe':
      return value === null ? null : conform(where, path, schema.value, value, shown)
    default: {
      const _exhaustive: never = schema
      return _exhaustive
    }
  }
  throw new GameError(`${where}: ${path} must be ${expected(shown)}, got ${show(value)}`)
}

// Checks one assignment inside a value, like list.push(item) or pair[0] = 1, and returns what to store.
function change(where: string, path: string, schema: Container, target: object, prop: string, value: unknown): unknown {
  const size = Array.isArray(target) ? target.length : 0
  switch (schema.kind) {
    case 'any':
      if (!Array.isArray(target)) return data(where, path + step(target, prop), value)
      if (prop === 'length') {
        if (typeof value === 'number' && value <= size) return value
        throw new GameError(`${where}: ${path} grows only by adding items, like ${path}.push(item)`)
      }
      if (!isIndex(prop)) throw new GameError(`${where}: ${path} is an array, so it can't have "${prop}"`)
      if (Number(prop) > size) throw new GameError(`${where}: ${path}[${prop}] would leave a gap, since ${path} has ${size} items`)
      return data(where, path + step(target, prop), value)
    case 'list':
      if (prop === 'length') {
        if (typeof value === 'number' && value <= size) return value
        throw new GameError(`${where}: ${path} grows only by adding items, like ${path}.push(item)`)
      }
      if (!isIndex(prop)) throw new GameError(`${where}: ${path} holds ${describe(schema)}, so it can't have "${prop}"`)
      if (Number(prop) > size) throw new GameError(`${where}: ${path}[${prop}] would leave a gap, since ${path} has ${size} items`)
      return conform(where, `${path}[${prop}]`, schema.item, value)
    case 'tuple': {
      if (prop === 'length' && value === size) return value
      const item = isIndex(prop) ? schema.items[Number(prop)] : undefined
      if (item === undefined) throw new GameError(`${where}: ${path} holds ${describe(schema)}, so it keeps ${schema.items.length} items`)
      return conform(where, `${path}[${prop}]`, item, value)
    }
    case 'record': {
      const field = schema.fields.get(prop)
      if (field === undefined) throw new GameError(`${where}: ${path} has no key "${prop}"; it holds ${describe(schema)}`)
      return conform(where, `${path}.${prop}`, field, value)
    }
    default: {
      const _exhaustive: never = schema
      return _exhaustive
    }
  }
}

function within(schema: Schema, prop: string): Schema {
  switch (schema.kind) {
    case 'maybe':
      return within(schema.value, prop)
    case 'any':
      return ANY
    case 'list':
      return schema.item
    case 'tuple':
      return schema.items[Number(prop)] ?? ANY
    case 'record':
      return schema.fields.get(prop) ?? ANY
    case 'number':
    case 'string':
    case 'boolean':
    case 'choice':
      return ANY
    default: {
      const _exhaustive: never = schema
      return _exhaustive
    }
  }
}

// The schema of a value that is an object, which a maybe holds once it isn't null.
function container(schema: Schema): Container {
  switch (schema.kind) {
    case 'maybe':
      return container(schema.value)
    case 'any':
    case 'tuple':
    case 'record':
    case 'list':
      return schema
    case 'number':
    case 'string':
    case 'boolean':
    case 'choice':
      return ANY
    default: {
      const _exhaustive: never = schema
      return _exhaustive
    }
  }
}

function expected(schema: Schema): string {
  switch (schema.kind) {
    case 'any':
      return 'a number, string, boolean, null, array, or plain object'
    case 'number':
      return 'a finite number'
    case 'string':
      return 'a string'
    case 'boolean':
      return 'true or false'
    case 'choice':
      return `one of ${listed(schema.options)}`
    case 'maybe':
      return `${expected(schema.value)} or null`
    case 'tuple':
    case 'record':
    case 'list':
      return describe(schema)
    default: {
      const _exhaustive: never = schema
      return _exhaustive
    }
  }
}

// Describes a schema the way TypeScript writes the type, like { x: number; y: number }[].
function describe(schema: Schema): string {
  switch (schema.kind) {
    case 'any':
      return 'Value'
    case 'number':
    case 'string':
    case 'boolean':
      return schema.kind
    case 'choice':
      return schema.options.map((option) => JSON.stringify(option)).join(' | ')
    case 'tuple':
      return `[${schema.items.map(describe).join(', ')}]`
    case 'record':
      return schema.fields.size === 0 ? '{}' : `{ ${[...schema.fields].map(([key, field]) => `${key}: ${describe(field)}`).join('; ')} }`
    case 'list': {
      const union = schema.item.kind === 'maybe' || (schema.item.kind === 'choice' && schema.item.options.length > 1)
      return union ? `(${describe(schema.item)})[]` : `${describe(schema.item)}[]`
    }
    case 'maybe':
      return `${expected(schema.value)} | null`
    default: {
      const _exhaustive: never = schema
      return _exhaustive
    }
  }
}

function isIndex(prop: string): boolean {
  return /^(?:0|[1-9]\d*)$/.test(prop)
}

function kindOfValue(value: Value): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'an array'
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`
}

function step(target: object, prop: string): string {
  return Array.isArray(target) ? `[${prop}]` : `.${prop}`
}

function listed(options: readonly string[]): string {
  return options.map((option) => JSON.stringify(option)).join(', ')
}

// Assignment to __proto__ would change the object's prototype instead of storing the key.
function put(target: Fields, key: string, value: Value): void {
  if (key === '__proto__') Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true })
  else target[key] = value
}

const cloneAtLoad: ((value: unknown) => unknown) | undefined = typeof structuredClone === 'function' ? structuredClone.bind(globalThis) : undefined

function copy(value: Value): Value {
  if (value === null || typeof value !== 'object') return value
  return (cloneAtLoad ?? clonePlain)(value) as Value
}

function isPlain(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
