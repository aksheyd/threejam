import { isSoundFile, parseSprites, soundEntry, type AmbiguousAssets } from './assets.ts'
import { isColor } from './colors.ts'
import { createStore, ownerOf, drawableOf, eyeOf, lightsOf, settle, stateOf, type Store } from './entities.ts'
import { GameError, RunError, UsageError, quote, show } from './errors.ts'
import { type ModelInfo, type Models } from './glb.ts'
import { guarded, inRun, newRun, throughout, type GuardState } from './guard.ts'
import { InputState, type InputOptions, controlsOf, lookMoves, pointerMoves, schedule } from './input.ts'
import { MAX_JOINTS, jointProblem } from './joints.ts'
import { metrics } from './metrics.ts'
import { PhysicsWorld } from './physics.ts'
import { checkSeed, createRandom } from './random.ts'
import {
  KEYS,
  driverFor,
  type Context,
  type Controls,
  type Drawable,
  type Drive,
  type Driver,
  type Entities,
  type EntityRef,
  type EntityState,
  type Eye,
  type Game,
  type Key,
  type Light,
  type LogEntry,
  type PickOptions,
  type Point,
  type Point3,
  type QueryOptions,
  type QueryShape,
  type RaycastOptions,
  type ReadonlyDeep,
  type SlideOptions,
  type Snapshot,
  type SoundEntry,
  type World,
} from './types.ts'

export const DT = 1 / 60
export const DEFAULT_GRAVITY: Point3 = Object.freeze({ x: 0, y: -9.81, z: 0 })

export interface SessionOptions {
  readonly seed?: number
  readonly set?: readonly string[]
  // The image, sound, and model files in the game's folder, which the loader and the page pass; without them, any name of the right type passes.
  readonly assets?: readonly string[]
  // Parsed GLB metadata for deterministic animation timing and modelInfo queries.
  readonly models?: Models
  // The folder of the game's files, which the Node entry reads models and assets from; the page ignores it.
  readonly folder?: string
}

// Set by the Node entry when a game has models and no folder was found to read them from.
export const MODELS_MISSING: unique symbol = Symbol.for('threejam.modelsMissing')
export const FOLDER_AMBIGUOUS: unique symbol = Symbol.for('threejam.folderAmbiguous')

const guards = new WeakMap<object, GuardState>()

// Runs a driver factory under the same guard as the session that will use the driver.
export function sessionGuard<T>(session: object, fn: () => T): T {
  const state = guards.get(session)
  return state === undefined ? guarded(fn) : inRun(state, fn)
}

export class Session<E extends Entities = Entities> {
  readonly game: Game<E>
  readonly seed: number
  readonly logs: LogEntry[] = []
  readonly sounds: SoundEntry[] = []
  #tick = 0
  #store: Store<E>
  #physics: PhysicsWorld
  #models: Models
  #input = new InputState()
  #held: readonly Key[] = Object.freeze([])
  #ctx: Context
  #driverRandom: () => number
  readonly #guard: GuardState

