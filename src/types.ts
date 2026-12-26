import { GameError } from './errors.ts'
import type { ModelInfo } from './glb-data.ts'

export type Value = number | string | boolean | null | Value[] | { [key: string]: Value }

// The first three are flat, and the rest are solid, lit by the game's lights.
export type Shape = 'square' | 'circle' | 'triangle' | 'box' | 'sphere' | 'cylinder' | 'cone'
export type Lens = 'orthographic' | 'perspective'
export type LightKind = 'sun' | 'point' | 'spot' | 'ambient'
export type Align = 'left' | 'center' | 'right'
export type RigidbodyKind = 'none' | 'dynamic' | 'kinematic' | 'static'
export type ColliderKind = 'none' | 'box' | 'sphere' | 'capsule' | 'cylinder'

export const KEYS = [
  ...['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M'],
  ...['N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z'],
  ...['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'],
  ...['Space', 'Enter', 'Tab', 'Backspace', 'Shift', 'Ctrl', 'Alt', 'Up', 'Down', 'Left', 'Right'],
  ...['Mouse', 'MouseRight'],
] as const

export type Key = (typeof KEYS)[number]

export const SOUNDS = ['blip', 'coin', 'explode', 'hit', 'jump', 'lose', 'score', 'shoot'] as const

// A built-in sound, or a sound file next to game.ts named with its extension.
export type Sound = (typeof SOUNDS)[number] | `${string}.${'wav' | 'mp3' | 'ogg' | 'WAV' | 'MP3' | 'OGG'}`

export interface Point {
  readonly x: number
  readonly y: number
}

export interface Point3 extends Point {
  readonly z: number
}

export type Common = { x: number; y: number; z: number; angle: number; yaw: number; pitch: number; visible: boolean }

export type Visuals = {
  w: number
  h: number
  d: number
  shape: Shape
  color: string
  opacity: number
  image: string
  roughness: number
  metalness: number
  emissive: string
  emissiveIntensity: number
  wireframe: boolean
  castShadow: boolean
  receiveShadow: boolean
  text: string
  size: number
  align: Align
}

export type ModelFields = {
  model: string
  w: number
  h: number
  d: number
  color: string
  opacity: number
  animation: string
  animSpeed: number
  animLoop: boolean
  animTime: number
  castShadow: boolean
  receiveShadow: boolean
}

export type PhysicsFields = {
  rigidbody: RigidbodyKind
  collider: ColliderKind
  trigger: boolean
  colliderSize: Point3 | null
  colliderOffset: Point3
  layer: number
  mask: number
  vx: number
  vy: number
  vz: number
  vYaw: number
  vPitch: number
  vAngle: number
  mass: number
  bounce: number
  friction: number
  linearDrag: number
  angularDrag: number
  gravityScale: number
  lockPositionX: boolean
  lockPositionY: boolean
  lockPositionZ: boolean
  lockRotation: boolean
  lockRotationX: boolean
  lockRotationY: boolean
  lockRotationZ: boolean
  grounded: boolean
  groundedOn: string
}

// Fields only a camera or only a light has; any other entity may use their names for fields of its own.
export type CameraFields = { lens: Lens; fov: number; zoom: number; near: number; far: number }
export type LightFields = { light: LightKind; color: string; power: number; range: number; cone: number }

export type EngineFields = Common & Visuals & ModelFields & PhysicsFields & { hud: boolean; lens: Lens; light: LightKind }

// Symbol.for keeps these markers recognizable across separately bundled copies of this module.
export const CHOICE: unique symbol = Symbol.for('threejam.choice')
export const GROUP: unique symbol = Symbol.for('threejam.group')
export const LIST: unique symbol = Symbol.for('threejam.list')
export const MAYBE: unique symbol = Symbol.for('threejam.maybe')

export interface Choice<T extends string> {
  readonly [CHOICE]: readonly T[]
  readonly initial: T
}

