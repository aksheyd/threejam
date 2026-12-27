import type { Images } from './assets.ts'
import { GameError, show } from './errors.ts'
import { attach } from './space.ts'
import { GROUP, isChoice, isGroup, isList, isMaybe, type Common, type Drawable, type Entities, type Entity, type EntityState, type Eye, type Light, type Point3, type ReadonlyDeep, type Value, type World } from './types.ts'
import { put, copy, isPlain, declaredSchema, chosen, conform, data, kindOfValue, step, container, within, change, describe, isIndex, ANY, type Fields, type Schema, type Container } from './entity-data.ts'
import { PLACED, FIELDS_OF, DEFAULTS, PHYSICS_FIELDS, DEFAULT_EYE, SHAPE_FIELDS, KIND_NOTE, isEngineField, fieldLookup, defaultColliderFor, setEngine, type Stored, type Gate, type EngineField, type Base, type Kind } from './entity-fields.ts'

// Names that inspection, JSON, and promises probe; reading them must not throw.
const PROBED: ReadonlySet<string> = new Set(['toJSON', 'then', 'constructor', 'valueOf', 'toString', 'inspect', 'nodeType', 'asymmetricMatch'])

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

function assign(entity: Base, field: string, value: unknown): void {
  const schema = entity.schemas.get(field)
  if (isEngineField(entity, field)) setEngine(entity, field, schema === undefined ? value : conform(`entity "${entity.name}"`, field, schema, value))
  else put(entity.custom, field, schema === undefined ? customValue(entity, field, value) : conform(`entity "${entity.name}"`, field, schema, value))
}

function customValue(entity: Base, field: string, value: unknown): Value {
  const clean = typeof value === 'number' && Number.isFinite(value) ? value : data(`entity "${entity.name}"`, field, value)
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
  const lookup = fieldLookup(entity)
  const has = (field: string) =>
    field === 'name' ||
    (field === 'parts' && parts !== undefined) ||
    (lookup[field] !== undefined ? lookup[field] === 1 : Object.hasOwn(entity.custom, field))
  const get = (field: string): unknown => {
    const kind = lookup[field]
    if (kind === 1) {
      if (field === 'hud' && entity.owner !== undefined) return entity.owner.engine.hud
      return entity.engine[field as EngineField]
    }
    if (kind === 2) throw new GameError(`${where} ${KIND_NOTE[entity.kind]}, so it has no ${field}`)
    if (field === 'name') return entity.name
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
      if (typeof prop === 'string' && typeof value === 'number' && Number.isFinite(value) && entity.schemas.size === 0) {
        if (prop === 'x' || prop === 'y' || prop === 'z' || prop === 'angle' || prop === 'pitch' || prop === 'yaw' ||
            (entity.hasPhysics && (prop === 'vx' || prop === 'vy' || prop === 'vz'))) {
          entity.engine[prop] = value
          return true
        }
      }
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