  constructor(game: Game<E>, options: SessionOptions = {}) {
    const problem = gameProblem(game)
    if (problem !== undefined) throw new GameError(problem)
    this.#guard = newRun()
    guards.set(this, this.#guard)
    this.game = game
    this.seed = checkSeed(options.seed ?? 0)
    const files = options.assets === undefined ? undefined : Object.freeze([...options.assets])
    this.#models = options.models ?? Object.freeze({})
    const ambiguous = Reflect.get(options, FOLDER_AMBIGUOUS) as AmbiguousAssets | undefined
    this.#store = createStore(game.entities, { files, sprites: [...parseSprites(game.sprites).keys()], models: options.models, ...(ambiguous === undefined ? {} : { ambiguous }) })
    const store = this.#store
    store.edit(() => {
      for (const assignment of options.set ?? []) applySet(store, assignment)
    })
    settle(this.#store.all)
    const gravity = gravityOf(game.gravity)
    this.#physics = new PhysicsWorld(this.#store.all, this.#store.byName, gravity, options.models, game.joints, game.physics?.jointBias ?? 0.2)
    const missing: unknown = Reflect.get(options, MODELS_MISSING)
    if (typeof missing === 'string') this.#physics.modelsMissing(missing)
    this.#driverRandom = createRandom({ seed: this.seed, stream: 1 })
    const session = this
    const input = this.#input
    const physics = this.#physics
    // Frozen, with input behind functions of its own, so game code can't change time, input, or randomness for the ticks after.
    this.#ctx = Object.freeze({
      get tick() {
        return session.#tick
      },
      dt: DT,
      input: Object.freeze({
        held: (key: Key) => input.held(key),
        pressed: (key: Key) => input.pressed(key),
        released: (key: Key) => input.released(key),
        get pointer() {
          return input.pointer
        },
        get pointerDelta() {
          return input.pointerDelta
        },
      }),
      get contacts() {
        return physics.contacts
      },
      get triggers() {
        return physics.triggers
      },
      random: createRandom({ seed: this.seed }),
      print: (...values: unknown[]) => {
        this.logs.push({ tick: this.#tick, text: values.map((value) => (typeof value === 'string' ? value : show(value))).join(' ') })
      },
      play: (sound: unknown, options?: unknown) => {
        const entry = soundEntry({ tick: this.#tick, sound, options, files })
        if (ambiguous?.assets !== undefined && isSoundFile(entry.name)) throw new UsageError(ambiguous.assets)
        this.sounds.push(entry)
      },
      applyForce: (entity: EntityRef, force: Point3, at?: Point3) => physics.applyForce(entity, force, at),
      applyImpulse: (entity: EntityRef, impulse: Point3, at?: Point3) => physics.applyImpulse(entity, impulse, at),
      applyTorque: (entity: EntityRef, torque: Point3) => physics.applyTorque(entity, torque),
      joints: physics.joints,
      overlap: (shape: QueryShape, opts?: QueryOptions) => physics.overlap(shape, opts),
      raycast: (origin: Point3, direction: Point3, opts?: RaycastOptions) => physics.raycast(origin, direction, opts),
      raycastAll: (origin: Point3, direction: Point3, opts?: RaycastOptions) => physics.raycastAll(origin, direction, opts),
      sweep: (shape: QueryShape, displacement: Point3, opts?: QueryOptions) => physics.sweep(shape, displacement, opts),
      slide: (shape: QueryShape, displacement: Point3, opts?: SlideOptions) => physics.slide(shape, displacement, opts),
      moveAndSlide: (entity: EntityRef, displacement: Point3, opts?: SlideOptions) => physics.moveAndSlide(entity, displacement, opts),
      pick: (point?: Point, opts?: PickOptions) => physics.pick(point ?? input.pointer, opts),
      modelInfo: (name: string) => {
        if (ambiguous?.models !== undefined && typeof name === 'string') throw new UsageError(ambiguous.models)
        return modelInfoLookup(session.#models, name, files)
      },
    })
  }

  get tick(): number {
    return this.#tick
  }

  get world(): ReadonlyDeep<World<E>> {
    return this.#store.frozen
  }

  // The keys game code has asked ctx.input about so far, in the order KEYS has them.
  get keysRead(): readonly Key[] {
    return KEYS.filter((key) => this.#input.asked.has(key))
  }

  start(): void {
    for (const entity of this.#store.all) entity.anim.explicitTime = false
    this.#run('start', this.#tick, () => this.game.start?.(this.#store.live, this.#ctx))
    this.#physics.link()
  }

  // A pointer stays where the last step that moved it left it.
  step(controls: Iterable<Key> | Controls): void {
    const collector = (typeof THREEJAM_INCLUDE_METRICS === 'undefined' || THREEJAM_INCLUDE_METRICS) ? metrics.collector : undefined
    if (collector === undefined) this.#step(controls)
    else collector.measure('simulation', () => this.#step(controls))
  }

  #step(controls: Iterable<Key> | Controls): void {
    const { keys, pointer, pointerDelta } = controlsOf(controls)
    this.#tick += 1
    this.#input.advance(keys, pointer, pointerDelta)
    this.#held = Object.freeze([...new Set(keys)])
    for (const entity of this.#store.all) entity.anim.explicitTime = false
    this.#run('update', this.#tick, () => this.game.update(this.#store.live, this.#ctx))
    const collector = (typeof THREEJAM_INCLUDE_METRICS === 'undefined' || THREEJAM_INCLUDE_METRICS) ? metrics.collector : undefined
    if (collector === undefined) this.#physics.step(DT)
    else collector.measure('physics', () => this.#physics.step(DT))
    for (const entity of this.#store.all) {
      const e = entity.engine
      if (!entity.hasPhysics || e.rigidbody !== 'dynamic' || !e.visible) continue
      if (!Number.isFinite(e.x) || !Number.isFinite(e.y) || !Number.isFinite(e.z) || !Number.isFinite(e.vx) || !Number.isFinite(e.vy) || !Number.isFinite(e.vz) ||
          !Number.isFinite(e.yaw) || !Number.isFinite(e.pitch) || !Number.isFinite(e.angle) || !Number.isFinite(e.vYaw) || !Number.isFinite(e.vPitch) || !Number.isFinite(e.vAngle)) {
        throw new RunError({ phase: 'update', tick: this.#tick, cause: new GameError(`physics left entity "${entity.name}" with a position, rotation, or velocity that isn't finite at tick ${this.#tick}`) })
      }
    }
    this.#advanceAnimations(DT)
  }

  #advanceAnimations(dt: number): void {
    for (const entity of this.#store.all) {
      if (entity.kind !== 'model' || entity.anim.explicitTime) continue
      const e = entity.engine
      if (e.model === '' || e.animation === '' || e.animSpeed === 0) continue
      const time = e.animTime + dt * e.animSpeed
      if (!Number.isFinite(time)) {
        throw new RunError({ phase: 'update', tick: this.#tick, cause: new GameError(`entity "${entity.name}": animTime isn't finite at tick ${this.#tick}; give animSpeed a smaller value`) })
      }
      e.animTime = time
    }
  }

  drive(driver: Driver<E>): Controls {
    const tick = this.#tick + 1
    let controls: Controls = {}
    this.#run('driver', tick, () => {
      const frame = { world: this.#store.frozen, tick, keys: this.#held, pointer: this.#input.pointer, pointerDelta: this.#input.pointerDelta, random: this.#driverRandom }
      controls = controlsOf(driver(frame))
    })
    return controls
  }

  state(): EntityState[] {
    return this.#store.all.map(stateOf)
  }

  drawables(): Drawable[] {
    return this.#store.all.flatMap((entity) => drawableOf(entity) ?? [])
  }

  // The camera the frame is drawn through, and the lights it's drawn with.
  eye(): Eye {
    return eyeOf(this.#store.all)
  }

  lights(): Light[] {
    return lightsOf(this.#store.all)
  }

  #run(phase: 'start' | 'update' | 'driver', tick: number, fn: () => void): void {
    try {
      // A driver sees only the read-only world, so the live one stays shut to it.
      if (phase === 'driver') inRun(this.#guard, fn)
      else this.#store.edit(() => inRun(this.#guard, fn))
    } catch (cause) {
      throw new RunError({ phase, tick, cause })
    }
  }
}

function gravityOf(value: Game['gravity']): Point3 {
  if (value === undefined) return DEFAULT_GRAVITY
  if (typeof value === 'number') return Object.freeze({ x: 0, y: value, z: 0 })
  return Object.freeze({ x: value.x, y: value.y, z: value.z })
}

function modelInfoLookup(models: Models, name: string, files: readonly string[] | undefined): ModelInfo {
  if (typeof name !== 'string') throw new GameError(`modelInfo takes a GLB file name, got ${show(name)}`)
  const info = Object.hasOwn(models, name) ? models[name] : undefined
  if (info !== undefined) return info
  const known = Object.keys(models)
  if (known.length > 0) throw new GameError(`no model ${show(name)} in the game's folder, which has ${known.join(', ')}`)
  if (files !== undefined) throw new GameError(`no model ${show(name)} in the game's folder`)
  return Object.freeze({
    animations: Object.freeze([]),
    bounds: Object.freeze({ min: Object.freeze({ x: 0, y: 0, z: 0 }), max: Object.freeze({ x: 0, y: 0, z: 0 }), size: Object.freeze({ x: 0, y: 0, z: 0 }) }),
  })
}

export interface SimOptions<E extends Entities = Entities> extends SessionOptions, InputOptions {
  readonly ticks: number
  readonly drive?: Drive<E>
  // Stops the run after the first tick this returns true, so ticks becomes the most it runs.
  readonly until?: (frame: { readonly world: ReadonlyDeep<World<E>>; readonly tick: number }) => boolean
  readonly every?: number
  // Each snapshot keeps only the entities this picks, as it's taken, so a long run with every holds no more than it prints.
  readonly only?: string
  readonly clip?: boolean
}

export interface SimResult<E extends Entities> {
  readonly snapshots: Snapshot[]
  readonly logs: LogEntry[]
  readonly sounds: SoundEntry[]
  readonly world: ReadonlyDeep<World<E>>
  // The last tick that ran, and whether until returned true after it.
  readonly tick: number
  readonly reached: boolean
}

export function simulate<E extends Entities>(game: Game<E>, options: SimOptions<E>): SimResult<E> {
  const { ticks, every, drive, until } = options
  if (!Number.isInteger(ticks) || ticks < 0) throw new UsageError(`--ticks must be a whole number from 0 up, got ${ticks}`)
  if (every !== undefined && (!Number.isInteger(every) || every < 1)) throw new UsageError(`--every must be a whole number from 1 up, got ${every}`)
  const press = options.press ?? []
  const hold = options.hold ?? []
  const pointer = options.pointer ?? []
  const look = options.look ?? []
  if (drive !== undefined && press.length + hold.length + pointer.length + look.length > 0) throw new UsageError('use a driver or --press, --hold, --pointer, and --look, not both')
  const clip = options.clip ?? false
  const keysAt = schedule({ press, hold, ticks, clip })
  const pointerAt = pointerMoves({ pointer, ticks, clip })
  const lookAt = lookMoves({ look, ticks, clip })
  const startup = (typeof THREEJAM_INCLUDE_METRICS === 'undefined' || THREEJAM_INCLUDE_METRICS) ? metrics.collector?.begin('startup') : undefined
  let session: Session<E>
  try {
    session = new Session(game, options)
  } catch (error) {
    startup?.end(true)
    throw error
  }
  const snapshots: Snapshot[] = []
  const take = () => snapshots.push({ tick: session.tick, entities: pick(session.state(), options.only) })
  const reached = throughout(() => {
    let driver: Driver<E> | undefined
    try {
      // A defineDriver factory is driver code too.
      driver = drive === undefined ? undefined : sessionGuard(session, () => driverFor(drive))
      session.start()
    } catch (error) {
      startup?.end(true)
      throw error
    }
    startup?.end()
    if (every) take()
    let done = false
    for (let tick = 1; tick <= ticks && !done; tick++) {
      session.step(driver === undefined ? { keys: keysAt(tick), pointer: pointerAt(tick), pointerDelta: lookAt(tick) } : session.drive(driver))
      done = until?.({ world: session.world, tick }) ?? false
      if (every && tick % every === 0 && tick < ticks && !done) take()
    }
    if (!every || session.tick > 0) take()
    return done
  })
  return { snapshots, logs: session.logs, sounds: session.sounds, world: session.world, tick: session.tick, reached }
}

export function pick(entities: readonly EntityState[], only: string | undefined): EntityState[] {
  if (!only) return [...entities]
  const patterns = only
    .split(',')
    .map((pattern) => pattern.trim())
    .filter(Boolean)
  for (const pattern of patterns) {
    if (!entities.some((entity) => picks(pattern, entity))) throw new UsageError(`--only "${pattern}" matches no entity`)
  }
  return entities.filter((entity) => patterns.some((pattern) => picks(pattern, entity)))
}

// Printing an entity prints its parts too, so a pattern that picks an entity also picks its parts.
function picks(pattern: string, entity: EntityState): boolean {
  const { name } = entity
  if (matches(pattern, name)) return true
  const known = ownerOf(entity)
  if (known !== undefined) return known !== null && matches(pattern, known)
  // A copied state no longer says which entity owns it, so infer the owner from the way parts are named.
  for (let owner = name.indexOf('.parts'); owner !== -1; owner = name.indexOf('.parts', owner + 1)) {
    const rest = name.slice(owner + '.parts'.length)
    if (owner > 0 && (rest.startsWith('.') || /^\[\d+\]$/.test(rest))) return matches(pattern, name.slice(0, owner))
  }
  return false
}

export function parseGame(value: unknown): Game {
  if (isGame(value)) return value
  throw new GameError(gameProblem(value) ?? 'the game file must export default defineGame({ entities, update })')
}

function isGame(value: unknown): value is Game {
  return gameProblem(value) === undefined
}

function gameProblem(value: unknown): string | undefined {
  if (!isRecord(value)) return 'the game file must export default defineGame({ entities, update })'
  if (!isRecord(value.entities)) return 'entities must be an object that maps names to fields'
  if (typeof value.update !== 'function') return 'the game needs an update(world, ctx) function'
  if (value.start !== undefined && typeof value.start !== 'function') return 'start must be a function'
  if (value.title !== undefined && typeof value.title !== 'string') return `title must be a string, got ${show(value.title)}`
  if (value.background !== undefined && !(typeof value.background === 'string' && isColor(value.background))) {
    return `background must be a CSS color like "#08080d", got ${show(value.background)}`
  }
  if (value.pointerLock !== undefined && typeof value.pointerLock !== 'boolean') {
    return `pointerLock must be true or false, got ${show(value.pointerLock)}`
  }
  if (value.gravity !== undefined) {
    if (typeof value.gravity === 'number') {
      if (!Number.isFinite(value.gravity)) return `gravity must be a finite number or { x, y, z }, got ${show(value.gravity)}`
    } else if (isRecord(value.gravity)) {
      const { x, y, z } = value.gravity
      if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y) || typeof z !== 'number' || !Number.isFinite(z)) {
        return `gravity must be a finite number or { x, y, z } of finite numbers, got ${show(value.gravity)}`
      }
    } else {
      return `gravity must be a finite number or { x, y, z }, got ${show(value.gravity)}`
    }
  }
  if (value.joints !== undefined) {
    if (!isRecord(value.joints)) return `joints must be an object that maps names to joints, got ${show(value.joints)}`
    const names = Object.keys(value.joints)
    if (names.length > MAX_JOINTS) return `a game has at most ${MAX_JOINTS} joints, and this one has ${names.length}`
    for (const name of names) {
      const problem = jointProblem(name, value.joints[name])
      if (problem !== undefined) return problem
    }
  }
  if (value.physics !== undefined) {
    if (!isRecord(value.physics)) return `physics must be { jointBias }, got ${show(value.physics)}`
    const bias = value.physics.jointBias
    if (bias !== undefined && (typeof bias !== 'number' || !Number.isFinite(bias) || bias < 0 || bias > 1)) return `physics.jointBias must be from 0 to 1, got ${show(bias)}`
  }
  if (value.fog !== undefined) {
    if (!isRecord(value.fog)) return `fog must be { near, far } or { kind: 'exp2', density }, got ${show(value.fog)}`
    if (value.fog.color !== undefined && !(typeof value.fog.color === 'string' && isColor(value.fog.color))) {
      return `fog.color must be a CSS color, got ${show(value.fog.color)}`
    }
    if (value.fog.kind === 'exp2') {
      if (typeof value.fog.density !== 'number' || !Number.isFinite(value.fog.density) || value.fog.density < 0) {
        return `fog.density must be 0 or more, got ${show(value.fog.density)}`
      }
    } else if (value.fog.kind === undefined || value.fog.kind === 'linear') {
      if (typeof value.fog.near !== 'number' || !Number.isFinite(value.fog.near) || typeof value.fog.far !== 'number' || !Number.isFinite(value.fog.far) || value.fog.far <= value.fog.near) {
        return `fog needs finite near and far with far > near, got ${show(value.fog)}`
      }
    } else {
      return `fog.kind must be "linear" or "exp2", got ${show(value.fog.kind)}`
    }
  }
  return undefined
}

// A pattern matches whole names, with * for any run of characters but a dot, so it stops short of parts; a bare group name matches its members.
export function matches(pattern: string, name: string): boolean {
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^.]*')
  return new RegExp(`^${source}$`).test(name) || (!pattern.includes('[') && !name.includes('.') && name.startsWith(`${pattern}[`))
}

function applySet<E extends Entities>(store: Store<E>, assignment: string): void {
  const match = /^(.+?)\.([A-Za-z_$][\w$]*)=(.*)$/s.exec(assignment)
  if (!match) throw new UsageError(`--set ${quote(assignment)} should look like NAME.FIELD=VALUE`)
  const [, pattern, field, raw] = match
  const targets = store.all.filter((entity) => matches(pattern, entity.name))
  if (targets.length === 0) throw new UsageError(`--set ${quote(assignment)}: no entity matches "${pattern}"`)
  const value = parseValue(raw)
  for (const entity of targets) {
    try {
      Reflect.set(entity.live, field, value)
    } catch (error) {
      throw new UsageError(`--set ${quote(assignment)}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

const COMPARISONS = ['!=', '<=', '>=', '=', '<', '>'] as const
type Comparison = (typeof COMPARISONS)[number]

// sim --until: the run stops once any entity or part that NAME matches meets the condition.
export function untilCondition(text: string): (frame: { readonly world: ReadonlyDeep<World<Entities>> }) => boolean {
  const match = /^(.+?)\.([A-Za-z_$][\w$]*)\s*(!=|<=|>=|=|<|>)\s*(.*)$/s.exec(text)
  const comparison = COMPARISONS.find((candidate) => candidate === match?.[3])
  if (!match || comparison === undefined) {
    throw new UsageError(`--until ${quote(text)} should look like NAME.FIELD=VALUE, or compare a number with !=, <, <=, >, or >=`)
  }
  const [, pattern, field, , raw] = match
  const holds = test(text, comparison, parseValue(raw))
  let seen: object | undefined
  let targets: readonly Named[] = []
  return ({ world }) => {
    if (world !== seen) {
      seen = world
      targets = entitiesIn(world).filter(({ name }) => matches(pattern, name))
      if (targets.length === 0) throw new UsageError(`--until ${quote(text)}: no entity matches "${pattern}"`)
      const lacking = targets.find(({ entity }) => !(field in entity))
      if (lacking !== undefined) throw new UsageError(`--until ${quote(text)}: entity "${lacking.name}" has no field "${field}"`)
    }
    return targets.some(({ entity }) => holds(Reflect.get(entity, field)))
  }
}

interface Named {
  readonly name: string
  readonly entity: object
}

function test(text: string, comparison: Comparison, wanted: unknown): (actual: unknown) => boolean {
  if (comparison === '=') return (actual) => same(actual, wanted)
  if (comparison === '!=') return (actual) => !same(actual, wanted)
  if (typeof wanted !== 'number') throw new UsageError(`--until ${quote(text)}: ${comparison} compares numbers, and ${show(wanted)} isn't one`)
  switch (comparison) {
    case '<':
      return (actual) => typeof actual === 'number' && actual < wanted
    case '<=':
      return (actual) => typeof actual === 'number' && actual <= wanted
    case '>':
      return (actual) => typeof actual === 'number' && actual > wanted
    case '>=':
      return (actual) => typeof actual === 'number' && actual >= wanted
    default: {
      const _exhaustive: never = comparison
      return _exhaustive
    }
  }
}

// Every entity and part in a world, in the order state() lists them.
function entitiesIn(world: object): Named[] {
  const found: Named[] = []
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(visit)
    else if (typeof value === 'object' && value !== null) {
      found.push({ name: String(Reflect.get(value, 'name')), entity: value })
      if ('parts' in value && typeof value.parts === 'object' && value.parts !== null) Object.values(value.parts).forEach(visit)
    }
  }
  Object.values(world).forEach(visit)
  return found
}

function same(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => same(item, b[i]))
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a)
    return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && same(a[key], b[key]))
  }
  return a === b
}

function parseValue(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