export type Example =
  | number
  | string
  | boolean
  | readonly Example[]
  | { readonly [key: string]: Example }
  | Choice<string>
  | ListOf<Example>
  | Maybe<Example>

export interface ListOf<T extends Example> {
  readonly [LIST]: T
  readonly items: readonly unknown[]
}

export interface Maybe<T extends Example> {
  readonly [MAYBE]: T
}

export type FieldValue = Value | Choice<string> | ListOf<Example> | Maybe<Example>

export type PartInit = Partial<EngineFields> & {
  readonly parts?: never
  readonly lens?: never
  readonly light?: never
  readonly hud?: never
  readonly rigidbody?: never
  readonly collider?: never
  readonly trigger?: never
  readonly [field: string]: FieldValue | undefined
}

export type PartsInit = { readonly [name: string]: PartInit } | readonly PartInit[]

export type EntityInit = Partial<EngineFields> & { readonly parts?: PartsInit; readonly [field: string]: FieldValue | PartsInit | undefined }

export interface Group<I extends EntityInit> {
  readonly [GROUP]: 'list'
  readonly members: readonly I[]
}

export interface Grid<I extends EntityInit> {
  readonly [GROUP]: 'grid'
  readonly rows: readonly (readonly I[])[]
}

export type Entities = Record<string, EntityInit | Group<EntityInit> | Grid<EntityInit>>

// Pixel art as text: each of rows is a row of pixels, top to bottom, where . shows what's behind and every other character is the color palette gives it.
export interface Sprite {
  readonly rows: readonly string[]
  readonly palette?: { readonly [char: string]: string }
}

// The sprites a game draws, by the names an entity's image gives them.
export type Sprites = { readonly [name: string]: Sprite }

export type Fog =
  | { readonly kind?: 'linear'; readonly color?: string; readonly near: number; readonly far: number }
  | { readonly kind: 'exp2'; readonly color?: string; readonly density: number }

// Inference instantiates this with all of Example before it knows T, which would otherwise recurse forever.
type Shaped<T> = [Example] extends [T] ? Value : ShapedEach<T>

type ShapedEach<T> = T extends Choice<infer C>
  ? C
  : T extends ListOf<infer I>
    ? Shaped<I>[]
    : T extends Maybe<infer I>
      ? Shaped<I> | null
      : T extends number
        ? number
        : T extends string
          ? string
          : T extends boolean
            ? boolean
            : { -readonly [K in keyof T]: Shaped<T[K]> }

type Widen<T> = T extends Choice<string> | ListOf<Example> | Maybe<Example>
  ? Shaped<T>
  : T extends boolean
    ? boolean
    : T extends null
      ? Value
      : T extends readonly never[]
        ? Value[]
        : T

// The fields I declares; in an array literal, TypeScript gives each object the others' keys as optional undefined.
type Given<I> = { [F in keyof I]-?: [Exclude<I[F], undefined>] extends [never] ? never : F }[keyof I]

type ShapeField = 'w' | 'h' | 'd' | 'shape' | 'color' | 'opacity' | 'image' | 'roughness' | 'metalness' | 'emissive' | 'emissiveIntensity' | 'wireframe' | 'castShadow' | 'receiveShadow'
type ModelField = 'model' | 'w' | 'h' | 'd' | 'color' | 'opacity' | 'animation' | 'animSpeed' | 'animLoop' | 'animTime' | 'castShadow' | 'receiveShadow'
type PhysicsField =
  | 'rigidbody'
  | 'collider'
  | 'trigger'
  | 'colliderSize'
  | 'colliderOffset'
  | 'layer'
  | 'mask'
  | 'vx'
  | 'vy'
  | 'vz'
  | 'vYaw'
  | 'vPitch'
  | 'vAngle'
  | 'mass'
  | 'bounce'
  | 'friction'
  | 'linearDrag'
  | 'angularDrag'
  | 'gravityScale'
  | 'lockPositionX'
  | 'lockPositionY'
  | 'lockPositionZ'
  | 'lockRotation'
  | 'lockRotationX'
  | 'lockRotationY'
  | 'lockRotationZ'
  | 'grounded'
  | 'groundedOn'

