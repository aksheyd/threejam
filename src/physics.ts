// Deterministic 3D rigid body physics, collision detection, raycasting, sweep, slide, and screen picking.
import { eyeOf, storedOf, type Stored } from './entities.ts'
import { GameError, show } from './errors.ts'
import type { Models } from './glb.ts'
import { matrixOf, ray, type Mat3 } from './space.ts'
import type {
  ContactEvent,
  EntityRef,
  Eye,
  OverlapHit,
  PickOptions,
  Point,
  Point3,
  QueryOptions,
  QueryShape,
  RaycastHit,
  RaycastOptions,
  SlideOptions,
  SlideResult,
  SweepHit,
  TriggerEvent,
} from './types.ts'

const SOLVER_ITERATIONS = 6
const PENETRATION_SLOP = 0.0002
const GROUND_THRESHOLD = 0.6
const BOUNCE_THRESHOLD = 0.5
const EPSILON = 1e-9

const ZERO3: Point3 = Object.freeze({ x: 0, y: 0, z: 0 })
const pt = (x: number, y: number, z: number): Point3 => Object.freeze({ x, y, z })

interface Aabb {
  readonly minX: number
  readonly minY: number
  readonly minZ: number
  readonly maxX: number
  readonly maxY: number
  readonly maxZ: number
}

interface BoxShape {
  readonly kind: 'box'
  readonly cx: number
  readonly cy: number
  readonly cz: number
  readonly hx: number
  readonly hy: number
  readonly hz: number
  readonly rot: Mat3
  readonly aabb: Aabb
}

interface SphereShape {
  readonly kind: 'sphere'
  readonly cx: number
  readonly cy: number
  readonly cz: number
  readonly r: number
  readonly aabb: Aabb
}

interface CapsuleShape {
  readonly kind: 'capsule'
  readonly cx: number
  readonly cy: number
  readonly cz: number
  readonly r: number
  readonly halfSeg: number
  readonly ax: number
  readonly ay: number
  readonly az: number
  readonly aabb: Aabb
}

interface CylinderShape {
  readonly kind: 'cylinder'
  readonly cx: number
  readonly cy: number
  readonly cz: number
  readonly r: number
  readonly halfH: number
  readonly ax: number
  readonly ay: number
  readonly az: number
  readonly rot: Mat3
  readonly aabb: Aabb
}

type WorldShape = BoxShape | SphereShape | CapsuleShape | CylinderShape

interface Manifold {
  readonly nx: number
  readonly ny: number
  readonly nz: number
  readonly px: number
  readonly py: number
  readonly pz: number
  readonly depth: number
}

interface RayHitLocal {
  readonly distance: number
  readonly nx: number
  readonly ny: number
  readonly nz: number
}

interface BodySnapshot {
  readonly entity: Stored
  readonly shape: WorldShape
}

export class PhysicsWorld {
  readonly #all: readonly Stored[]
  readonly #byName: ReadonlyMap<string, Stored>
  readonly #models: Models | undefined
  readonly #gravity: Point3
  readonly #forces = new Map<Stored, [number, number, number]>()
  readonly #prevKinematic = new Map<Stored, [number, number, number]>()
  #prevContacts = new Map<string, { readonly a: string; readonly b: string }>()
  #prevTriggers = new Map<string, { readonly trigger: string; readonly other: string }>()
  #contacts: readonly ContactEvent[] = Object.freeze([])
  #triggers: readonly TriggerEvent[] = Object.freeze([])
  readonly #hasPhysics: boolean

  constructor(all: readonly Stored[], byName: ReadonlyMap<string, Stored>, gravity: Point3, models: Models | undefined) {
    this.#all = all
    this.#byName = byName
    this.#gravity = gravity
    this.#models = models
    this.#hasPhysics = all.some((entity) => entity.owner === undefined && entity.hasPhysics)
  }

  get contacts(): readonly ContactEvent[] {
    return this.#contacts
  }

  get triggers(): readonly TriggerEvent[] {
    return this.#triggers
  }

  applyForce(ref: EntityRef, force: Point3): void {
    const entity = this.#resolveBody(ref, 'applyForce')
    const f = checkVec3(force, 'force')
    const cur = this.#forces.get(entity)
    if (cur) {
      cur[0] += f.x
      cur[1] += f.y
      cur[2] += f.z
    } else {
      this.#forces.set(entity, [f.x, f.y, f.z])
    }
  }

  applyImpulse(ref: EntityRef, impulse: Point3): void {
    const entity = this.#resolveBody(ref, 'applyImpulse')
    const j = checkVec3(impulse, 'impulse')
    const e = entity.engine
    if (e.rigidbody !== 'dynamic') return
    const invMass = 1 / e.mass
    if (!e.lockPositionX) e.vx += j.x * invMass
    if (!e.lockPositionY) e.vy += j.y * invMass
    if (!e.lockPositionZ) e.vz += j.z * invMass
  }