type HasPhysics<I> = [Extract<Given<I>, 'rigidbody' | 'collider'>] extends [never] ? false : true

type ActiveEngineField<I> =
  | keyof Common
  | 'hud'
  | ('text' extends Given<I>
      ? 'text' | 'size' | 'align' | 'color' | 'opacity'
      : 'lens' extends Given<I>
        ? keyof CameraFields
        : 'light' extends Given<I>
          ? keyof LightFields
          : 'model' extends Given<I>
            ? ModelField
            : [Extract<Given<I>, 'w' | 'h' | 'd' | 'shape' | 'color' | 'opacity' | 'image'>] extends [never]
              ? never
              : ShapeField)
  | (HasPhysics<I> extends true ? PhysicsField : never)

type Declared<I extends EntityInit> = {
  [F in Exclude<Given<I>, 'parts'>]: F extends ActiveEngineField<I>
    ? F extends keyof EngineFields
      ? EngineFields[F]
      : Widen<Exclude<I[F], undefined>>
    : Widen<Exclude<I[F], undefined>>
}

type KindFields<I extends EntityInit> = 'text' extends Given<I>
  ? Pick<EngineFields, 'text' | 'size' | 'align' | 'color' | 'opacity' | 'hud'>
  : 'lens' extends Given<I>
    ? CameraFields
    : 'light' extends Given<I>
      ? LightFields
      : 'model' extends Given<I>
        ? Pick<EngineFields, ModelField | 'hud'>
        : [Extract<Given<I>, 'w' | 'h' | 'd' | 'shape' | 'color' | 'opacity' | 'image'>] extends [never]
          ? Pick<EngineFields, 'hud'>
          : Pick<EngineFields, ShapeField | 'hud'>

type OptPhysicsFields<I> = HasPhysics<I> extends true ? Omit<PhysicsFields, 'grounded' | 'groundedOn'> & { readonly grounded: boolean; readonly groundedOn: string } : unknown

type Part<I> = I extends EntityInit ? Omit<Entity<I>, 'hud'> & { readonly hud: boolean } : never

type PartsOf<I extends EntityInit> = I extends { readonly parts: infer P }
  ? { readonly parts: P extends readonly (infer Each)[] ? readonly Part<Each>[] : { readonly [K in keyof P]: Part<P[K]> } }
  : unknown

// Not Value: parts aren't values, and relating typed lists to Value recurses past TypeScript's depth limit.
export type Entity<I extends EntityInit = EntityInit> = Common & { readonly name: string } & (string extends keyof I
    ? { [field: string]: unknown }
    : KindFields<I> & OptPhysicsFields<I> & Declared<I> & PartsOf<I>)

type Member<T> =
  T extends Group<infer I>
    ? readonly Entity<I>[]
    : T extends Grid<infer I>
      ? readonly (readonly Entity<I>[])[]
      : T extends EntityInit
        ? Entity<T>
        : never

export type World<E extends Entities> = { readonly [K in keyof E]: Member<E[K]> }

export type ReadonlyDeep<T> = T extends object ? { readonly [K in keyof T]: ReadonlyDeep<T[K]> } : T

export interface Input {
  held(key: Key): boolean
  pressed(key: Key): boolean
  released(key: Key): boolean
  // Where the mouse is in screen units, the same for the whole tick.
  readonly pointer: Point
  // Relative mouse movement during this tick, in screen units (+x right, +y up).
  readonly pointerDelta: Point
}

export type ContactPhase = 'enter' | 'stay' | 'exit'

export interface ContactEvent {
  readonly phase: ContactPhase
  readonly a: string
  readonly b: string
  readonly normal: Point3
  readonly point: Point3
  readonly depth: number
}

export interface TriggerEvent {
  readonly phase: ContactPhase
  readonly trigger: string
  readonly other: string
}

export type QueryShape =
  | {
      readonly shape: 'box'
      readonly x: number
      readonly y: number
      readonly z: number
      readonly w: number
      readonly h: number
      readonly d: number
      readonly angle?: number
      readonly yaw?: number
      readonly pitch?: number
    }
  | { readonly shape: 'sphere'; readonly x: number; readonly y: number; readonly z: number; readonly radius: number }
  | {
      readonly shape: 'capsule'
      readonly x: number
      readonly y: number
      readonly z: number
      readonly radius: number
      readonly height: number
      readonly angle?: number
      readonly yaw?: number
      readonly pitch?: number
    }
  | {
      readonly shape: 'cylinder'
      readonly x: number
      readonly y: number
      readonly z: number
      readonly radius: number
      readonly height: number
      readonly angle?: number
      readonly yaw?: number
      readonly pitch?: number
    }

export type EntityRef = string | { readonly name: string }

export interface QueryOptions {
  readonly mask?: number
  readonly includeTriggers?: boolean
  readonly ignore?: EntityRef | readonly EntityRef[]
  readonly filter?: (name: string) => boolean
}

export interface RaycastOptions extends QueryOptions {
  readonly maxDistance?: number
}

export interface PickOptions extends RaycastOptions {
  readonly camera?: EntityRef | Omit<Eye, 'name'>
  readonly includeNonColliders?: boolean
}

export interface OverlapHit {
  readonly entity: string
  readonly normal: Point3
  readonly point: Point3
  readonly depth: number
  readonly trigger: boolean
}

export interface RaycastHit {
  readonly entity: string
  readonly point: Point3
  readonly normal: Point3
  readonly distance: number
  readonly trigger: boolean
}

export interface SweepHit {
  readonly entity: string
  readonly point: Point3
  readonly normal: Point3
  readonly distance: number
  readonly fraction: number
  readonly trigger: boolean
}

export interface SlideOptions extends QueryOptions {
  readonly skinWidth?: number
  readonly maxIterations?: number
}

export interface SlideResult {
  readonly position: Point3
  readonly moved: Point3
  readonly hits: readonly SweepHit[]
  readonly grounded: boolean
}

export interface SoundOptions {
  readonly volume?: number
  readonly pitch?: number
  readonly at?: Point3
  readonly range?: number
}

type JointCommon = {
  // The entity the joint holds; group members by their full name, like 'parts[2]'.
  readonly a: string
  // The entity a is joined to; omitted, a is joined to the world.
  readonly b?: string
  // The world point the joint holds at the start, like where a Joint3D would sit.
  readonly anchor?: Point3
  // Offsets in each body's own frame from its entity's origin, in place of anchor.
  readonly anchorA?: Point3
  readonly anchorB?: Point3
  // Whether the linked bodies collide with each other; false unless set.
  readonly collide?: boolean
  readonly enabled?: boolean
}

export type JointInit =
  | (JointCommon & { readonly kind: 'fixed' })
  | (JointCommon & {
      readonly kind: 'hinge'
      // The hinge's axis in the world at the start.
      readonly axis?: Point3
      // The least and most the hinge turns, in radians from its start pose.
      readonly limit?: readonly [min: number, max: number]
      readonly motor?: { readonly speed: number; readonly maxTorque: number }
    })
  | (JointCommon & {
      readonly kind: 'ball'
      // The axis of swing and twist in the world at the start.
      readonly axis?: Point3
      // The cone half-angle the axis may swing by, in radians.
      readonly swing?: number
      // The least and most twist about the axis, in radians from the start.
      readonly twist?: readonly [min: number, max: number]
    })
  | (JointCommon & {
      readonly kind: 'distance'
      readonly length?: number
      readonly min?: number
      readonly max?: number
      readonly stiffness?: number
    })