  step(dt: number): void {
    if (!this.#hasPhysics) {
      this.#forces.clear()
      return
    }

    // Carry dynamic bodies standing on a moved kinematic platform.
    for (const entity of this.#all) {
      if (entity.owner !== undefined || !entity.hasPhysics || !entity.engine.visible) continue
      const e = entity.engine
      if (e.rigidbody === 'kinematic') {
        const prev = this.#prevKinematic.get(entity)
        if (prev !== undefined) {
          const dx = e.x - prev[0]
          const dy = e.y - prev[1]
          const dz = e.z - prev[2]
          if (dx !== 0 || dy !== 0 || dz !== 0) {
            for (const rider of this.#all) {
              if (rider.owner !== undefined || !rider.hasPhysics || !rider.engine.visible) continue
              if (rider.engine.rigidbody === 'dynamic' && rider.engine.grounded && rider.engine.groundedOn === entity.name) {
                rider.engine.x += dx
                rider.engine.y += dy
                rider.engine.z += dz
              }
            }
          }
          prev[0] = e.x
          prev[1] = e.y
          prev[2] = e.z
        } else {
          this.#prevKinematic.set(entity, [e.x, e.y, e.z])
        }
      }
    }

    const g = this.#gravity
    // 1. Integrate dynamic bodies.
    for (const entity of this.#all) {
      if (entity.owner !== undefined || !entity.hasPhysics || !entity.engine.visible) continue
      const e = entity.engine
      if (e.rigidbody !== 'dynamic') continue
      const invMass = 1 / e.mass
      const force = this.#forces.get(entity)
      const ax = g.x * e.gravityScale + (force ? force[0] * invMass : 0)
      const ay = g.y * e.gravityScale + (force ? force[1] * invMass : 0)
      const az = g.z * e.gravityScale + (force ? force[2] * invMass : 0)
      if (!e.lockPositionX) e.vx += ax * dt
      else e.vx = 0
      if (!e.lockPositionY) e.vy += ay * dt
      else e.vy = 0
      if (!e.lockPositionZ) e.vz += az * dt
      else e.vz = 0

      if (e.linearDrag > 0) {
        const damp = 1 / (1 + e.linearDrag * dt)
        e.vx *= damp
        e.vy *= damp
        e.vz *= damp
      }

      e.x += e.vx * dt
      e.y += e.vy * dt
      e.z += e.vz * dt

      if (e.lockRotation) {
        e.vYaw = 0
        e.vPitch = 0
        e.vAngle = 0
      } else {
        if (e.angularDrag > 0) {
          const adamp = 1 / (1 + e.angularDrag * dt)
          e.vYaw *= adamp
          e.vPitch *= adamp
          e.vAngle *= adamp
        }
        if (e.lockRotationY) e.vYaw = 0
        else e.yaw += e.vYaw * dt
        if (e.lockRotationX) e.vPitch = 0
        else e.pitch += e.vPitch * dt
        if (e.lockRotationZ) e.vAngle = 0
        else e.angle += e.vAngle * dt
      }
      e.grounded = false
      e.groundedOn = ''
    }
    this.#forces.clear()

    // 2. Gather active colliders in deterministic entity order.
    const bodies: BodySnapshot[] = []
    for (const entity of this.#all) {
      if (entity.owner !== undefined || !entity.hasPhysics || !entity.engine.visible) continue
      if (entity.engine.collider === 'none') continue
      bodies.push({ entity, shape: shapeOfEntity(entity, this.#models) })
    }

    // Track contacts detected during solver or post-solve.
    const nowContacts = new Map<string, ContactEvent>()
    const nowTriggers = new Map<string, TriggerEvent>()

    // 3. Iterative rigid body solver for solid pairs.
    for (let iter = 0; iter < SOLVER_ITERATIONS; iter++) {
      for (let i = 0; i < bodies.length; i++) {
        const aSnap = bodies[i]
        const ea = aSnap.entity.engine
        if (ea.trigger) continue
        for (let j = i + 1; j < bodies.length; j++) {
          const bSnap = bodies[j]
          const eb = bSnap.entity.engine
          if (eb.trigger) continue
          if (!layersMatch(ea.layer, ea.mask, eb.layer, eb.mask)) continue
          const aDyn = ea.rigidbody === 'dynamic'
          const bDyn = eb.rigidbody === 'dynamic'
          if (!aDyn && !bDyn) continue
          if (!aabbOverlap(bodies[i].shape.aabb, bodies[j].shape.aabb)) continue
          const m = collide(bodies[i].shape, bodies[j].shape)
          if (m === null) continue

          // Record contact during solver pass.
          const key = `${aSnap.entity.order}:${bSnap.entity.order}`
          const prev = this.#prevContacts.get(key)
          nowContacts.set(
            key,
            Object.freeze({
              phase: prev ? 'stay' : 'enter',
              a: aSnap.entity.name,
              b: bSnap.entity.name,
              normal: pt(m.nx, m.ny, m.nz),
              point: pt(m.px, m.py, m.pz),
              depth: m.depth,
            }),
          )

          // Grounded detection: normal points from B to A.
          if (aDyn && m.ny > GROUND_THRESHOLD) {
            ea.grounded = true
            ea.groundedOn = bSnap.entity.name
          }
          if (bDyn && -m.ny > GROUND_THRESHOLD) {
            eb.grounded = true
            eb.groundedOn = aSnap.entity.name
          }

          // Positional correction.
          const invA = aDyn ? 1 / ea.mass : 0
          const invB = bDyn ? 1 / eb.mass : 0
          const invSum = invA + invB
          if (invSum > 0 && m.depth > PENETRATION_SLOP) {
            const corr = (m.depth - PENETRATION_SLOP) / invSum
            if (aDyn) {
              if (!ea.lockPositionX) ea.x += m.nx * corr * invA
              if (!ea.lockPositionY) ea.y += m.ny * corr * invA
              if (!ea.lockPositionZ) ea.z += m.nz * corr * invA
              bodies[i] = { entity: aSnap.entity, shape: shapeOfEntity(aSnap.entity, this.#models) }
            }
            if (bDyn) {
              if (!eb.lockPositionX) eb.x -= m.nx * corr * invB
              if (!eb.lockPositionY) eb.y -= m.ny * corr * invB
              if (!eb.lockPositionZ) eb.z -= m.nz * corr * invB
              bodies[j] = { entity: bSnap.entity, shape: shapeOfEntity(bSnap.entity, this.#models) }
            }
          }

          // Velocity resolution on iteration 0 (and subsequent impulse passes).
          const rvx = ea.vx - eb.vx
          const rvy = ea.vy - eb.vy
          const rvz = ea.vz - eb.vz
          const velAlongNormal = rvx * m.nx + rvy * m.ny + rvz * m.nz
          if (velAlongNormal < 0 && invSum > 0) {
            const rest = Math.abs(velAlongNormal) < BOUNCE_THRESHOLD ? 0 : Math.max(ea.bounce, eb.bounce)
            const jNorm = (-(1 + rest) * velAlongNormal) / invSum
            const ix = jNorm * m.nx
            const iy = jNorm * m.ny
            const iz = jNorm * m.nz
            if (aDyn) {
              if (!ea.lockPositionX) ea.vx += ix * invA
              if (!ea.lockPositionY) ea.vy += iy * invA
              if (!ea.lockPositionZ) ea.vz += iz * invA
            }
            if (bDyn) {
              if (!eb.lockPositionX) eb.vx -= ix * invB
              if (!eb.lockPositionY) eb.vy -= iy * invB
              if (!eb.lockPositionZ) eb.vz -= iz * invB
            }

            // Coulomb friction along tangent.
            const friction = Math.sqrt(ea.friction * eb.friction)
            if (friction > 0) {
              const rvx2 = ea.vx - eb.vx
              const rvy2 = ea.vy - eb.vy
              const rvz2 = ea.vz - eb.vz
              const vn2 = rvx2 * m.nx + rvy2 * m.ny + rvz2 * m.nz
              const tx = rvx2 - m.nx * vn2
              const ty = rvy2 - m.ny * vn2
              const tz = rvz2 - m.nz * vn2
              const tLenSq = tx * tx + ty * ty + tz * tz
              if (tLenSq > 1e-12) {
                const tLen = Math.sqrt(tLenSq)
                const ux = tx / tLen
                const uy = ty / tLen
                const uz = tz / tLen
                let jt = -tLen / invSum
                const maxFriction = jNorm * friction
                if (Math.abs(jt) > maxFriction) jt = -maxFriction
                if (aDyn) {
                  if (!ea.lockPositionX) ea.vx += ux * jt * invA
                  if (!ea.lockPositionY) ea.vy += uy * jt * invA
                  if (!ea.lockPositionZ) ea.vz += uz * jt * invA
                }
                if (bDyn) {
                  if (!eb.lockPositionX) eb.vx -= ux * jt * invB
                  if (!eb.lockPositionY) eb.vy -= uy * jt * invB
                  if (!eb.lockPositionZ) eb.vz -= uz * jt * invB
                }
              }
            }
          }
        }
      }
    }

    // 4. Detect triggers and non-dynamic contacts (e.g. kinematic vs static).
    for (let i = 0; i < bodies.length; i++) {
      const aSnap = bodies[i]
      const ea = aSnap.entity.engine
      for (let j = i + 1; j < bodies.length; j++) {
        const bSnap = bodies[j]
        const eb = bSnap.entity.engine
        if (!layersMatch(ea.layer, ea.mask, eb.layer, eb.mask)) continue
        if (ea.trigger || eb.trigger) {
          if (!aabbOverlap(aSnap.shape.aabb, bSnap.shape.aabb)) continue
          if (collide(aSnap.shape, bSnap.shape) === null) continue
          if (ea.trigger) {
            const key = `${aSnap.entity.order}>${bSnap.entity.order}`
            nowTriggers.set(key, Object.freeze({ phase: this.#prevTriggers.has(key) ? 'stay' : 'enter', trigger: aSnap.entity.name, other: bSnap.entity.name }))
          }
          if (eb.trigger) {
            const key = `${bSnap.entity.order}>${aSnap.entity.order}`
            nowTriggers.set(key, Object.freeze({ phase: this.#prevTriggers.has(key) ? 'stay' : 'enter', trigger: bSnap.entity.name, other: aSnap.entity.name }))
          }
        } else if (ea.rigidbody !== 'dynamic' && eb.rigidbody !== 'dynamic' && (ea.rigidbody === 'kinematic' || eb.rigidbody === 'kinematic')) {
          if (!aabbOverlap(aSnap.shape.aabb, bSnap.shape.aabb)) continue
          const m = collide(aSnap.shape, bSnap.shape)
          if (m === null) continue
          const key = `${aSnap.entity.order}:${bSnap.entity.order}`
          nowContacts.set(
            key,
            Object.freeze({
              phase: this.#prevContacts.has(key) ? 'stay' : 'enter',
              a: aSnap.entity.name,
              b: bSnap.entity.name,
              normal: pt(m.nx, m.ny, m.nz),
              point: pt(m.px, m.py, m.pz),
              depth: m.depth,
            }),
          )
        }
      }
    }

    // 5. Emit exit events for contacts/triggers that ended.
    const contactsOut: ContactEvent[] = [...nowContacts.values()]
    for (const [key, prev] of this.#prevContacts) {
      if (!nowContacts.has(key)) {
        contactsOut.push(Object.freeze({ phase: 'exit', a: prev.a, b: prev.b, normal: ZERO3, point: ZERO3, depth: 0 }))
      }
    }
    const triggersOut: TriggerEvent[] = [...nowTriggers.values()]
    for (const [key, prev] of this.#prevTriggers) {
      if (!nowTriggers.has(key)) {
        triggersOut.push(Object.freeze({ phase: 'exit', trigger: prev.trigger, other: prev.other }))
      }
    }

    this.#prevContacts = new Map([...nowContacts.entries()].map(([k, v]) => [k, { a: v.a, b: v.b }]))
    this.#prevTriggers = new Map([...nowTriggers.entries()].map(([k, v]) => [k, { trigger: v.trigger, other: v.other }]))
    this.#contacts = Object.freeze(contactsOut)
    this.#triggers = Object.freeze(triggersOut)
  }

  overlap(query: QueryShape, options?: QueryOptions): readonly OverlapHit[] {
    const qShape = shapeOfQuery(query)
    const hits: OverlapHit[] = []
    const candidates = this.#queryCandidates(options, false)
    for (const entity of candidates) {
      const shape = shapeOfEntity(entity, this.#models)
      if (!aabbOverlap(qShape.aabb, shape.aabb)) continue
      const m = collide(qShape, shape)
      if (m === null) continue
      hits.push(
        Object.freeze({
          entity: entity.name,
          normal: pt(m.nx, m.ny, m.nz),
          point: pt(m.px, m.py, m.pz),
          depth: m.depth,
          trigger: entity.engine.trigger,
        }),
      )
    }
    return Object.freeze(hits)
  }

  raycast(origin: Point3, direction: Point3, options?: RaycastOptions): RaycastHit | null {
    const hits = this.raycastAll(origin, direction, options)
    return hits[0] ?? null
  }

  raycastAll(origin: Point3, direction: Point3, options?: RaycastOptions): readonly RaycastHit[] {
    const o = checkVec3(origin, 'origin')
    const d = checkVec3(direction, 'direction')
    const len = Math.sqrt(d.x * d.x + d.y * d.y + d.z * d.z)
    if (len < EPSILON) throw new GameError('raycast direction must have non-zero length')
    const dx = d.x / len
    const dy = d.y / len
    const dz = d.z / len
    const maxDist = options?.maxDistance ?? 1000
    if (typeof maxDist !== 'number' || !Number.isFinite(maxDist) || maxDist <= 0) {
      throw new GameError(`maxDistance must be a positive finite number, got ${show(maxDist)}`)
    }
    const candidates = this.#queryCandidates(options, false)
    return raycastCandidates(o, dx, dy, dz, maxDist, candidates, this.#models, true)
  }

  sweep(query: QueryShape, displacement: Point3, options?: QueryOptions): SweepHit | null {
    const qShape = shapeOfQuery(query)
    const disp = checkVec3(displacement, 'displacement')
    const candidates = this.#queryCandidates(options, false)
    const shapes = candidates.map((entity) => ({ entity, shape: shapeOfEntity(entity, this.#models) }))
    return sweepShape(qShape, disp, shapes)
  }

  slide(query: QueryShape, displacement: Point3, options?: SlideOptions): SlideResult {
    const qShape = shapeOfQuery(query)
    const disp = checkVec3(displacement, 'displacement')
    const candidates = this.#queryCandidates(options, false)
    const shapes = candidates.map((entity) => ({ entity, shape: shapeOfEntity(entity, this.#models) }))
    return slideShape(qShape, disp, shapes, options)
  }

  moveAndSlide(ref: EntityRef, displacement: Point3, options?: SlideOptions): SlideResult {
    const entity = this.#resolveBody(ref, 'moveAndSlide')
    if (entity.engine.collider === 'none') throw new GameError(`entity "${entity.name}" has no collider for moveAndSlide`)
    const disp = checkVec3(displacement, 'displacement')
    const startShape = shapeOfEntity(entity, this.#models)
    const ignore = options?.ignore === undefined ? [entity.name] : Array.isArray(options.ignore) ? [...options.ignore, entity.name] : [options.ignore, entity.name]
    const candidates = this.#queryCandidates({ ...options, mask: options?.mask ?? entity.engine.mask, ignore }, false).filter((other) =>
      layersMatch(entity.engine.layer, options?.mask ?? entity.engine.mask, other.engine.layer, other.engine.mask),
    )
    const shapes = candidates.map((other) => ({ entity: other, shape: shapeOfEntity(other, this.#models) }))
    const res = slideShape(startShape, disp, shapes, options)
    entity.engine.x += res.moved.x
    entity.engine.y += res.moved.y
    entity.engine.z += res.moved.z
    entity.engine.grounded = res.grounded
    const groundHit = res.hits.find((h) => h.normal.y > GROUND_THRESHOLD)
    entity.engine.groundedOn = groundHit ? groundHit.entity : ''
    return Object.freeze({
      position: pt(entity.engine.x, entity.engine.y, entity.engine.z),
      moved: res.moved,
      hits: res.hits,
      grounded: res.grounded,
    })
  }

  pick(point: Point, options?: PickOptions): RaycastHit | null {
    if (typeof point !== 'object' || point === null || typeof point.x !== 'number' || !Number.isFinite(point.x) || typeof point.y !== 'number' || !Number.isFinite(point.y)) {
      throw new GameError(`pick point must be { x, y } of finite numbers, got ${show(point)}`)
    }
    const eye = this.#resolveEye(options?.camera)
    const { origin, direction } = ray(eye, point)
    const maxDist = options?.maxDistance ?? 1000
    if (typeof maxDist !== 'number' || !Number.isFinite(maxDist) || maxDist <= 0) {
      throw new GameError(`maxDistance must be a positive finite number, got ${show(maxDist)}`)
    }
    // Orthographic cameras look both behind and ahead along their axis; start the pick ray behind the camera so objects at z=0 in front or behind can be hit.
    const start =
      eye.lens === 'orthographic'
        ? pt(origin.x - direction.x * maxDist, origin.y - direction.y * maxDist, origin.z - direction.z * maxDist)
        : origin
    const limit = eye.lens === 'orthographic' ? maxDist * 2 : maxDist
    const includeNonColliders = options?.includeNonColliders ?? false
    const candidates = this.#queryCandidates(options, includeNonColliders)
    const hits = raycastCandidates(start, direction.x, direction.y, direction.z, limit, candidates, this.#models, !includeNonColliders)
    return hits[0] ?? null
  }

  #resolveBody(ref: EntityRef, what: string): Stored {
    let entity: Stored | undefined
    if (typeof ref === 'string') entity = this.#byName.get(ref)
    else if (typeof ref === 'object' && ref !== null) entity = storedOf(ref) ?? this.#byName.get(ref.name)
    if (entity === undefined) throw new GameError(`${what}: unknown entity ${show(ref)}`)
    if (!entity.hasPhysics) throw new GameError(`${what}: entity "${entity.name}" has no rigidbody or collider`)
    return entity
  }

  #resolveEye(cam: PickOptions['camera']): Eye {
    if (cam === undefined) return eyeOf(this.#all)
    if (typeof cam === 'object' && cam !== null && 'lens' in cam && 'fov' in cam && 'zoom' in cam) {
      return { ...cam, name: '' }
    }
    let entity: Stored | undefined
    if (typeof cam === 'string') entity = this.#byName.get(cam)
    else if (typeof cam === 'object' && cam !== null) entity = storedOf(cam) ?? this.#byName.get(cam.name)
    if (entity === undefined || entity.kind !== 'camera') throw new GameError(`pick: ${show(cam)} is not a camera entity`)
    const { x, y, z, angle, yaw, pitch, lens, fov, zoom, near, far } = entity.engine
    return { name: entity.name, x, y, z, angle, yaw, pitch, lens, fov, zoom, near, far }
  }

  #queryCandidates(options: QueryOptions | undefined, includeNonColliders: boolean): Stored[] {
    const mask = options?.mask ?? 0xffffffff
    const includeTriggers = options?.includeTriggers ?? false
    const ignoreSet = new Set<string>()
    if (options?.ignore !== undefined) {
      const list = Array.isArray(options.ignore) ? options.ignore : [options.ignore]
      for (const item of list) {
        const name = typeof item === 'string' ? item : typeof item === 'object' && item !== null ? item.name : undefined
        if (name !== undefined) ignoreSet.add(name)
      }
    }
    const filter = options?.filter
    const out: Stored[] = []
    for (const entity of this.#all) {
      if (entity.owner !== undefined || !entity.engine.visible) continue
      if (entity.kind === 'camera' || entity.kind === 'light' || entity.engine.hud) continue
      if (ignoreSet.has(entity.name)) continue
      const hasCol = entity.hasPhysics && entity.engine.collider !== 'none'
      if (!hasCol && !includeNonColliders) continue
      if (!hasCol && entity.kind !== 'shape' && entity.kind !== 'model') continue
      if (hasCol) {
        if (entity.engine.trigger && !includeTriggers) continue
        if ((entity.engine.layer & mask) === 0) continue
      }
      if (filter !== undefined && !filter(entity.name)) continue
      out.push(entity)
    }
    return out
  }
}

function layersMatch(layerA: number, maskA: number, layerB: number, maskB: number): boolean {
  return (layerA & maskB) !== 0 && (layerB & maskA) !== 0
}

function checkVec3(v: unknown, what: string): Point3 {
  if (typeof v !== 'object' || v === null) throw new GameError(`${what} must be { x, y, z }, got ${show(v)}`)
  const x = (v as Record<string, unknown>).x
  const y = (v as Record<string, unknown>).y
  const z = (v as Record<string, unknown>).z
  if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y) || typeof z !== 'number' || !Number.isFinite(z)) {
    throw new GameError(`${what} must be { x, y, z } of finite numbers, got ${show(v)}`)
  }
  return pt(x, y, z)
}

function aabbOverlap(a: Aabb, b: Aabb): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY && a.minZ <= b.maxZ && a.maxZ >= b.minZ
}

function shapeOfEntity(entity: Stored, models: Models | undefined): WorldShape {
  const e = entity.engine
  const rot = matrixOf(e)
  const off = e.colliderOffset
  const cx = e.x + rot[0] * off.x + rot[1] * off.y + rot[2] * off.z
  const cy = e.y + rot[3] * off.x + rot[4] * off.y + rot[5] * off.z
  const cz = e.z + rot[6] * off.x + rot[7] * off.y + rot[8] * off.z

  let w = e.w
  let h = e.h
  let d = e.d
  if (entity.hasPhysics && e.colliderSize !== null) {
    w = e.colliderSize.x
    h = e.colliderSize.y
    d = e.colliderSize.z
  } else if (entity.kind === 'model') {
    const info = models?.[e.model]
    if (info && (info.bounds.size.x > 0 || info.bounds.size.y > 0 || info.bounds.size.z > 0)) {
      w = Math.max(1e-4, info.bounds.size.x * e.w)
      h = Math.max(1e-4, info.bounds.size.y * e.h)
      d = Math.max(1e-4, info.bounds.size.z * e.d)
    }
  } else if (entity.kind === 'shape' && (e.shape === 'square' || e.shape === 'circle' || e.shape === 'triangle')) {
    d = Math.min(e.d, 0.01)
  }

  const kind = entity.hasPhysics && e.collider !== 'none' ? e.collider : entity.kind === 'shape' && e.shape === 'sphere' ? 'sphere' : entity.kind === 'shape' && e.shape === 'cylinder' ? 'cylinder' : 'box'

  switch (kind) {
    case 'sphere':
      return makeSphere(cx, cy, cz, Math.max(w, h, d) * 0.5)
    case 'capsule': {
      const r = Math.max(w, d) * 0.5
      const halfSeg = Math.max(0, h * 0.5 - r)
      return makeCapsule(cx, cy, cz, r, halfSeg, rot)
    }
    case 'cylinder':
      return makeCylinder(cx, cy, cz, Math.max(w, d) * 0.5, h * 0.5, rot)
    case 'box':
      return makeBox(cx, cy, cz, w * 0.5, h * 0.5, d * 0.5, rot)
  }
}

function shapeOfQuery(q: QueryShape): WorldShape {
  if (typeof q !== 'object' || q === null) throw new GameError(`query shape must be an object, got ${show(q)}`)
  const cx = q.x
  const cy = q.y
  const cz = q.z
  if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cz)) throw new GameError(`query shape position must be finite numbers, got ${show(q)}`)
  switch (q.shape) {
    case 'sphere':
      if (!(q.radius > 0 && Number.isFinite(q.radius))) throw new GameError(`sphere radius must be positive, got ${show(q.radius)}`)
      return makeSphere(cx, cy, cz, q.radius)
    case 'box': {
      if (!(q.w > 0 && q.h > 0 && q.d > 0 && Number.isFinite(q.w) && Number.isFinite(q.h) && Number.isFinite(q.d))) {
        throw new GameError(`box w, h, d must be positive, got ${show(q)}`)
      }
      const rot = matrixOf({ angle: q.angle ?? 0, yaw: q.yaw ?? 0, pitch: q.pitch ?? 0 })
      return makeBox(cx, cy, cz, q.w * 0.5, q.h * 0.5, q.d * 0.5, rot)
    }
    case 'capsule': {
      if (!(q.radius > 0 && q.height > 0 && Number.isFinite(q.radius) && Number.isFinite(q.height))) {
        throw new GameError(`capsule radius and height must be positive, got ${show(q)}`)
      }
      const rot = matrixOf({ angle: q.angle ?? 0, yaw: q.yaw ?? 0, pitch: q.pitch ?? 0 })
      return makeCapsule(cx, cy, cz, q.radius, Math.max(0, q.height * 0.5 - q.radius), rot)
    }
    case 'cylinder': {
      if (!(q.radius > 0 && q.height > 0 && Number.isFinite(q.radius) && Number.isFinite(q.height))) {
        throw new GameError(`cylinder radius and height must be positive, got ${show(q)}`)
      }
      const rot = matrixOf({ angle: q.angle ?? 0, yaw: q.yaw ?? 0, pitch: q.pitch ?? 0 })
      return makeCylinder(cx, cy, cz, q.radius, q.height * 0.5, rot)
    }
    default:
      throw new GameError(`unknown query shape ${show((q as { shape?: unknown }).shape)}; use "box", "sphere", "capsule", or "cylinder"`)
  }
}

function makeBox(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, rot: Mat3): BoxShape {
  const ex = Math.abs(rot[0]) * hx + Math.abs(rot[1]) * hy + Math.abs(rot[2]) * hz
  const ey = Math.abs(rot[3]) * hx + Math.abs(rot[4]) * hy + Math.abs(rot[5]) * hz
  const ez = Math.abs(rot[6]) * hx + Math.abs(rot[7]) * hy + Math.abs(rot[8]) * hz
  return { kind: 'box', cx, cy, cz, hx, hy, hz, rot, aabb: { minX: cx - ex, minY: cy - ey, minZ: cz - ez, maxX: cx + ex, maxY: cy + ey, maxZ: cz + ez } }
}

function makeSphere(cx: number, cy: number, cz: number, r: number): SphereShape {
  return { kind: 'sphere', cx, cy, cz, r, aabb: { minX: cx - r, minY: cy - r, minZ: cz - r, maxX: cx + r, maxY: cy + r, maxZ: cz + r } }
}

function makeCapsule(cx: number, cy: number, cz: number, r: number, halfSeg: number, rot: Mat3): CapsuleShape {
  const ax = rot[1]
  const ay = rot[4]
  const az = rot[7]
  const ex = Math.abs(ax) * halfSeg + r
  const ey = Math.abs(ay) * halfSeg + r
  const ez = Math.abs(az) * halfSeg + r
  return { kind: 'capsule', cx, cy, cz, r, halfSeg, ax, ay, az, aabb: { minX: cx - ex, minY: cy - ey, minZ: cz - ez, maxX: cx + ex, maxY: cy + ey, maxZ: cz + ez } }
}

function makeCylinder(cx: number, cy: number, cz: number, r: number, halfH: number, rot: Mat3): CylinderShape {
  const ax = rot[1]
  const ay = rot[4]
  const az = rot[7]
  const ex = Math.abs(ax) * halfH + Math.sqrt(Math.max(0, 1 - ax * ax)) * r
  const ey = Math.abs(ay) * halfH + Math.sqrt(Math.max(0, 1 - ay * ay)) * r
  const ez = Math.abs(az) * halfH + Math.sqrt(Math.max(0, 1 - az * az)) * r
  return { kind: 'cylinder', cx, cy, cz, r, halfH, ax, ay, az, rot, aabb: { minX: cx - ex, minY: cy - ey, minZ: cz - ez, maxX: cx + ex, maxY: cy + ey, maxZ: cz + ez } }
}

function translateShape(shape: WorldShape, dx: number, dy: number, dz: number): WorldShape {
  switch (shape.kind) {
    case 'box':
      return makeBox(shape.cx + dx, shape.cy + dy, shape.cz + dz, shape.hx, shape.hy, shape.hz, shape.rot)
    case 'sphere':
      return makeSphere(shape.cx + dx, shape.cy + dy, shape.cz + dz, shape.r)
    case 'capsule': {
      const cx = shape.cx + dx
      const cy = shape.cy + dy
      const cz = shape.cz + dz
      const ex = Math.abs(shape.ax) * shape.halfSeg + shape.r
      const ey = Math.abs(shape.ay) * shape.halfSeg + shape.r
      const ez = Math.abs(shape.az) * shape.halfSeg + shape.r
      return { ...shape, cx, cy, cz, aabb: { minX: cx - ex, minY: cy - ey, minZ: cz - ez, maxX: cx + ex, maxY: cy + ey, maxZ: cz + ez } }
    }
    case 'cylinder':
      return makeCylinder(shape.cx + dx, shape.cy + dy, shape.cz + dz, shape.r, shape.halfH, shape.rot)
  }
}

function flip(m: Manifold | null): Manifold | null {
  return m === null ? null : { nx: -m.nx, ny: -m.ny, nz: -m.nz, px: m.px, py: m.py, pz: m.pz, depth: m.depth }
}

// Returns manifold with normal pointing from B to A.
function collide(a: WorldShape, b: WorldShape): Manifold | null {
  switch (a.kind) {
    case 'sphere':
      switch (b.kind) {
        case 'sphere':
          return sphereSphere(a, b)
        case 'box':
          return sphereBox(a, b)
        case 'capsule':
          return sphereCapsule(a, b)
        case 'cylinder':
          return sphereCylinder(a, b)
      }
    case 'box':
      switch (b.kind) {
        case 'sphere':
          return flip(sphereBox(b, a))
        case 'box':
          return boxBox(a, b)
        case 'capsule':
          return flip(capsuleBox(b, a))
        case 'cylinder':
          return boxCylinder(a, b)
      }
    case 'capsule':
      switch (b.kind) {
        case 'sphere':
          return flip(sphereCapsule(b, a))
        case 'box':
          return capsuleBox(a, b)
        case 'capsule':
          return capsuleCapsule(a, b)
        case 'cylinder':
          return capsuleCylinder(a, b)
      }
    case 'cylinder':
      switch (b.kind) {
        case 'sphere':
          return flip(sphereCylinder(b, a))
        case 'box':
          return flip(boxCylinder(b, a))
        case 'capsule':
          return flip(capsuleCylinder(b, a))
        case 'cylinder':
          return cylinderCylinder(a, b)
      }
  }
}

function sphereSphere(a: SphereShape, b: SphereShape): Manifold | null {
  const dx = a.cx - b.cx
  const dy = a.cy - b.cy
  const dz = a.cz - b.cz
  const sumR = a.r + b.r
  const distSq = dx * dx + dy * dy + dz * dz
  if (distSq >= sumR * sumR) return null
  const dist = Math.sqrt(distSq)
  if (dist < EPSILON) return { nx: 0, ny: 1, nz: 0, px: b.cx, py: b.cy + b.r, pz: b.cz, depth: sumR }
  const nx = dx / dist
  const ny = dy / dist
  const nz = dz / dist
  const depth = sumR - dist
  return { nx, ny, nz, px: b.cx + nx * b.r, py: b.cy + ny * b.r, pz: b.cz + nz * b.r, depth }
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function sphereBox(s: SphereShape, b: BoxShape): Manifold | null {
  const r = b.rot
  const dx = s.cx - b.cx
  const dy = s.cy - b.cy
  const dz = s.cz - b.cz
  // Sphere center in box local space (multiply by R^T).
  const lx = r[0] * dx + r[3] * dy + r[6] * dz
  const ly = r[1] * dx + r[4] * dy + r[7] * dz
  const lz = r[2] * dx + r[5] * dy + r[8] * dz
  const qx = clamp(lx, -b.hx, b.hx)
  const qy = clamp(ly, -b.hy, b.hy)
  const qz = clamp(lz, -b.hz, b.hz)
  const ex = lx - qx
  const ey = ly - qy
  const ez = lz - qz
  const distSq = ex * ex + ey * ey + ez * ez
  if (distSq >= s.r * s.r) return null
  let lnx: number
  let lny: number
  let lnz: number
  let depth: number
  if (distSq > 1e-12) {
    const dist = Math.sqrt(distSq)
    lnx = ex / dist
    lny = ey / dist
    lnz = ez / dist
    depth = s.r - dist
  } else {
    // Center inside box: push out along nearest face.
    const penX = b.hx - Math.abs(lx)
    const penY = b.hy - Math.abs(ly)
    const penZ = b.hz - Math.abs(lz)
    if (penX <= penY && penX <= penZ) {
      lnx = lx >= 0 ? 1 : -1
      lny = 0
      lnz = 0
      depth = penX + s.r
    } else if (penY <= penZ) {
      lnx = 0
      lny = ly >= 0 ? 1 : -1
      lnz = 0
      depth = penY + s.r
    } else {
      lnx = 0
      lny = 0
      lnz = lz >= 0 ? 1 : -1
      depth = penZ + s.r
    }
  }
  const nx = r[0] * lnx + r[1] * lny + r[2] * lnz
  const ny = r[3] * lnx + r[4] * lny + r[5] * lnz
  const nz = r[6] * lnx + r[7] * lny + r[8] * lnz
  const px = b.cx + r[0] * qx + r[1] * qy + r[2] * qz
  const py = b.cy + r[3] * qx + r[4] * qy + r[5] * qz
  const pz = b.cz + r[6] * qx + r[7] * qy + r[8] * qz
  return { nx, ny, nz, px, py, pz, depth }
}

function boxBox(a: BoxShape, b: BoxShape): Manifold | null {
  const ra = a.rot
  const rb = b.rot
  // Axis vectors of A and B (columns of row-major matrices).
  const ax0 = ra[0], ay0 = ra[3], az0 = ra[6]
  const ax1 = ra[1], ay1 = ra[4], az1 = ra[7]
  const ax2 = ra[2], ay2 = ra[5], az2 = ra[8]
  const bx0 = rb[0], by0 = rb[3], bz0 = rb[6]
  const bx1 = rb[1], by1 = rb[4], bz1 = rb[7]
  const bx2 = rb[2], by2 = rb[5], bz2 = rb[8]
  const axesA: readonly [number, number, number][] = [[ax0, ay0, az0], [ax1, ay1, az1], [ax2, ay2, az2]]
  const axesB: readonly [number, number, number][] = [[bx0, by0, bz0], [bx1, by1, bz1], [bx2, by2, bz2]]

  const tx = a.cx - b.cx
  const ty = a.cy - b.cy
  const tz = a.cz - b.cz

  let minPen = Number.POSITIVE_INFINITY
  let bestNx = 0
  let bestNy = 1
  let bestNz = 0

  const testAxis = (lx: number, ly: number, lz: number, isEdge: boolean): boolean => {
    const lenSq = lx * lx + ly * ly + lz * lz
    if (lenSq < 1e-12) return true
    const invLen = 1 / Math.sqrt(lenSq)
    const ux = lx * invLen
    const uy = ly * invLen
    const uz = lz * invLen
    const projA =
      Math.abs(ux * ax0 + uy * ay0 + uz * az0) * a.hx +
      Math.abs(ux * ax1 + uy * ay1 + uz * az1) * a.hy +
      Math.abs(ux * ax2 + uy * ay2 + uz * az2) * a.hz
    const projB =
      Math.abs(ux * bx0 + uy * by0 + uz * bz0) * b.hx +
      Math.abs(ux * bx1 + uy * by1 + uz * bz1) * b.hy +
      Math.abs(ux * bx2 + uy * by2 + uz * bz2) * b.hz
    const dist = tx * ux + ty * uy + tz * uz
    const pen = projA + projB - Math.abs(dist)
    if (pen <= 0) return false
    // Slight bias favoring face axes over edge axes avoids jitter on flat resting surfaces.
    const scored = isEdge ? pen * 1.05 + 1e-4 : pen
    if (scored < minPen) {
      minPen = pen
      const sign = dist >= 0 ? 1 : -1
      bestNx = ux * sign
      bestNy = uy * sign
      bestNz = uz * sign
    }
    return true
  }

  for (let i = 0; i < 3; i++) if (!testAxis(axesA[i][0], axesA[i][1], axesA[i][2], false)) return null
  for (let i = 0; i < 3; i++) if (!testAxis(axesB[i][0], axesB[i][1], axesB[i][2], false)) return null
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const cx = axesA[i][1] * axesB[j][2] - axesA[i][2] * axesB[j][1]
      const cy = axesA[i][2] * axesB[j][0] - axesA[i][0] * axesB[j][2]
      const cz = axesA[i][0] * axesB[j][1] - axesA[i][1] * axesB[j][0]
      if (!testAxis(cx, cy, cz, true)) return null
    }
  }
  // Approximate contact point on B's face closest to A's center.
  const dx = a.cx - b.cx
  const dy = a.cy - b.cy
  const dz = a.cz - b.cz
  const lbx = clamp(rb[0] * dx + rb[3] * dy + rb[6] * dz, -b.hx, b.hx)
  const lby = clamp(rb[1] * dx + rb[4] * dy + rb[7] * dz, -b.hy, b.hy)
  const lbz = clamp(rb[2] * dx + rb[5] * dy + rb[8] * dz, -b.hz, b.hz)
  const px = b.cx + rb[0] * lbx + rb[1] * lby + rb[2] * lbz
  const py = b.cy + rb[3] * lbx + rb[4] * lby + rb[5] * lbz
  const pz = b.cz + rb[6] * lbx + rb[7] * lby + rb[8] * lbz
  return { nx: bestNx, ny: bestNy, nz: bestNz, px, py, pz, depth: minPen }
}

function sphereCapsule(s: SphereShape, c: CapsuleShape): Manifold | null {
  const dx = s.cx - c.cx
  const dy = s.cy - c.cy
  const dz = s.cz - c.cz
  const t = clamp(dx * c.ax + dy * c.ay + dz * c.az, -c.halfSeg, c.halfSeg)
  const qx = c.cx + c.ax * t
  const qy = c.cy + c.ay * t
  const qz = c.cz + c.az * t
  return sphereSphere(s, makeSphere(qx, qy, qz, c.r))
}

function capsuleBox(c: CapsuleShape, b: BoxShape): Manifold | null {
  // Work in box local space. Find the point on the capsule segment closest to the box.
  const r = b.rot
  const dx = c.cx - b.cx
  const dy = c.cy - b.cy
  const dz = c.cz - b.cz
  const lcx = r[0] * dx + r[3] * dy + r[6] * dz
  const lcy = r[1] * dx + r[4] * dy + r[7] * dz
  const lcz = r[2] * dx + r[5] * dy + r[8] * dz
  const lax = r[0] * c.ax + r[3] * c.ay + r[6] * c.az
  const lay = r[1] * c.ax + r[4] * c.ay + r[7] * c.az
  const laz = r[2] * c.ax + r[5] * c.ay + r[8] * c.az

  // Sample the segment at its closest projection to the box, plus refined endpoints.
  // Project segment onto box by iteratively clamping segment point to box and box point to segment.
  let t = clamp(-(lcx * lax + lcy * lay + lcz * laz), -c.halfSeg, c.halfSeg)
  for (let i = 0; i < 3; i++) {
    const sx = lcx + lax * t
    const sy = lcy + lay * t
    const sz = lcz + laz * t
    const qx = clamp(sx, -b.hx, b.hx)
    const qy = clamp(sy, -b.hy, b.hy)
    const qz = clamp(sz, -b.hz, b.hz)
    t = clamp((qx - lcx) * lax + (qy - lcy) * lay + (qz - lcz) * laz, -c.halfSeg, c.halfSeg)
  }
  const sx = c.cx + c.ax * t
  const sy = c.cy + c.ay * t
  const sz = c.cz + c.az * t
  return sphereBox(makeSphere(sx, sy, sz, c.r), b)
}

function capsuleCapsule(a: CapsuleShape, b: CapsuleShape): Manifold | null {
  const p1x = a.cx - a.ax * a.halfSeg
  const p1y = a.cy - a.ay * a.halfSeg
  const p1z = a.cz - a.az * a.halfSeg
  const d1x = a.ax * 2 * a.halfSeg
  const d1y = a.ay * 2 * a.halfSeg
  const d1z = a.az * 2 * a.halfSeg
  const p2x = b.cx - b.ax * b.halfSeg
  const p2y = b.cy - b.ay * b.halfSeg
  const p2z = b.cz - b.az * b.halfSeg
  const d2x = b.ax * 2 * b.halfSeg
  const d2y = b.ay * 2 * b.halfSeg
  const d2z = b.az * 2 * b.halfSeg
  const rx = p1x - p2x
  const ry = p1y - p2y
  const rz = p1z - p2z
  const len1 = d1x * d1x + d1y * d1y + d1z * d1z
  const len2 = d2x * d2x + d2y * d2y + d2z * d2z
  const f = d2x * rx + d2y * ry + d2z * rz
  let s = 0
  let t = 0
  if (len1 <= 1e-12 && len2 <= 1e-12) {
    s = 0
    t = 0
  } else if (len1 <= 1e-12) {
    s = 0
    t = clamp(f / len2, 0, 1)
  } else {
    const c = d1x * rx + d1y * ry + d1z * rz
    if (len2 <= 1e-12) {
      t = 0
      s = clamp(-c / len1, 0, 1)
    } else {
      const bDot = d1x * d2x + d1y * d2y + d1z * d2z
      const denom = len1 * len2 - bDot * bDot
      s = denom !== 0 ? clamp((bDot * f - c * len2) / denom, 0, 1) : 0
      t = (bDot * s + f) / len2
      if (t < 0) {
        t = 0
        s = clamp(-c / len1, 0, 1)
      } else if (t > 1) {
        t = 1
        s = clamp((bDot - c) / len1, 0, 1)
      }
    }
  }
  return sphereSphere(makeSphere(p1x + d1x * s, p1y + d1y * s, p1z + d1z * s, a.r), makeSphere(p2x + d2x * t, p2y + d2y * t, p2z + d2z * t, b.r))
}

function sphereCylinder(s: SphereShape, c: CylinderShape): Manifold | null {
  const r = c.rot
  const dx = s.cx - c.cx
  const dy = s.cy - c.cy
  const dz = s.cz - c.cz
  const lx = r[0] * dx + r[3] * dy + r[6] * dz
  const ly = r[1] * dx + r[4] * dy + r[7] * dz
  const lz = r[2] * dx + r[5] * dy + r[8] * dz
  const radSq = lx * lx + lz * lz
  const rad = Math.sqrt(radSq)
  const qy = clamp(ly, -c.halfH, c.halfH)
  const scale = rad > c.r ? c.r / rad : 1
  const qx = lx * scale
  const qz = lz * scale
  const ex = lx - qx
  const ey = ly - qy
  const ez = lz - qz
  const distSq = ex * ex + ey * ey + ez * ez
  if (distSq >= s.r * s.r) return null
  let lnx: number
  let lny: number
  let lnz: number
  let depth: number
  if (distSq > 1e-12) {
    const dist = Math.sqrt(distSq)
    lnx = ex / dist
    lny = ey / dist
    lnz = ez / dist
    depth = s.r - dist
  } else {
    const penR = c.r - rad
    const penY = c.halfH - Math.abs(ly)
    if (penY <= penR) {
      lnx = 0
      lny = ly >= 0 ? 1 : -1
      lnz = 0
      depth = penY + s.r
    } else if (rad > 1e-12) {
      lnx = lx / rad
      lny = 0
      lnz = lz / rad
      depth = penR + s.r
    } else {
      lnx = 1
      lny = 0
      lnz = 0
      depth = penR + s.r
    }
  }
  const nx = r[0] * lnx + r[1] * lny + r[2] * lnz
  const ny = r[3] * lnx + r[4] * lny + r[5] * lnz
  const nz = r[6] * lnx + r[7] * lny + r[8] * lnz
  const px = c.cx + r[0] * qx + r[1] * qy + r[2] * qz
  const py = c.cy + r[3] * qx + r[4] * qy + r[5] * qz
  const pz = c.cz + r[6] * qx + r[7] * qy + r[8] * qz
  return { nx, ny, nz, px, py, pz, depth }
}

function capsuleCylinder(cap: CapsuleShape, cyl: CylinderShape): Manifold | null {
  // Approximate by sampling closest points along capsule segment against cylinder.
  let best: Manifold | null = null
  const samples = cap.halfSeg > 0 ? [-1, -0.5, 0, 0.5, 1] : [0]
  for (const s of samples) {
    const m = sphereCylinder(makeSphere(cap.cx + cap.ax * cap.halfSeg * s, cap.cy + cap.ay * cap.halfSeg * s, cap.cz + cap.az * cap.halfSeg * s, cap.r), cyl)
    if (m !== null && (best === null || m.depth > best.depth)) best = m
  }
  return best
}

function boxCylinder(b: BoxShape, c: CylinderShape): Manifold | null {
  // Closest point on box toward cylinder axis, then test as sphere/box against cylinder.
  const rb = b.rot
  const dx = c.cx - b.cx
  const dy = c.cy - b.cy
  const dz = c.cz - b.cz
  const lx = clamp(rb[0] * dx + rb[3] * dy + rb[6] * dz, -b.hx, b.hx)
  const ly = clamp(rb[1] * dx + rb[4] * dy + rb[7] * dz, -b.hy, b.hy)
  const lz = clamp(rb[2] * dx + rb[5] * dy + rb[8] * dz, -b.hz, b.hz)
  const qx = b.cx + rb[0] * lx + rb[1] * ly + rb[2] * lz
  const qy = b.cy + rb[3] * lx + rb[4] * ly + rb[5] * lz
  const qz = b.cz + rb[6] * lx + rb[7] * ly + rb[8] * lz
  const m = sphereCylinder(makeSphere(qx, qy, qz, 1e-4), c)
  if (m !== null) return m
  // Also test cylinder center projected onto box.
  return flip(sphereBox(makeSphere(c.cx, c.cy, c.cz, Math.min(c.r, c.halfH)), b))
}

function cylinderCylinder(a: CylinderShape, b: CylinderShape): Manifold | null {
  // Upright cylinders are the common case: exact radial + vertical overlap.
  if (Math.abs(a.ay) > 0.999 && Math.abs(b.ay) > 0.999) {
    const dx = a.cx - b.cx
    const dy = a.cy - b.cy
    const dz = a.cz - b.cz
    const penY = a.halfH + b.halfH - Math.abs(dy)
    if (penY <= 0) return null
    const radSq = dx * dx + dz * dz
    const sumR = a.r + b.r
    if (radSq >= sumR * sumR) return null
    const rad = Math.sqrt(radSq)
    const penR = sumR - rad
    if (penY <= penR) {
      const ny = dy >= 0 ? 1 : -1
      return { nx: 0, ny, nz: 0, px: (a.cx + b.cx) * 0.5, py: b.cy + ny * b.halfH, pz: (a.cz + b.cz) * 0.5, depth: penY }
    }
    const nx = rad > EPSILON ? dx / rad : 1
    const nz = rad > EPSILON ? dz / rad : 0
    return { nx, ny: 0, nz, px: b.cx + nx * b.r, py: (a.cy + b.cy) * 0.5, pz: b.cz + nz * b.r, depth: penR }
  }
  return capsuleCylinder(makeCapsule(a.cx, a.cy, a.cz, a.r, Math.max(0, a.halfH - a.r), a.rot), b)
}

function raycastCandidates(
  origin: Point3,
  dx: number,
  dy: number,
  dz: number,
  maxDist: number,
  candidates: readonly Stored[],
  models: Models | undefined,
  onlyColliders: boolean,
): readonly RaycastHit[] {
  const hits: RaycastHit[] = []
  for (const entity of candidates) {
    const shape = shapeOfEntity(entity, models)
    if (!rayAabb(origin, dx, dy, dz, maxDist, shape.aabb)) continue
    const hit = rayShape(origin, dx, dy, dz, maxDist, shape)
    if (hit === null) continue
    hits.push(
      Object.freeze({
        entity: entity.name,
        point: pt(origin.x + dx * hit.distance, origin.y + dy * hit.distance, origin.z + dz * hit.distance),
        normal: pt(hit.nx, hit.ny, hit.nz),
        distance: hit.distance,
        trigger: onlyColliders || entity.hasPhysics ? entity.engine.trigger : false,
      }),
    )
  }
  hits.sort((a, b) => a.distance - b.distance)
  return Object.freeze(hits)
}

function rayAabb(o: Point3, dx: number, dy: number, dz: number, maxDist: number, a: Aabb): boolean {
  let tmin = 0
  let tmax = maxDist
  const axes: readonly [number, number, number, number][] = [
    [o.x, dx, a.minX, a.maxX],
    [o.y, dy, a.minY, a.maxY],
    [o.z, dz, a.minZ, a.maxZ],
  ]
  for (const [orig, dir, min, max] of axes) {
    if (Math.abs(dir) < 1e-12) {
      if (orig < min || orig > max) return false
    } else {
      const inv = 1 / dir
      let t1 = (min - orig) * inv
      let t2 = (max - orig) * inv
      if (t1 > t2) [t1, t2] = [t2, t1]
      if (t1 > tmin) tmin = t1
      if (t2 < tmax) tmax = t2
      if (tmin > tmax) return false
    }
  }
  return true
}

function rayShape(o: Point3, dx: number, dy: number, dz: number, maxDist: number, shape: WorldShape): RayHitLocal | null {
  switch (shape.kind) {
    case 'sphere':
      return raySphere(o, dx, dy, dz, maxDist, shape)
    case 'box':
      return rayBox(o, dx, dy, dz, maxDist, shape)
    case 'capsule':
      return rayCapsule(o, dx, dy, dz, maxDist, shape)
    case 'cylinder':
      return rayCylinder(o, dx, dy, dz, maxDist, shape)
  }
}

function raySphere(o: Point3, dx: number, dy: number, dz: number, maxDist: number, s: SphereShape): RayHitLocal | null {
  const ox = o.x - s.cx
  const oy = o.y - s.cy
  const oz = o.z - s.cz
  const b = ox * dx + oy * dy + oz * dz
  const c = ox * ox + oy * oy + oz * oz - s.r * s.r
  if (c <= 0) {
    const len = Math.sqrt(ox * ox + oy * oy + oz * oz)
    return len > EPSILON ? { distance: 0, nx: ox / len, ny: oy / len, nz: oz / len } : { distance: 0, nx: -dx, ny: -dy, nz: -dz }
  }
  if (b > 0) return null
  const disc = b * b - c
  if (disc < 0) return null
  const t = -b - Math.sqrt(disc)
  if (t < 0 || t > maxDist) return null
  const hx = ox + dx * t
  const hy = oy + dy * t
  const hz = oz + dz * t
  const invR = 1 / s.r
  return { distance: t, nx: hx * invR, ny: hy * invR, nz: hz * invR }
}

function rayBox(o: Point3, dx: number, dy: number, dz: number, maxDist: number, b: BoxShape): RayHitLocal | null {
  const r = b.rot
  const tx = o.x - b.cx
  const ty = o.y - b.cy
  const tz = o.z - b.cz
  const lo = [r[0] * tx + r[3] * ty + r[6] * tz, r[1] * tx + r[4] * ty + r[7] * tz, r[2] * tx + r[5] * ty + r[8] * tz]
  const ld = [r[0] * dx + r[3] * dy + r[6] * dz, r[1] * dx + r[4] * dy + r[7] * dz, r[2] * dx + r[5] * dy + r[8] * dz]
  const h = [b.hx, b.hy, b.hz]
  let tmin = 0
  let tmax = maxDist
  let hitAxis = -1
  let hitSign = 1
  for (let i = 0; i < 3; i++) {
    if (Math.abs(ld[i]) < 1e-12) {
      if (lo[i] < -h[i] || lo[i] > h[i]) return null
    } else {
      const inv = 1 / ld[i]
      let t1 = (-h[i] - lo[i]) * inv
      let t2 = (h[i] - lo[i]) * inv
      let sign = -1
      if (t1 > t2) {
        ;[t1, t2] = [t2, t1]
        sign = 1
      }
      if (t1 > tmin) {
        tmin = t1
        hitAxis = i
        hitSign = sign
      }
      if (t2 < tmax) tmax = t2
      if (tmin > tmax) return null
    }
  }
  const ln = [0, 0, 0]
  if (hitAxis >= 0) ln[hitAxis] = hitSign
  else ln[1] = 1
  const nx = r[0] * ln[0] + r[1] * ln[1] + r[2] * ln[2]
  const ny = r[3] * ln[0] + r[4] * ln[1] + r[5] * ln[2]
  const nz = r[6] * ln[0] + r[7] * ln[1] + r[8] * ln[2]
  return { distance: tmin, nx, ny, nz }
}

function rayCylinder(o: Point3, dx: number, dy: number, dz: number, maxDist: number, c: CylinderShape): RayHitLocal | null {
  const r = c.rot
  const tx = o.x - c.cx
  const ty = o.y - c.cy
  const tz = o.z - c.cz
  const ox = r[0] * tx + r[3] * ty + r[6] * tz
  const oy = r[1] * tx + r[4] * ty + r[7] * tz
  const oz = r[2] * tx + r[5] * ty + r[8] * tz
  const vx = r[0] * dx + r[3] * dy + r[6] * dz
  const vy = r[1] * dx + r[4] * dy + r[7] * dz
  const vz = r[2] * dx + r[5] * dy + r[8] * dz
  let bestT = maxDist + 1
  let lnx = 0
  let lny = 0
  let lnz = 0
  // Side wall.
  const a = vx * vx + vz * vz
  if (a > 1e-12) {
    const b = ox * vx + oz * vz
    const cc = ox * ox + oz * oz - c.r * c.r
    const disc = b * b - a * cc
    if (disc >= 0) {
      const t = (-b - Math.sqrt(disc)) / a
      if (t >= 0 && t <= maxDist) {
        const y = oy + vy * t
        if (y >= -c.halfH && y <= c.halfH) {
          bestT = t
          lnx = (ox + vx * t) / c.r
          lny = 0
          lnz = (oz + vz * t) / c.r
        }
      }
    }
  }
  // Top and bottom caps.
  if (Math.abs(vy) > 1e-12) {
    for (const capSign of [-1, 1]) {
      const t = (capSign * c.halfH - oy) / vy
      if (t >= 0 && t < bestT && t <= maxDist) {
        const hx = ox + vx * t
        const hz = oz + vz * t
        if (hx * hx + hz * hz <= c.r * c.r) {
          bestT = t
          lnx = 0
          lny = capSign
          lnz = 0
        }
      }
    }
  }
  if (bestT > maxDist) return null
  return {
    distance: bestT,
    nx: r[0] * lnx + r[1] * lny + r[2] * lnz,
    ny: r[3] * lnx + r[4] * lny + r[5] * lnz,
    nz: r[6] * lnx + r[7] * lny + r[8] * lnz,
  }
}

function rayCapsule(o: Point3, dx: number, dy: number, dz: number, maxDist: number, c: CapsuleShape): RayHitLocal | null {
  let best: RayHitLocal | null = null
  const capA = raySphere(o, dx, dy, dz, maxDist, makeSphere(c.cx - c.ax * c.halfSeg, c.cy - c.ay * c.halfSeg, c.cz - c.az * c.halfSeg, c.r))
  if (capA !== null) best = capA
  const capB = raySphere(o, dx, dy, dz, best ? best.distance : maxDist, makeSphere(c.cx + c.ax * c.halfSeg, c.cy + c.ay * c.halfSeg, c.cz + c.az * c.halfSeg, c.r))
  if (capB !== null && (best === null || capB.distance < best.distance)) best = capB
  if (c.halfSeg > EPSILON) {
    // Infinite cylinder clipped to segment.
    const ox = o.x - c.cx
    const oy = o.y - c.cy
    const oz = o.z - c.cz
    const dDotA = dx * c.ax + dy * c.ay + dz * c.az
    const oDotA = ox * c.ax + oy * c.ay + oz * c.az
    const px = dx - c.ax * dDotA
    const py = dy - c.ay * dDotA
    const pz = dz - c.az * dDotA
    const qx = ox - c.ax * oDotA
    const qy = oy - c.ay * oDotA
    const qz = oz - c.az * oDotA
    const a = px * px + py * py + pz * pz
    if (a > 1e-12) {
      const b = px * qx + py * qy + pz * qz
      const cc = qx * qx + qy * qy + qz * qz - c.r * c.r
      const disc = b * b - a * cc
      if (disc >= 0) {
        const t = (-b - Math.sqrt(disc)) / a
        const limit = best ? best.distance : maxDist
        if (t >= 0 && t < limit) {
          const along = oDotA + dDotA * t
          if (Math.abs(along) <= c.halfSeg) {
            const hx = ox + dx * t - c.ax * along
            const hy = oy + dy * t - c.ay * along
            const hz = oz + dz * t - c.az * along
            const invR = 1 / c.r
            best = { distance: t, nx: hx * invR, ny: hy * invR, nz: hz * invR }
          }
        }
      }
    }
  }
  return best
}

function sweepShape(shape: WorldShape, disp: Point3, targets: readonly BodySnapshot[]): SweepHit | null {
  const totalLen = Math.sqrt(disp.x * disp.x + disp.y * disp.y + disp.z * disp.z)
  if (totalLen < EPSILON) return null
  // Check initial overlap first.
  for (const target of targets) {
    if (!aabbOverlap(shape.aabb, target.shape.aabb)) continue
    const m = collide(shape, target.shape)
    if (m !== null && m.depth > 1e-5) {
      return Object.freeze({
        entity: target.entity.name,
        point: pt(m.px, m.py, m.pz),
        normal: pt(m.nx, m.ny, m.nz),
        distance: 0,
        fraction: 0,
        trigger: target.entity.engine.trigger,
      })
    }
  }

  // Swept AABB broadphase.
  const sweptAabb: Aabb = {
    minX: Math.min(shape.aabb.minX, shape.aabb.minX + disp.x),
    minY: Math.min(shape.aabb.minY, shape.aabb.minY + disp.y),
    minZ: Math.min(shape.aabb.minZ, shape.aabb.minZ + disp.z),
    maxX: Math.max(shape.aabb.maxX, shape.aabb.maxX + disp.x),
    maxY: Math.max(shape.aabb.maxY, shape.aabb.maxY + disp.y),
    maxZ: Math.max(shape.aabb.maxZ, shape.aabb.maxZ + disp.z),
  }
  const nearby = targets.filter((t) => aabbOverlap(sweptAabb, t.shape.aabb))
  if (nearby.length === 0) return null

  // Coarse step size proportional to shape size, followed by deterministic binary search refinement.
  const minHalf = Math.max(0.01, Math.min(shape.aabb.maxX - shape.aabb.minX, shape.aabb.maxY - shape.aabb.minY, shape.aabb.maxZ - shape.aabb.minZ) * 0.25)
  const steps = Math.min(128, Math.max(4, Math.ceil(totalLen / minHalf)))

  let bestT = 1
  let bestHit: { readonly target: BodySnapshot; readonly manifold: Manifold } | null = null

  for (const target of nearby) {
    let prevT = 0
    for (let s = 1; s <= steps; s++) {
      const frac = s / steps
      if (frac > bestT) break
      const moved = translateShape(shape, disp.x * frac, disp.y * frac, disp.z * frac)
      if (aabbOverlap(moved.aabb, target.shape.aabb)) {
        const m = collide(moved, target.shape)
        if (m !== null) {
          let lo = prevT
          let hi = frac
          let hitM = m
          for (let k = 0; k < 18; k++) {
            const mid = (lo + hi) * 0.5
            const probe = translateShape(shape, disp.x * mid, disp.y * mid, disp.z * mid)
            const pm = aabbOverlap(probe.aabb, target.shape.aabb) ? collide(probe, target.shape) : null
            if (pm !== null) {
              hi = mid
              hitM = pm
            } else {
              lo = mid
            }
          }
          if (hi < bestT) {
            bestT = hi
            bestHit = { target, manifold: hitM }
          }
          break
        }
      }
      prevT = frac
    }
  }
  if (bestHit === null) return null
  const { target, manifold } = bestHit
  return Object.freeze({
    entity: target.entity.name,
    point: pt(manifold.px, manifold.py, manifold.pz),
    normal: pt(manifold.nx, manifold.ny, manifold.nz),
    distance: totalLen * bestT,
    fraction: bestT,
    trigger: target.entity.engine.trigger,
  })
}

function slideShape(startShape: WorldShape, displacement: Point3, targets: readonly BodySnapshot[], options?: SlideOptions): SlideResult {
  const skin = options?.skinWidth ?? 0.002
  const maxIter = options?.maxIterations ?? 4
  let curShape = startShape
  let remX = displacement.x
  let remY = displacement.y
  let remZ = displacement.z
  const hits: SweepHit[] = []
  let grounded = false

  for (let iter = 0; iter < maxIter; iter++) {
    const remLenSq = remX * remX + remY * remY + remZ * remZ
    if (remLenSq < 1e-12) break
    const hit = sweepShape(curShape, pt(remX, remY, remZ), targets)
    if (hit === null) {
      curShape = translateShape(curShape, remX, remY, remZ)
      break
    }
    hits.push(hit)
    if (hit.normal.y > GROUND_THRESHOLD) grounded = true
    const remLen = Math.sqrt(remLenSq)
    const safeFrac = Math.max(0, hit.fraction - skin / Math.max(remLen, EPSILON))
    const stepX = remX * safeFrac
    const stepY = remY * safeFrac
    const stepZ = remZ * safeFrac
    curShape = translateShape(curShape, stepX, stepY, stepZ)
    // Remaining displacement after impact, projected onto the hit plane.
    const leftX = remX - stepX
    const leftY = remY - stepY
    const leftZ = remZ - stepZ
    const dot = leftX * hit.normal.x + leftY * hit.normal.y + leftZ * hit.normal.z
    remX = leftX - hit.normal.x * dot
    remY = leftY - hit.normal.y * dot
    remZ = leftZ - hit.normal.z * dot
  }

  return Object.freeze({
    position: pt(curShape.cx, curShape.cy, curShape.cz),
    moved: pt(curShape.cx - startShape.cx, curShape.cy - startShape.cy, curShape.cz - startShape.cz),
    hits: Object.freeze(hits),
    grounded,
  })
}