export type Joints = { readonly [name: string]: JointInit }

export interface JointState {
  readonly kind: JointInit['kind']
  enabled: boolean
  // A hinge motor's speed in rad/s and its most torque.
  motorSpeed: number
  motorTorque: number
  // A hinge's angle from its start, or a ball's swing and twist.
  readonly angle: number
  readonly swing: number
  readonly twist: number
  // The force the joint last held its bodies with, on a.
  readonly reaction: Point3
  // Takes the bodies' current poses as the joint's rest pose.
  relink(): void
}

export type JointStates = { readonly [name: string]: JointState }

export interface PhysicsOptions {
  // How much of a joint's drift each position pass removes, from 0 to 1.
  readonly jointBias?: number
}

export interface Context {
  readonly tick: number
  readonly dt: number
  readonly input: Input
  readonly contacts: readonly ContactEvent[]
  readonly triggers: readonly TriggerEvent[]
  random(): number
  print(...values: unknown[]): void
  play(sound: Sound, options?: SoundOptions): void
  // at is a world point; off center, the force also turns the body.
  applyForce(entity: EntityRef, force: Point3, at?: Point3): void
  applyImpulse(entity: EntityRef, impulse: Point3, at?: Point3): void
  applyTorque(entity: EntityRef, torque: Point3): void
  readonly joints: JointStates
  overlap(shape: QueryShape, options?: QueryOptions): readonly OverlapHit[]
  raycast(origin: Point3, direction: Point3, options?: RaycastOptions): RaycastHit | null
  raycastAll(origin: Point3, direction: Point3, options?: RaycastOptions): readonly RaycastHit[]
  sweep(shape: QueryShape, displacement: Point3, options?: QueryOptions): SweepHit | null
  slide(shape: QueryShape, displacement: Point3, options?: SlideOptions): SlideResult
  moveAndSlide(entity: EntityRef, displacement: Point3, options?: SlideOptions): SlideResult
  // The hit's distance runs along the camera's ray from ray(camera, point); an orthographic hit behind the camera has a negative distance.
  pick(point?: Point, options?: PickOptions): RaycastHit | null
  modelInfo(name: string): ModelInfo
}

export interface Game<E extends Entities = Entities> {
  title?: string
  background?: string
  gravity?: number | Point3
  pointerLock?: boolean
  fog?: Fog
  sprites?: Sprites
  joints?: Joints
  physics?: PhysicsOptions
  entities: E
  start?(world: World<E>, ctx: Context): void
  update(world: World<E>, ctx: Context): void
}

export type EntitiesOf<G> = G extends Game<infer E> ? E : never

export interface DriverFrame<E extends Entities> {
  readonly world: ReadonlyDeep<World<E>>
  readonly tick: number
  readonly keys: readonly Key[]
  readonly pointer: Point
  readonly pointerDelta: Point
  random(): number
}

// The input for one tick: the keys held during it, where the pointer moves (if it moves), and relative mouse-look delta for this tick.
export interface Controls {
  readonly keys?: Iterable<Key>
  readonly pointer?: Point
  readonly pointerDelta?: Point
}

export type Driver<E extends Entities = Entities> = (frame: DriverFrame<E>) => Iterable<Key> | Controls

export const DRIVER: unique symbol = Symbol.for('threejam.driver')

export interface DriverFactory<E extends Entities = Entities> {
  readonly [DRIVER]: () => Driver<E>
}

export type Drive<E extends Entities = Entities> = Driver<E> | DriverFactory<E>

export function defineDriver<E extends Entities = Entities>(factory: () => Driver<E>): DriverFactory<E> {
  return { [DRIVER]: factory }
}

export function driverFor<E extends Entities>(drive: Drive<E>): Driver<E> {
  return typeof drive === 'function' ? drive : drive[DRIVER]()
}

export function isDrive(value: unknown): value is Drive {
  return typeof value === 'function' || (typeof value === 'object' && value !== null && DRIVER in value && typeof value[DRIVER] === 'function')
}

export interface LogEntry {
  readonly tick: number
  readonly text: string
}

export interface SoundEntry {
  readonly tick: number
  readonly name: string
  readonly volume: number
  readonly pitch: number
  readonly at?: Point3
  readonly range?: number
}

export type EntityState = { readonly name: string } & { readonly [field: string]: Value }

export interface Snapshot {
  readonly tick: number
  readonly entities: readonly EntityState[]
}

// Where an entity or part is in the world, or on the screen when hud is true: a part's place and turn already include its entity's.
type Placed = {
  readonly name: string
  readonly order: number
  readonly x: number
  readonly y: number
  readonly z: number
  readonly angle: number
  readonly yaw: number
  readonly pitch: number
  readonly hud: boolean
  readonly visible: boolean
  readonly color: string
  readonly opacity: number
}

export type Drawable =
  | (Placed & {
      readonly kind: 'shape'
      readonly w: number
      readonly h: number
      readonly d: number
      readonly shape: Shape
      readonly image: string
      readonly roughness: number
      readonly metalness: number
      readonly emissive: string
      readonly emissiveIntensity: number
      readonly wireframe: boolean
      readonly castShadow: boolean
      readonly receiveShadow: boolean
    })
  | (Placed & { readonly kind: 'text'; readonly text: string; readonly size: number; readonly align: Align })
  | (Placed & {
      readonly kind: 'model'
      readonly model: string
      readonly w: number
      readonly h: number
      readonly d: number
      readonly animation: string
      readonly animSpeed: number
      readonly animLoop: boolean
      readonly animTime: number
      readonly castShadow: boolean
      readonly receiveShadow: boolean
    })

// The camera a frame is drawn through.
export type Eye = Readonly<Omit<Common, 'visible'> & CameraFields & { name: string }>

export type Light = Readonly<Common & LightFields & { name: string }>

export function defineGame<E extends Entities>(game: Game<E>): Game<E> {
  return game
}

export function oneOf<const T extends readonly [string, ...string[]]>(options: T, initial: T[number] = options[0]): Choice<T[number]> {
  return { [CHOICE]: options, initial }
}

export function listOf<const T extends Example>(example: T, items: readonly NoInfer<Shaped<T>>[] = []): ListOf<T> {
  return { [LIST]: example, items }
}

export function maybe<const T extends Example>(example: T): Maybe<T> {
  return { [MAYBE]: example }
}

export function group<I extends EntityInit>(count: number, make: (index: number) => I): Group<I> {
  return { [GROUP]: 'list', members: Array.from({ length: wholeCount('group', count) }, (_, index) => make(index)) }
}

export function grid<I extends EntityInit>(rows: number, cols: number, make: (cell: { row: number; col: number }) => I): Grid<I> {
  const width = wholeCount('grid columns', cols)
  return {
    [GROUP]: 'grid',
    rows: Array.from({ length: wholeCount('grid rows', rows) }, (_, row) => Array.from({ length: width }, (_, col) => make({ row, col }))),
  }
}

export function isChoice(value: unknown): value is Choice<string> {
  return typeof value === 'object' && value !== null && CHOICE in value
}

export function isGroup(value: unknown): value is Group<EntityInit> | Grid<EntityInit> {
  return typeof value === 'object' && value !== null && GROUP in value
}

export function isList(value: unknown): value is ListOf<Example> {
  return typeof value === 'object' && value !== null && LIST in value
}

export function isMaybe(value: unknown): value is Maybe<Example> {
  return typeof value === 'object' && value !== null && MAYBE in value
}

function wholeCount(what: string, count: number): number {
  if (!Number.isInteger(count) || count < 0) throw new GameError(`${what} needs a whole number from 0 up, got ${count}`)
  return count
}
