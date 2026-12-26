// Deterministic 3D rigid body physics, collision detection, raycasting, sweep, slide, and screen picking.
import { effective, mulM3, pointVelocity, worldInertia } from './body.ts'
import { cameraOf, eyeOf, isOpen, storedOf } from './entities.ts'
import type { Stored } from './entity-fields.ts'
import { MAX_JOINTS, capture, holdsPoint, jointProblem, measure, moveBy, newJoint, prepare, solvePosition, solveVelocity, warmStart, type Joint } from './joints.ts'
import { manifoldOf, type Manifold as ManifoldShape } from './manifold.ts'
import { atan2, cos, sin } from './math.ts'
import { GameError, UsageError, show } from './errors.ts'
import type { Models } from './glb-data.ts'
import type { WorldShape } from './gjk.ts'
import { matrixOf, matrixOfQuat, quatOf, ray } from './space.ts'
import type {
  ContactEvent,
  EntityRef,
  Eye,
  JointState,
  JointStates,
  Joints,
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
import { EPSILON, GROUND_THRESHOLD, shapeOfEntity, overlappingPairs, mayCollide, layersMatch, aabbOverlap, collide, centerOf, shapeOfBody, shapeOfQuery, type BroadPhase, type BodySnapshot } from './collision.ts'
import { pt, checkVec3, ZERO3, maxDistance, raycastCandidates, sweepShape, slideShape } from './physics-queries.ts'
import { newBody, warmContacts, RIGID_ITERATIONS, solveContactVelocity, POSITION_PASSES, MAX_SPIN, physicsTurn, inverseInertia, ratesToWorld, eulerBasis, worldToRates, KINEMATIC_SPEED, KINEMATIC_SPIN, deepest, tangents, toLocal, SLEEP_SPEED, SLEEP_SPIN, SLEEP_TICKS, toWorld, MAX_CORRECTION, POSITION_BIAS, type BodyState, type WarmCache, type Vec3, type Pair, type SolvePoint } from './rigid.ts'

const SOLVER_ITERATIONS = 6
const PENETRATION_SLOP = 0.0002
const BOUNCE_THRESHOLD = 0.5

interface ContactGeometry {
  readonly nx: number
  readonly ny: number
  readonly nz: number
  readonly depth: number
}

// The normal points from B to A.
function markGround(a: Stored, b: Stored, ny: number): void {
  if (a.engine.rigidbody === 'dynamic' && ny > GROUND_THRESHOLD) {
    a.engine.grounded = true
    a.engine.groundedOn = b.name
  }
  if (b.engine.rigidbody === 'dynamic' && -ny > GROUND_THRESHOLD) {
    b.engine.grounded = true
    b.engine.groundedOn = a.name
  }
}

function integrateVelocity(entity: Stored, motion: { vx: number; vy: number; vz: number }, g: Point3, force: readonly [number, number, number] | undefined, invMass: number, h: number, lx: boolean, ly: boolean, lz: boolean): void {
  const e = entity.engine
  const ax = g.x * e.gravityScale + (force ? force[0] * invMass : 0)
  const ay = g.y * e.gravityScale + (force ? force[1] * invMass : 0)
  const az = g.z * e.gravityScale + (force ? force[2] * invMass : 0)
  if (lx) motion.vx = 0
  else motion.vx += ax * h
  if (ly) motion.vy = 0
  else motion.vy += ay * h
  if (lz) motion.vz = 0
  else motion.vz += az * h
  if (e.linearDrag > 0) {
    const damp = 1 / (1 + e.linearDrag * h)
    motion.vx *= damp
    motion.vy *= damp
    motion.vz *= damp
  }
}

function angularDamping(e: Stored['engine'], h: number): number {
  return e.angularDrag > 0 ? 1 / (1 + e.angularDrag * h) : 1
}

function applyLinearImpulse(a: Stored, b: Stored, ix: number, iy: number, iz: number, invA: number, invB: number): void {
  const ea = a.engine
  const eb = b.engine
  if (ea.rigidbody === 'dynamic') {
    if (!ea.lockPositionX) ea.vx += ix * invA
    if (!ea.lockPositionY) ea.vy += iy * invA
    if (!ea.lockPositionZ) ea.vz += iz * invA
  }
  if (eb.rigidbody === 'dynamic') {
    if (!eb.lockPositionX) eb.vx -= ix * invB
    if (!eb.lockPositionY) eb.vy -= iy * invB
    if (!eb.lockPositionZ) eb.vz -= iz * invB
  }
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

  readonly #bodies = new Map<Stored, BodyState>()
  #linearBroadSkip = 0
  readonly #broad: BroadPhase = { order: [], starts: [], ends: [], fixed: [], pairs: [] }
  readonly #warm = new Map<string, WarmCache>()
  #slept = new Map<string, ContactEvent>()
  readonly #torques = new Map<Stored, [number, number, number]>()
  readonly #queuedLives = new Map<Stored, number>()
  readonly #jointList: Joint<BodyState>[]
  readonly #jointStates: JointStates
  readonly #jointBias: number
  #linked = false
  #missing: string | undefined
  #excluded = new Set<string>()

  constructor(all: readonly Stored[], byName: ReadonlyMap<string, Stored>, gravity: Point3, models: Models | undefined, joints?: Joints, jointBias = 0.2) {
    this.#all = all
    this.#byName = byName
    this.#gravity = gravity
    this.#models = models
    this.#hasPhysics = all.some((entity) => entity.owner === undefined && entity.hasPhysics)
    this.#jointBias = jointBias
    this.#jointList = []
    const states: { [name: string]: JointState } = {}
    if (joints !== undefined) {
      const names = Object.keys(joints)
      if (names.length > MAX_JOINTS) throw new GameError(`a game has at most ${MAX_JOINTS} joints, and this one has ${names.length}`)
      for (const name of names) {
        const init = joints[name]
        const problem = jointProblem(name, init)
        if (problem !== undefined) throw new GameError(problem)
        const a = this.#jointBody(name, init.a)
        const b = init.b === undefined ? undefined : this.#jointBody(name, init.b)
        const joint = newJoint(name, init, this.#bodyOf(a), b === undefined ? undefined : this.#bodyOf(b))
        this.#jointList.push(joint)
        Object.defineProperty(states, name, { value: this.#jointState(joint), enumerable: true })
      }
    }
    this.#jointStates = Object.freeze(states)
  }

  get contacts(): readonly ContactEvent[] {
    return this.#contacts
  }

  get triggers(): readonly TriggerEvent[] {
    return this.#triggers
  }

  get joints(): JointStates {
    return this.#jointStates
  }

  // Fails when a model's bounds are needed and none could be read.
  modelsMissing(message: string): void {
    this.#missing = message
  }

  #checkModels(pickAll: boolean): void {
    const message = this.#missing
    if (message === undefined) return
    for (const entity of this.#all) {
      if (entity.owner !== undefined || entity.kind !== 'model' || !entity.engine.visible) continue
      const e = entity.engine
      const reads = entity.hasPhysics && e.collider !== 'none' && e.colliderSize === null
      if (reads || (pickAll && e.colliderSize === null)) throw new UsageError(message)
    }
  }

  #jointBody(joint: string, name: string): Stored {
    const entity = this.#byName.get(name)
    if (entity === undefined) throw new GameError(`joint "${joint}": no entity "${name}"`)
    if (entity.owner !== undefined) throw new GameError(`joint "${joint}": "${name}" is a part; join the entity it belongs to`)
    if (entity.kind === 'camera' || entity.kind === 'light' || entity.kind === 'text') throw new GameError(`joint "${joint}": "${name}" is a ${entity.kind}, which can't be joined`)
    if (!entity.hasPhysics) throw new GameError(`joint "${joint}": entity "${name}" has no rigidbody or collider`)
    return entity
  }

  #bodyOf(entity: Stored): BodyState {
    let body = this.#bodies.get(entity)
    if (body === undefined) {
      body = newBody(entity)
      this.#bodies.set(entity, body)
    }
    return body
  }

  // Takes the bodies' poses as each joint's rest pose, once start has run.
  link(): void {
    if (this.#linked) return
    this.#linked = true
    for (const joint of this.#jointList) this.#syncJoint(joint)
    for (const joint of this.#jointList) capture(joint)
  }

  #syncJoint(joint: Joint<BodyState>): void {
    this.#sync(joint.a, true)
    if (joint.b !== undefined) this.#sync(joint.b, true)
  }

  #jointState(joint: Joint<BodyState>): JointState {
    const world = this
    const check = (what: string) => {
      if (!isOpen(joint.a.entity)) throw new GameError(`joint "${joint.name}" is read-only here; only start and update change ${what}`)
    }
    const number = (value: unknown, what: string): number => {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new GameError(`joint "${joint.name}": ${what} must be a finite number, got ${show(value)}`)
      return value
    }
    return Object.freeze({
      kind: joint.init.kind,
      get enabled() {
        return joint.enabled
      },
      set enabled(value: boolean) {
        check('it')
        if (typeof value !== 'boolean') throw new GameError(`joint "${joint.name}": enabled must be true or false, got ${show(value)}`)
        if (value === joint.enabled) return
        joint.enabled = value
        joint.cache.fill(0)
        world.#wakeJoint(joint)
      },
      get motorSpeed() {
        return joint.motorSpeed
      },
      set motorSpeed(value: number) {
        check('its motor')
        if (joint.init.kind !== 'hinge') throw new GameError(`joint "${joint.name}" is a ${joint.init.kind} joint; only a hinge has a motor`)
        joint.motorSpeed = number(value, 'motorSpeed')
        world.#wakeJoint(joint)
      },
      get motorTorque() {
        return joint.motorTorque
      },
      set motorTorque(value: number) {
        check('its motor')
        if (joint.init.kind !== 'hinge') throw new GameError(`joint "${joint.name}" is a ${joint.init.kind} joint; only a hinge has a motor`)
        joint.motorTorque = Math.max(0, number(value, 'motorTorque'))
        world.#wakeJoint(joint)
      },
      get angle() {
        return joint.angle + 0
      },
      get swing() {
        return joint.swing + 0
      },
      get twist() {
        return joint.twist + 0
      },
      get reaction() {
        return pt(joint.reaction[0] + 0, joint.reaction[1] + 0, joint.reaction[2] + 0)
      },
      relink: () => {
        check('it')
        world.#syncJoint(joint)
        capture(joint)
        world.#wakeJoint(joint)
      },
    })
  }

  #wakeJoint(joint: Joint<BodyState>): void {
    this.#wake(joint.a)
    if (joint.b !== undefined) this.#wake(joint.b)
  }

  #wake(b: BodyState): void {
    b.asleep = false
    b.still = 0
  }

  applyForce(ref: EntityRef, force: Point3, at?: Point3): void {
    const entity = this.#resolveBody(ref, 'applyForce')
    const f = checkVec3(force, 'force')
    const p = at === undefined ? undefined : checkVec3(at, 'at')
    this.#dropPreviousLife(entity)
    const cur = this.#forces.get(entity)
    const next: [number, number, number] = cur ? [cur[0] + f.x, cur[1] + f.y, cur[2] + f.z] : [f.x, f.y, f.z]
    if (!next.every(Number.isFinite)) throw new GameError(`applyForce would give entity "${entity.name}" a force that isn't finite`)
    let torque: [number, number, number] | undefined
    if (p !== undefined && entity.engine.rigidbody === 'dynamic' && !entity.engine.lockRotation) {
      const body = this.#bodyOf(entity)
      this.#sync(body, false)
      const rx = p.x - body.cx
      const ry = p.y - body.cy
      const rz = p.z - body.cz
      torque = [ry * f.z - rz * f.y, rz * f.x - rx * f.z, rx * f.y - ry * f.x]
      const old = this.#torques.get(entity)
      if (!torque.every((v, i) => Number.isFinite(old ? old[i] + v : v))) {
        throw new GameError(`applyForce would give entity "${entity.name}" a torque that isn't finite`)
      }
    }
    this.#forces.set(entity, next)
    this.#queuedLives.set(entity, entity.spawns.count)
    if (torque !== undefined) this.#addTorque(entity, torque[0], torque[1], torque[2])
    this.#wakeEntity(entity)
  }

  applyTorque(ref: EntityRef, torque: Point3): void {
    const entity = this.#resolveBody(ref, 'applyTorque')
    const t = checkVec3(torque, 'torque')
    if (entity.engine.rigidbody !== 'dynamic' || entity.engine.lockRotation) return
    this.#addTorque(entity, t.x, t.y, t.z)
    this.#wakeEntity(entity)
  }

  #addTorque(entity: Stored, x: number, y: number, z: number): void {
    this.#dropPreviousLife(entity)
    const cur = this.#torques.get(entity)
    const next: [number, number, number] = cur ? [cur[0] + x, cur[1] + y, cur[2] + z] : [x, y, z]
    if (!next.every(Number.isFinite)) throw new GameError(`entity "${entity.name}" would get a torque that isn't finite`)
    this.#torques.set(entity, next)
    this.#queuedLives.set(entity, entity.spawns.count)
  }

  #dropPreviousLife(entity: Stored): void {
    const life = this.#queuedLives.get(entity)
    if (life === undefined) return
    if (life !== entity.spawns.count) {
      this.#forces.delete(entity)
      this.#torques.delete(entity)
      this.#queuedLives.delete(entity)
    }
  }

  #wakeEntity(entity: Stored): void {
    const body = this.#bodies.get(entity)
    if (body !== undefined) this.#wake(body)
  }

  applyImpulse(ref: EntityRef, impulse: Point3, at?: Point3): void {
    const entity = this.#resolveBody(ref, 'applyImpulse')
    const j = checkVec3(impulse, 'impulse')
    const p = at === undefined ? undefined : checkVec3(at, 'at')
    const e = entity.engine
    if (e.rigidbody !== 'dynamic') return
    const invMass = 1 / e.mass
    const vx = e.lockPositionX ? e.vx : e.vx + j.x * invMass
    const vy = e.lockPositionY ? e.vy : e.vy + j.y * invMass
    const vz = e.lockPositionZ ? e.vz : e.vz + j.z * invMass
    const refuse = (): never => {
      throw new GameError(`applyImpulse would give entity "${entity.name}" a velocity that isn't finite`)
    }
    if (!Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)) refuse()
    if (p === undefined || e.lockRotation) {
      e.vx = vx
      e.vy = vy
      e.vz = vz
      this.#wakeEntity(entity)
      return
    }
    const body = this.#bodyOf(entity)
    this.#sync(body, false)
    const rx = p.x - body.cx
    const ry = p.y - body.cy
    const rz = p.z - body.cz
    const tx = ry * j.z - rz * j.y
    const ty = rz * j.x - rx * j.z
    const tz = rx * j.y - ry * j.x
    const spins = !(tx === 0 && ty === 0 && tz === 0)
    const dw = spins ? mulM3(body.invI, tx, ty, tz, [0, 0, 0]) : [0, 0, 0]
    if (spins && ![body.wx + dw[0], body.wy + dw[1], body.wz + dw[2]].every(Number.isFinite)) refuse()
    e.vx = body.vx = vx
    e.vy = body.vy = vy
    e.vz = body.vz = vz
    this.#wakeEntity(entity)
    if (!spins) return
    body.wx += dw[0]
    body.wy += dw[1]
    body.wz += dw[2]
    this.#writeRates(body)
  }

  // Worlds whose dynamic bodies all lock their rotation, with no joints and no cylinder or capsule pairs, use the linear contact response.
  #linear(): boolean {
    if (this.#jointList.length > 0) return false
    let hasCylinder = false
    let hasCapsule = false
    let hasBox = false
    for (const entity of this.#all) {
      if (entity.owner !== undefined || !entity.hasPhysics) continue
      const e = entity.engine
      if (e.rigidbody === 'dynamic' && !e.lockRotation) return false
      if (e.collider === 'cylinder') hasCylinder = true
      else if (e.collider === 'capsule') hasCapsule = true
      else if (e.collider === 'box') hasBox = true
    }
    return !(hasCylinder || (hasCapsule && hasBox))
  }

  // Riders that lock rotation ride along with the kinematic platform under them.
  #carry(platform: Stored, dx: number, dy: number, dz: number, linear: boolean): void {
    if (dx === 0 && dy === 0 && dz === 0) return
    for (const rider of this.#all) {
      if (rider.owner !== undefined || !rider.hasPhysics || !rider.engine.visible) continue
      const e = rider.engine
      if (e.rigidbody === 'dynamic' && e.lockRotation && e.grounded && e.groundedOn === platform.name) {
        const x = e.lockPositionX ? 0 : dx
        const y = e.lockPositionY ? 0 : dy
        const z = e.lockPositionZ ? 0 : dz
        e.x += x
        e.y += y
        e.z += z
        if (!linear) {
          const b = this.#bodyOf(rider)
          b.cx += x
          b.cy += y
          b.cz += z
          b.carried = true
        }
      }
    }
  }

  #recordContact(contacts: Map<string, ContactEvent>, a: Stored, b: Stored, m: ContactGeometry, point: { readonly px: number; readonly py: number; readonly pz: number }): void {
    const key = `${a.order}:${b.order}`
    contacts.set(key, Object.freeze({
      phase: this.#prevContacts.has(key) ? 'stay' : 'enter',
      a: a.name,
      b: b.name,
      normal: pt(m.nx, m.ny, m.nz),
      point: pt(point.px, point.py, point.pz),
      depth: m.depth,
    }))
  }

  #recordTriggers(triggers: Map<string, TriggerEvent>, a: Stored, b: Stored, keep = false): void {
    if (a.engine.trigger) {
      const key = `${a.order}>${b.order}`
      if (!keep || !triggers.has(key)) triggers.set(key, Object.freeze({ phase: this.#prevTriggers.has(key) ? 'stay' : 'enter', trigger: a.name, other: b.name }))
    }
    if (b.engine.trigger) {
      const key = `${b.order}>${a.order}`
      if (!keep || !triggers.has(key)) triggers.set(key, Object.freeze({ phase: this.#prevTriggers.has(key) ? 'stay' : 'enter', trigger: b.name, other: a.name }))
    }
  }

  // Linear worlds redetect contacts on every iteration, correcting positions and velocities together.
  #solveLinear(nowContacts: Map<string, ContactEvent>, nowTriggers: Map<string, TriggerEvent>): void {
    // 2. Gather active colliders in deterministic entity order.
    const bodies: BodySnapshot[] = []
    for (const entity of this.#all) {
      if (entity.owner !== undefined || !entity.hasPhysics || !entity.engine.visible) continue
      if (entity.engine.collider === 'none') continue
      bodies.push({ entity, shape: shapeOfEntity(entity, this.#models) })
    }

    // Bodies move as the linear solver corrects them. Pairs with a body that moved since the broad phase are checked again.
    const large = bodies.length >= 32
    // After a step in which many bodies moved, check every pair for a few steps before trying the broad phase again.
    const skipBroad = this.#linearBroadSkip > 0
    if (skipBroad) this.#linearBroadSkip--
    const broadBodies = large ? bodies.map((b) => ({ entity: b.entity, dynamic: b.entity.engine.rigidbody === 'dynamic' })) : []
    const moved = large ? new Array<boolean>(bodies.length).fill(false) : []
    const movedList: number[] = []
    const merged: number[] = []
    let near: number[][] | undefined
    let useBroad = large && !skipBroad
    let stale = true
    let builds = 0
    const move = (index: number): void => {
      if (!useBroad || moved[index]) return
      moved[index] = true
      let at = movedList.length
      while (at > 0 && movedList[at - 1] > index) at--
      movedList.splice(at, 0, index)
      stale = true
    }

    // Iterative solver for solid pairs.
    for (let iter = 0; iter < SOLVER_ITERATIONS; iter++) {
      let rebuild = stale
      for (let i = 0; i < bodies.length; i++) {
        const aSnap = bodies[i]
        const ea = aSnap.entity.engine
        if (ea.trigger) continue
        if (useBroad && stale && (rebuild || movedList.length > 8)) {
          // A world where many bodies keep moving costs less to check pair by pair.
          if (builds++ >= SOLVER_ITERATIONS) {
            near = undefined
            this.#linearBroadSkip = 15
          } else {
            near = overlappingPairs(bodies.map((b) => (b.entity.engine.trigger ? undefined : b.shape)), broadBodies, this.#broad, 'linear')
          }
          for (const index of movedList) moved[index] = false
          movedList.length = 0
          stale = false
          if (near === undefined) useBroad = false
          rebuild = false
        }
        let candidates: readonly number[] | undefined
        if (near !== undefined && !moved[i]) {
          candidates = near[i]
          if (movedList.length > 0) {
            merged.length = 0
            let p = 0
            let q = 0
            while (q < movedList.length && movedList[q] <= i) q++
            while (p < candidates.length || q < movedList.length) {
              const x = p < candidates.length ? candidates[p] : Number.POSITIVE_INFINITY
              const y = q < movedList.length ? movedList[q] : Number.POSITIVE_INFINITY
              const next = x < y ? x : y
              merged.push(next)
              if (x === next) p++
              if (y === next) q++
            }
            candidates = merged
          }
        }
        let k = 0
        for (let j = i + 1; j < bodies.length; j++) {
          if (candidates !== undefined) {
            while (k < candidates.length && candidates[k] < j) k++
            if (k === candidates.length) break
            j = candidates[k++]
          }
          const bSnap = bodies[j]
          const eb = bSnap.entity.engine
          if (eb.trigger) continue
          const aDyn = ea.rigidbody === 'dynamic'
          const bDyn = eb.rigidbody === 'dynamic'
          if (!aDyn && !bDyn) continue
          if (!mayCollide(aSnap.entity, bodies[i].shape, bSnap.entity, bodies[j].shape)) continue
          const m = collide(bodies[i].shape, bodies[j].shape)
          if (m === null) continue

          this.#recordContact(nowContacts, aSnap.entity, bSnap.entity, m, m)
          markGround(aSnap.entity, bSnap.entity, m.ny)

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
              move(i)
              candidates = undefined
            }
            if (bDyn) {
              if (!eb.lockPositionX) eb.x -= m.nx * corr * invB
              if (!eb.lockPositionY) eb.y -= m.ny * corr * invB
              if (!eb.lockPositionZ) eb.z -= m.nz * corr * invB
              bodies[j] = { entity: bSnap.entity, shape: shapeOfEntity(bSnap.entity, this.#models) }
              move(j)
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
            applyLinearImpulse(aSnap.entity, bSnap.entity, ix, iy, iz, invA, invB)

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
                applyLinearImpulse(aSnap.entity, bSnap.entity, ux * jt, uy * jt, uz * jt, invA, invB)
              }
            }
          }
        }
      }
    }

    // 4. Detect triggers and non-dynamic contacts (e.g. kinematic vs static).
    if (!bodies.some((b) => b.entity.engine.trigger || b.entity.engine.rigidbody === 'kinematic')) return
    const events = large ? overlappingPairs(bodies.map((b) => b.shape), broadBodies, this.#broad, 'events') : undefined
    for (let i = 0; i < bodies.length; i++) {
      const aSnap = bodies[i]
      const ea = aSnap.entity.engine
      const candidates = events?.[i]
      const end = candidates === undefined ? bodies.length : candidates.length
      for (let k = candidates === undefined ? i + 1 : 0; k < end; k++) {
        const j = candidates === undefined ? k : candidates[k]
        const bSnap = bodies[j]
        const eb = bSnap.entity.engine
        if (ea.trigger || eb.trigger) {
          if (!mayCollide(aSnap.entity, aSnap.shape, bSnap.entity, bSnap.shape)) continue
          if (collide(aSnap.shape, bSnap.shape) === null) continue
          this.#recordTriggers(nowTriggers, aSnap.entity, bSnap.entity)
        } else if (ea.rigidbody !== 'dynamic' && eb.rigidbody !== 'dynamic' && (ea.rigidbody === 'kinematic' || eb.rigidbody === 'kinematic')) {
          if (!mayCollide(aSnap.entity, aSnap.shape, bSnap.entity, bSnap.shape)) continue
          const m = collide(aSnap.shape, bSnap.shape)
          if (m === null) continue
          this.#recordContact(nowContacts, aSnap.entity, bSnap.entity, m, m)
        }
      }
    }
  }

  #solveRigid(
    bodies: readonly BodyState[],
    joints: readonly Joint<BodyState>[],
    dt: number,
    nowContacts: Map<string, ContactEvent>,
    nowTriggers: Map<string, TriggerEvent>,
  ): void {
    const substeps = this.#jointList.length > 0 ? 2 : 1
    const h = dt / substeps
    const bounce = new Map<string, number>()
    for (const b of bodies) {
      const e = b.entity.engine
      if (e.rigidbody === 'dynamic') {
        if (!b.asleep) {
          e.grounded = false
          e.groundedOn = ''
        }
      }
      b.touching.clear()
    }

    for (let sub = 0; sub < substeps; sub++) {
      this.#integrate(bodies, h)
      const pairs = this.#narrow(bodies, nowContacts, nowTriggers, bounce, sub === 0)
      this.#islands(bodies, pairs, joints)
      const active = pairs.filter((p) => p.solved)
      const jointRows = joints.filter((j) => !j.a.asleep || (j.b !== undefined && !j.b.asleep && j.b.dynamic)).map((j) => ({ j, rows: prepare(j) }))
      for (const p of active) warmContacts(p)
      for (const { j, rows } of jointRows) warmStart(j, rows)
      for (let iter = 0; iter < RIGID_ITERATIONS; iter++) {
        for (const p of active) solveContactVelocity(p, false)
        for (const p of active) solveContactVelocity(p, true)
        for (const { j, rows } of jointRows) solveVelocity(j, rows, h)
      }
      for (const p of active) this.#warm.set(p.key, p.cache)
      for (let pass = 0; pass < POSITION_PASSES; pass++) {
        for (const p of active) this.#solveContactPosition(p)
        for (const { j } of jointRows) solvePosition(j, this.#jointBias, 0.2, (b, x, y, z) => this.#turn(b as BodyState, x, y, z))
      }
      for (const b of bodies) {
        if (!b.dynamic || !b.turns) continue
        if (b.locked !== undefined) this.#holdLocks(b)
        const w = Math.sqrt(b.wx * b.wx + b.wy * b.wy + b.wz * b.wz)
        if (b.locked !== undefined) {
          const most = Math.max(Math.abs(b.rates[0]), Math.abs(b.rates[1]), Math.abs(b.rates[2]))
          if (most > MAX_SPIN) {
            const k = MAX_SPIN / most
            b.rates[0] *= k
            b.rates[1] *= k
            b.rates[2] *= k
            this.#holdLocks(b)
          }
        } else if (w > MAX_SPIN) {
          const k = MAX_SPIN / w
          b.wx *= k
          b.wy *= k
          b.wz *= k
        }
      }
      if (sub === substeps - 1) {
        for (const j of joints) {
          const c = j.cache
          const k = 1 / h
          if (j.init.kind === 'distance' && !holdsPoint(j)) j.reaction = [c[0] * c[9] * k, c[0] * c[10] * k, c[0] * c[11] * k]
          else j.reaction = [c[0] * k, c[1] * k, c[2] * k]
        }
      }
    }
    for (const j of this.#jointList) if (j.linked) measure(j)
    for (const j of this.#jointList) if (!joints.includes(j)) j.cache.fill(0)
    this.#forces.clear()
    this.#torques.clear()

    this.#sleep(bodies)

    for (const b of bodies) {
      if (!b.dynamic) continue
      const e = b.entity.engine
      if (!b.asleep) {
        this.#writePosition(b)
        e.vx = b.vx + 0
        e.vy = b.vy + 0
        e.vz = b.vz + 0
        if (b.turns) {
          this.#writeRotation(b)
          const rates = this.#rates(b)
          e.vYaw = rates[0] + 0
          e.vPitch = rates[1] + 0
          e.vAngle = rates[2] + 0
        } else if (e.lockRotation) {
          e.vYaw = 0
          e.vPitch = 0
          e.vAngle = 0
        }
      } else {
        e.vx = 0
        e.vy = 0
        e.vz = 0
        if (b.turns) {
          e.vYaw = 0
          e.vPitch = 0
          e.vAngle = 0
        }
      }
      this.#remember(b)
    }
    for (const b of bodies) if (!b.dynamic) this.#remember(b)
  }

  // Imports the game's edits to the entity's fields into the body's solver state.
  #sync(b: BodyState, reset: boolean): void {
    const entity = b.entity
    const e = entity.engine
    const fresh = b.spawns !== entity.spawns.count || (e.visible && !b.seen)
    if (fresh) {
      this.#forget(b)
      reset = true
      b.spawns = entity.spawns.count
    }
    b.seen = e.visible
    const dynamic = e.rigidbody === 'dynamic'
    const turns = dynamic && !e.lockRotation
    const poseChanged = !b.synced || e.x !== b.wxw.x || e.y !== b.wxw.y || e.z !== b.wxw.z || e.yaw !== b.wxw.yaw || e.pitch !== b.wxw.pitch || e.angle !== b.wxw.angle
    const ratesChanged = !b.synced || e.vYaw !== b.wxw.vYaw || e.vPitch !== b.wxw.vPitch || e.vAngle !== b.wxw.vAngle
    const key = `${e.mass}|${e.w}|${e.h}|${e.d}|${e.collider}|${e.model}|${e.colliderSize?.x}|${e.colliderSize?.y}|${e.colliderSize?.z}|${e.colliderOffset.x}|${e.colliderOffset.y}|${e.colliderOffset.z}|${e.rigidbody}|${e.lockRotation}|${e.lockRotationX}|${e.lockRotationY}|${e.lockRotationZ}|${e.lockPositionX}|${e.lockPositionY}|${e.lockPositionZ}|${e.gravityScale}|${e.trigger}`
    const shapeChanged = key !== b.key
    const edited = poseChanged || ratesChanged || shapeChanged || e.vx !== b.wxw.vx || e.vy !== b.wxw.vy || e.vz !== b.wxw.vz
    if (b.synced && edited) this.#wake(b)
    b.disturbed = b.disturbed || fresh || (b.synced && (poseChanged || shapeChanged))
    b.dynamic = dynamic
    b.kinematic = e.rigidbody === 'kinematic'
    b.turns = turns
    b.lx = e.lockPositionX
    b.ly = e.lockPositionY
    b.lz = e.lockPositionZ
    b.vx = e.vx
    b.vy = e.vy
    b.vz = e.vz
    if (reset || poseChanged || shapeChanged) {
      const center = centerOf(entity, this.#models)
      if (b.key !== '' && (center[0] !== b.ox || center[1] !== b.oy || center[2] !== b.oz)) {
        // Joint anchors stay at the same point of the entity when its collider's center moves.
        const adjust = (anchor: number[]) => {
          anchor[0] += b.ox - center[0]
          anchor[1] += b.oy - center[1]
          anchor[2] += b.oz - center[2]
        }
        for (const joint of this.#jointList) {
          if (!joint.linked) continue
          if (joint.a === b) adjust(joint.la)
          if (joint.b === b) adjust(joint.lb)
        }
      }
      b.ox = center[0]
      b.oy = center[1]
      b.oz = center[2]
      b.q = [...quatOf(e)]
      b.euler[0] = e.yaw
      b.euler[1] = e.pitch
      b.euler[2] = e.angle
      b.rot = matrixOf(e)
      const r = b.rot
      b.cx = e.x + r[0] * b.ox + r[1] * b.oy + r[2] * b.oz
      b.cy = e.y + r[3] * b.ox + r[4] * b.oy + r[5] * b.oz
      b.cz = e.z + r[6] * b.ox + r[7] * b.oy + r[8] * b.oz
    }
    if (reset || shapeChanged) {
      b.key = key
      const invMass = dynamic ? 1 / e.mass : 0
      b.invMass = invMass
      b.imx = e.lockPositionX ? 0 : invMass
      b.imy = e.lockPositionY ? 0 : invMass
      b.imz = e.lockPositionZ ? 0 : invMass
      b.invILocal = dynamic && turns ? inverseInertia(shapeOfEntity(entity, this.#models), e.mass) : [0, 0, 0]
    }
    if (reset || ratesChanged || !b.synced) {
      b.rates[0] = e.vYaw
      b.rates[1] = e.vPitch
      b.rates[2] = e.vAngle
      const w = ratesToWorld(e)
      b.wx = turns ? w[0] : 0
      b.wy = turns ? w[1] : 0
      b.wz = turns ? w[2] : 0
      b.rated[0] = b.wx
      b.rated[1] = b.wy
      b.rated[2] = b.wz
    }
    if (!turns) {
      b.wx = 0
      b.wy = 0
      b.wz = 0
    }
    this.#inertia(b)
    b.synced = true
    this.#remember(b)
  }

  #remember(b: BodyState): void {
    const e = b.entity.engine
    const w = b.wxw
    w.x = e.x
    w.y = e.y
    w.z = e.z
    w.yaw = e.yaw
    w.pitch = e.pitch
    w.angle = e.angle
    w.vYaw = e.vYaw
    w.vPitch = e.vPitch
    w.vAngle = e.vAngle
    w.vx = e.vx
    w.vy = e.vy
    w.vz = e.vz
  }

  // Clears what the solver kept for a body that starts a new life.
  #forget(b: BodyState): void {
    b.asleep = false
    b.still = 0
    b.synced = false
    b.kprev = undefined
    const order = b.entity.order
    for (const key of [...this.#warm.keys()]) {
      const [i, j] = key.split(':')
      if (i === String(order) || j === String(order)) this.#warm.delete(key)
    }
    for (const joint of this.#jointList) if (joint.a === b || joint.b === b) joint.cache.fill(0)
  }

  #inertia(b: BodyState): void {
    const e = b.entity.engine
    const was = b.locked
    b.locked = b.turns && (e.lockRotationX || e.lockRotationY || e.lockRotationZ) ? [e.lockRotationY, e.lockRotationX, e.lockRotationZ] : undefined
    if (b.locked !== undefined) {
      b.euler[0] = e.yaw
      b.euler[1] = e.pitch
      b.euler[2] = e.angle
      if (was === undefined) {
        b.rates[0] = e.vYaw
        b.rates[1] = e.vPitch
        b.rates[2] = e.vAngle
        b.rated[0] = b.wx
        b.rated[1] = b.wy
        b.rated[2] = b.wz
      }
    }
    this.#worldInertia(b)
    if (b.locked !== undefined) this.#holdLocks(b)
  }

  // The world inverse inertia, with the locked Euler rates taken out.
  #worldInertia(b: BodyState): void {
    worldInertia(b)
    const locked = b.locked
    if (locked === undefined) return
    const [A, Ainv, free] = eulerBasis(b.euler[0], b.euler[1], locked)
    const m = b.invI
    // r = A⁻¹ m A⁻ᵀ, with the locked rates' rows and columns cleared, then m = A r Aᵀ.
    const t = [0, 0, 0, 0, 0, 0, 0, 0, 0]
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) t[i * 3 + j] = Ainv[i * 3] * m[j] + Ainv[i * 3 + 1] * m[3 + j] + Ainv[i * 3 + 2] * m[6 + j]
    const r = [0, 0, 0, 0, 0, 0, 0, 0, 0]
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) {
        if (!free[i] || !free[j]) continue
        r[i * 3 + j] = t[i * 3] * Ainv[j * 3] + t[i * 3 + 1] * Ainv[j * 3 + 1] + t[i * 3 + 2] * Ainv[j * 3 + 2]
      }
    }
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) t[i * 3 + j] = A[i * 3] * r[j] + A[i * 3 + 1] * r[3 + j] + A[i * 3 + 2] * r[6 + j]
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) m[i * 3 + j] = t[i * 3] * A[j * 3] + t[i * 3 + 1] * A[j * 3 + 1] + t[i * 3 + 2] * A[j * 3 + 2]
  }

  // Takes the locked Euler rates out of a body's spin, and keeps its free Euler rates as the pitch turns.
  #holdLocks(b: BodyState): void {
    const locked = b.locked
    if (locked === undefined) return
    const [, Ainv, free] = eulerBasis(b.euler[0], b.euler[1], locked)
    const dx = b.wx - b.rated[0]
    const dy = b.wy - b.rated[1]
    const dz = b.wz - b.rated[2]
    for (let i = 0; i < 3; i++) b.rates[i] += Ainv[i * 3] * dx + Ainv[i * 3 + 1] * dy + Ainv[i * 3 + 2] * dz
    // Both yaw and angle free at gimbal: angle's rate moves into yaw's.
    if (!locked[0] && !locked[2] && !free[2]) {
      const sp = sin(b.euler[1])
      b.rates[0] -= b.rates[2] * sp
    }
    for (let i = 0; i < 3; i++) if (!free[i]) b.rates[i] = 0
    const w = ratesToWorld({ yaw: b.euler[0], pitch: b.euler[1], vYaw: b.rates[0], vPitch: b.rates[1], vAngle: b.rates[2] })
    b.wx = b.rated[0] = w[0]
    b.wy = b.rated[1] = w[1]
    b.wz = b.rated[2] = w[2]
  }

  #rates(b: BodyState): Vec3 {
    const e = b.entity.engine
    if (b.locked === undefined) return worldToRates(e, b.wx, b.wy, b.wz)
    this.#holdLocks(b)
    return [b.rates[0], b.rates[1], b.rates[2]]
  }

  #writeRates(b: BodyState): void {
    const e = b.entity.engine
    const rates = this.#rates(b)
    e.vYaw = rates[0] + 0
    e.vPitch = rates[1] + 0
    e.vAngle = rates[2] + 0
    this.#remember(b)
  }

  step(dt: number): void {
    for (const entity of this.#queuedLives.keys()) this.#dropPreviousLife(entity)
    this.#queuedLives.clear()
    this.#checkModels(false)
    if (!this.#hasPhysics && this.#jointList.length === 0) {
      this.#forces.clear()
      return
    }
    this.link()
    const linear = this.#linear()
    const all = this.#all
    const bodies: BodyState[] = []
    if (linear) {
      this.#torques.clear()
      for (const b of this.#bodies.values()) {
        if (b.kprev !== undefined) b.kprev = undefined
        if (b.synced && b.entity.engine.rigidbody === 'dynamic' && b.asleep) this.#wake(b)
      }
      if (!this.#hasPhysics) {
        this.#forces.clear()
        return
      }
      // Carry dynamic bodies standing on a moved kinematic platform.
      for (const entity of all) {
        if (entity.owner !== undefined || !entity.hasPhysics || !entity.engine.visible) continue
        const e = entity.engine
        if (e.rigidbody !== 'kinematic') continue
        const prev = this.#prevKinematic.get(entity)
        if (prev !== undefined) {
          this.#carry(entity, e.x - prev[0], e.y - prev[1], e.z - prev[2], true)
          prev[0] = e.x
          prev[1] = e.y
          prev[2] = e.z
        } else {
          this.#prevKinematic.set(entity, [e.x, e.y, e.z])
        }
      }
    }

    if (!linear) {
      for (const entity of all) {
        if (entity.owner !== undefined || !entity.hasPhysics) continue
        const b = this.#bodyOf(entity)
        if (!entity.engine.visible) {
          if (b.seen) {
            b.seen = false
            // Whatever rested on it now has nothing under it.
            for (const other of this.#bodies.values()) if (other.dynamic && other.touching.has(entity.order)) this.#wake(other)
            for (const joint of this.#jointList) if (joint.a === b || joint.b === b) this.#wakeJoint(joint)
          }
          continue
        }
        this.#sync(b, false)
        bodies.push(b)
      }
      // A collider turned off or into a trigger also wakes what touched it.
      for (const b of bodies) {
        const e = b.entity.engine
        const solid = e.collider !== 'none' && !e.trigger
        if (b.solid && !solid) for (const other of bodies) if (other.dynamic && other.touching.has(b.entity.order)) this.#wake(other)
        b.solid = solid
      }

      // A static or kinematic body the game moved or changed wakes what touched it and what is joined to it.
      for (const b of bodies) {
        b.carried = false
        if (b.dynamic || !b.disturbed) continue
        for (const other of bodies) if (other.dynamic && other.touching.has(b.entity.order)) this.#wake(other)
        for (const joint of this.#jointList) if (joint.a === b || joint.b === b) this.#wakeJoint(joint)
      }

      for (const b of bodies) {
        const e = b.entity.engine
        b.kvx = b.kvy = b.kvz = b.kwx = b.kwy = b.kwz = 0
        if (e.rigidbody !== 'kinematic') {
          this.#prevKinematic.delete(b.entity)
          b.kprev = undefined
          continue
        }
        const prev = b.kprev
        if (prev !== undefined) {
          const dx = e.x - prev.x
          const dy = e.y - prev.y
          const dz = e.z - prev.z
          this.#carry(b.entity, dx, dy, dz, false)
          const cap = (v: number, most: number) => Math.max(0 - most, Math.min(most, v))
          const qd = prev.q
          const qc = b.q
          // qc * conj(qd)
          const nx = 0 - qd[0]
          const ny = 0 - qd[1]
          const nz = 0 - qd[2]
          let dw = qc[3] * qd[3] - qc[0] * nx - qc[1] * ny - qc[2] * nz
          let ex = qc[3] * nx + qc[0] * qd[3] + qc[1] * nz - qc[2] * ny
          let ey = qc[3] * ny - qc[0] * nz + qc[1] * qd[3] + qc[2] * nx
          let ez = qc[3] * nz + qc[0] * ny - qc[1] * nx + qc[2] * qd[3]
          if (dw < 0) {
            dw = 0 - dw
            ex = 0 - ex
            ey = 0 - ey
            ez = 0 - ez
          }
          const s = Math.sqrt(ex * ex + ey * ey + ez * ez)
          const turn = s > 1e-12 ? (2 * atan2(s, dw)) / s / dt : 0
          const moved = dx !== 0 || dy !== 0 || dz !== 0 || turn !== 0
          b.kvx = cap((b.cx - prev.cx) / dt, KINEMATIC_SPEED)
          b.kvy = cap((b.cy - prev.cy) / dt, KINEMATIC_SPEED)
          b.kvz = cap((b.cz - prev.cz) / dt, KINEMATIC_SPEED)
          b.kwx = cap(ex * turn, KINEMATIC_SPIN)
          b.kwy = cap(ey * turn, KINEMATIC_SPIN)
          b.kwz = cap(ez * turn, KINEMATIC_SPIN)
          if (moved) for (const other of bodies) if (other.dynamic && other.touching.has(b.entity.order)) this.#wake(other)
        }
        b.kprev = { x: e.x, y: e.y, z: e.z, cx: b.cx, cy: b.cy, cz: b.cz, q: [b.q[0], b.q[1], b.q[2], b.q[3]] }
      }

    }

    // Pairs linked by a joint that does not collide.
    this.#excluded.clear()
    for (const joint of this.#jointList) {
      if (!joint.enabled || joint.b === undefined || joint.init.collide === true) continue
      const i = Math.min(joint.a.entity.order, joint.b.entity.order)
      const j = Math.max(joint.a.entity.order, joint.b.entity.order)
      this.#excluded.add(`${i}:${j}`)
    }
    const joints = this.#jointList.filter((j) => j.enabled && j.linked && j.a.entity.engine.visible && (j.b === undefined || j.b.entity.engine.visible))

    // What touched or was joined to an awake body last tick wakes with it, before bodies move apart.
    const byOrder = new Map(bodies.map((b) => [b.entity.order, b]))
    const stack = bodies.filter((b) => b.dynamic && !b.asleep)
    const reach = (other: BodyState | undefined) => {
      if (other === undefined || !other.dynamic || !other.asleep) return
      this.#wake(other)
      stack.push(other)
    }
    while (stack.length > 0) {
      const b = stack.pop() as BodyState
      for (const order of b.touching) reach(byOrder.get(order))
      for (const joint of joints) {
        if (joint.a === b) reach(joint.b as BodyState | undefined)
        else if (joint.b === b) reach(joint.a)
      }
    }

    for (const b of bodies) {
      const e = b.entity.engine
      if (e.rigidbody !== 'dynamic') continue
      if (this.#forces.has(b.entity) || this.#torques.has(b.entity)) this.#wake(b)
    }

    const nowContacts = new Map<string, ContactEvent>()
    const nowTriggers = new Map<string, TriggerEvent>()
    if (linear) {
      this.#integrate(bodies, dt, true)
      this.#forces.clear()
      this.#solveLinear(nowContacts, nowTriggers)
    } else {
      this.#solveRigid(bodies, joints, dt, nowContacts, nowTriggers)
      for (const key of [...this.#warm.keys()]) if (!nowContacts.has(key)) this.#warm.delete(key)
      this.#slept = nowContacts
    }

    for (const b of this.#bodies.values()) b.disturbed = false
    const contactsOut: ContactEvent[] = [...nowContacts.values()]
    for (const [key, prev] of this.#prevContacts) {
      if (!nowContacts.has(key)) contactsOut.push(Object.freeze({ phase: 'exit', a: prev.a, b: prev.b, normal: ZERO3, point: ZERO3, depth: 0 }))
    }
    const triggersOut: TriggerEvent[] = [...nowTriggers.values()]
    for (const [key, prev] of this.#prevTriggers) {
      if (!nowTriggers.has(key)) triggersOut.push(Object.freeze({ phase: 'exit', trigger: prev.trigger, other: prev.other }))
    }
    this.#prevContacts = new Map([...nowContacts.entries()].map(([k, v]) => [k, { a: v.a, b: v.b }]))
    this.#prevTriggers = new Map([...nowTriggers.entries()].map(([k, v]) => [k, { trigger: v.trigger, other: v.other }]))
    this.#contacts = Object.freeze(contactsOut)
    this.#triggers = Object.freeze(triggersOut)
  }

  #integrate(bodies: readonly BodyState[], h: number, linear = false): void {
    const g = this.#gravity
    if (linear) {
      for (const entity of this.#all) {
        if (entity.owner !== undefined || !entity.hasPhysics || !entity.engine.visible) continue
        const e = entity.engine
        if (e.rigidbody !== 'dynamic') continue
        integrateVelocity(entity, e, g, this.#forces.get(entity), 1 / e.mass, h, e.lockPositionX, e.lockPositionY, e.lockPositionZ)
        e.x += e.vx * h
        e.y += e.vy * h
        e.z += e.vz * h

        if (e.lockRotation) {
          e.vYaw = 0
          e.vPitch = 0
          e.vAngle = 0
        } else {
          if (e.angularDrag > 0) {
            const damp = angularDamping(e, h)
            e.vYaw *= damp
            e.vPitch *= damp
            e.vAngle *= damp
          }
          if (e.lockRotationY) e.vYaw = 0
          else e.yaw += e.vYaw * h
          if (e.lockRotationX) e.vPitch = 0
          else e.pitch += e.vPitch * h
          if (e.lockRotationZ) e.vAngle = 0
          else e.angle += e.vAngle * h
        }
        e.grounded = false
        e.groundedOn = ''
      }
      return
    }
    for (const b of bodies) {
      if (!b.dynamic || b.asleep) continue
      const e = b.entity.engine
      integrateVelocity(b.entity, b, g, this.#forces.get(b.entity), b.invMass, h, b.lx, b.ly, b.lz)
      b.cx += b.vx * h
      b.cy += b.vy * h
      b.cz += b.vz * h
      if (!b.turns) continue
      const torque = this.#torques.get(b.entity)
      if (torque !== undefined) {
        const dw = mulM3(b.invI, torque[0] * h, torque[1] * h, torque[2] * h, [0, 0, 0])
        b.wx += dw[0]
        b.wy += dw[1]
        b.wz += dw[2]
      }
      if (e.angularDrag > 0) {
        const damp = angularDamping(e, h)
        b.wx *= damp
        b.wy *= damp
        b.wz *= damp
        if (b.locked !== undefined) {
          b.rated[0] *= damp
          b.rated[1] *= damp
          b.rated[2] *= damp
          b.rates[0] *= damp
          b.rates[1] *= damp
          b.rates[2] *= damp
        }
      }
      if (b.locked !== undefined) {
        this.#holdLocks(b)
        this.#turnEuler(b, b.rates[0] * h, b.rates[1] * h, b.rates[2] * h)
      } else this.#turn(b, b.wx * h, b.wy * h, b.wz * h)
    }
  }

  // Turns a locked body by Euler increments, its locked fields staying.
  #turnEuler(b: BodyState, dyaw: number, dpitch: number, dangle: number): void {
    const locked = b.locked
    if (locked === undefined) return
    const [, , free] = eulerBasis(b.euler[0], b.euler[1], locked)
    const e = { yaw: b.euler[0], pitch: b.euler[1], angle: b.euler[2] }
    if (free[0]) e.yaw += dyaw
    if (free[1]) e.pitch += dpitch
    if (free[2]) e.angle += dangle
    b.euler[0] = e.yaw
    b.euler[1] = e.pitch
    b.euler[2] = e.angle
    b.q = [...quatOf(e)]
    b.rot = matrixOfQuat(b.q)
    this.#worldInertia(b)
    this.#holdLocks(b)
  }

  // Turns a body about its center of mass by a rotation vector.
  #turn(b: BodyState, x: number, y: number, z: number): void {
    const angle = Math.sqrt(x * x + y * y + z * z)
    if (angle === 0) return
    if (b.locked !== undefined) {
      const [, Ainv] = eulerBasis(b.euler[0], b.euler[1], b.locked)
      const rate = (i: number) => Ainv[i * 3] * x + Ainv[i * 3 + 1] * y + Ainv[i * 3 + 2] * z
      this.#turnEuler(b, rate(0), rate(1), rate(2))
      return
    }
    const half = angle / 2
    const s = sin(half) / angle
    const dx = x * s
    const dy = y * s
    const dz = z * s
    const dw = cos(half)
    const [qx, qy, qz, qw] = b.q
    let nx = dw * qx + dx * qw + dy * qz - dz * qy
    let ny = dw * qy - dx * qz + dy * qw + dz * qx
    let nz = dw * qz + dx * qy - dy * qx + dz * qw
    let nw = dw * qw - dx * qx - dy * qy - dz * qz
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz + nw * nw)
    nx /= len
    ny /= len
    nz /= len
    nw /= len
    b.q[0] = nx
    b.q[1] = ny
    b.q[2] = nz
    b.q[3] = nw
    b.rot = matrixOfQuat(b.q)
    worldInertia(b)
  }

  #shapeOf(b: BodyState): WorldShape {
    return shapeOfBody(b, this.#models)
  }

  #narrow(
    bodies: readonly BodyState[],
    nowContacts: Map<string, ContactEvent>,
    nowTriggers: Map<string, TriggerEvent>,
    bounce: Map<string, number>,
    first: boolean,
  ): Pair[] {
    const shapes = bodies.map((b) => (b.entity.engine.collider === 'none' ? undefined : this.#shapeOf(b)))
    const pairs: Pair[] = []
    const near = bodies.length >= 32 ? overlappingPairs(shapes, bodies, this.#broad) : undefined
    for (let i = 0; i < bodies.length; i++) {
      const a = bodies[i]
      const sa = shapes[i]
      if (sa === undefined) continue
      const ea = a.entity.engine
      const candidates = near?.[i]
      const end = candidates === undefined ? bodies.length : candidates.length
      for (let k = candidates === undefined ? i + 1 : 0; k < end; k++) {
        const j = candidates === undefined ? k : candidates[k]
        const b = bodies[j]
        const sb = shapes[j]
        if (sb === undefined) continue
        const eb = b.entity.engine
        const trigger = ea.trigger || eb.trigger
        if (!trigger && !a.dynamic && !b.dynamic && ea.rigidbody !== 'kinematic' && eb.rigidbody !== 'kinematic') continue
        if (!mayCollide(a.entity, sa, b.entity, sb)) continue
        const key = `${a.entity.order}:${b.entity.order}`
        if (this.#excluded.has(key)) continue
        // Two sleeping bodies keep the contact they slept with.
        if (!trigger && a.asleep && b.asleep) {
          const kept = this.#slept.get(key)
          if (kept !== undefined && this.#prevContacts.has(key)) {
            a.touching.add(b.entity.order)
            b.touching.add(a.entity.order)
            if (!nowContacts.has(key)) nowContacts.set(key, Object.freeze({ ...kept, phase: 'stay' }))
          }
          continue
        }
        const hit = collide(sa, sb)
        if (hit === null) continue
        if (trigger) {
          this.#recordTriggers(nowTriggers, a.entity, b.entity, true)
          continue
        }
        a.touching.add(b.entity.order)
        b.touching.add(a.entity.order)
        if (!a.dynamic && !b.dynamic) {
          this.#recordContact(nowContacts, a.entity, b.entity, hit, hit)
          continue
        }
        if (a.asleep || b.asleep) {
          // A collider that arrives overlapping a sleeping body wakes it.
          if (!this.#prevContacts.has(key)) {
            if (a.asleep) this.#wake(a)
            if (b.asleep) this.#wake(b)
          }
          const m = manifoldOf(sa, sb, hit)
          const deep = deepest(m)
          this.#recordContact(nowContacts, a.entity, b.entity, m, deep)
          pairs.push({ key, a, b, manifold: m, cache: new Map(), points: [], solved: false, nx: m.nx, ny: m.ny, nz: m.nz, mu: 0 })
          continue
        }
        const m = manifoldOf(sa, sb, hit)
        const deep = deepest(m)
        this.#recordContact(nowContacts, a.entity, b.entity, m, deep)
        markGround(a.entity, b.entity, m.ny)
        pairs.push(this.#pair(key, a, b, m, bounce, first))
      }
    }
    return pairs
  }

  #pair(key: string, a: BodyState, b: BodyState, m: ManifoldShape, bounce: Map<string, number>, first: boolean): Pair {
    const ea = a.entity.engine
    const eb = b.entity.engine
    const mu = Math.sqrt(ea.friction * eb.friction)
    const old = this.#warm.get(key)
    const cache: WarmCache = new Map()
    const [t1, t2] = tangents(m.nx, m.ny, m.nz)
    const kinematic = (a.kinematic && !b.carried) || (b.kinematic && !a.carried)
    const points: SolvePoint[] = m.points.map((p) => {
      const rA: Vec3 = [p.px - a.cx, p.py - a.cy, p.pz - a.cz]
      const rB: Vec3 = [p.px - b.cx, p.py - b.cy, p.pz - b.cz]
      const kN = effective(a, m.nx, m.ny, m.nz, rA[0], rA[1], rA[2]) + effective(b, m.nx, m.ny, m.nz, rB[0], rB[1], rB[2])
      const k1 = effective(a, t1[0], t1[1], t1[2], rA[0], rA[1], rA[2]) + effective(b, t1[0], t1[1], t1[2], rB[0], rB[1], rB[2])
      const k2 = effective(a, t2[0], t2[1], t2[2], rA[0], rA[1], rA[2]) + effective(b, t2[0], t2[1], t2[2], rB[0], rB[1], rB[2])
      const prev = old?.get(p.id)
      const imp = prev === undefined ? [0, 0, 0] : [prev[0], prev[1], prev[2]]
      cache.set(p.id, imp)
      const bkey = `${key}:${p.id}`
      let bias = bounce.get(bkey) ?? 0
      if (first) {
        const va = pointVelocity(a, rA[0], rA[1], rA[2], [0, 0, 0], kinematic)
        const vb = pointVelocity(b, rB[0], rB[1], rB[2], [0, 0, 0], kinematic)
        const vn = (va[0] - vb[0]) * m.nx + (va[1] - vb[1]) * m.ny + (va[2] - vb[2]) * m.nz
        const rest = Math.max(ea.bounce, eb.bounce)
        bias = vn < 0 - BOUNCE_THRESHOLD ? rest * 0 - rest * vn : 0
        bounce.set(bkey, bias)
      }
      return {
        rA,
        rB,
        lA: toLocal(a.rot, rA),
        lB: toLocal(b.rot, rB),
        depth: p.depth,
        mN: kN > 0 ? 1 / kN : 0,
        m1: k1 > 0 ? 1 / k1 : 0,
        m2: k2 > 0 ? 1 / k2 : 0,
        bias,
        imp,
      }
    })
    return { key, a, b, manifold: m, cache, points, solved: true, nx: m.nx, ny: m.ny, nz: m.nz, mu, t1, t2, kinematic }
  }

  // Wakes sleeping bodies that touch an awake moving body or share a joint with one, and links bodies into islands.
  #islands(bodies: readonly BodyState[], pairs: Pair[], joints: readonly Joint<BodyState>[]): void {
    const parent = new Map<BodyState, BodyState>()
    const find = (x: BodyState): BodyState => {
      let r = x
      while (parent.get(r) !== undefined && parent.get(r) !== r) r = parent.get(r) as BodyState
      return r
    }
    const union = (x: BodyState, y: BodyState) => {
      const rx = find(x)
      const ry = find(y)
      if (rx !== ry) parent.set(rx, ry)
    }
    for (const b of bodies) if (b.dynamic) parent.set(b, b)
    for (const p of pairs) if (p.a.dynamic && p.b.dynamic) union(p.a, p.b)
    for (const j of joints) if (j.b !== undefined && j.a.dynamic && j.b.dynamic) union(j.a as BodyState, j.b as BodyState)
    for (const b of bodies) if (b.dynamic) b.island = find(b)
    const awake = new Set<BodyState>()
    for (const b of bodies) {
      if (b.dynamic && !b.asleep) awake.add(b.island)
    }
    // A kinematic body that moves wakes what it touches and what is joined to it.
    for (const b of bodies) {
      if (b.dynamic || !b.kinematic) continue
      const moving = b.kvx !== 0 || b.kvy !== 0 || b.kvz !== 0 || b.kwx !== 0 || b.kwy !== 0 || b.kwz !== 0
      if (!moving) continue
      for (const other of bodies) if (other.dynamic && other.touching.has(b.entity.order)) awake.add(other.island)
      for (const j of joints) {
        if (j.a === b && j.b !== undefined && j.b.dynamic) awake.add((j.b as BodyState).island)
        if (j.b === b && j.a.dynamic) awake.add(j.a.island)
      }
    }
    for (const b of bodies) {
      if (b.dynamic && b.asleep && awake.has(b.island)) this.#wake(b)
    }
    for (let i = 0; i < pairs.length; i++) {
      const p = pairs[i]
      if (!p.solved && !p.a.asleep && !p.b.asleep) pairs[i] = this.#pair(p.key, p.a, p.b, p.manifold, new Map(), true)
      else if (p.solved && (p.a.asleep || p.b.asleep)) p.solved = false
    }
  }

  #sleep(bodies: readonly BodyState[]): void {
    const sleepy = new Map<BodyState, boolean>()
    const driven = new Set<BodyState>()
    for (const j of this.#jointList) {
      if (!j.enabled || !j.linked || j.init.kind !== 'hinge' || j.motorSpeed === 0 || j.motorTorque <= 0) continue
      if (!j.a.entity.engine.visible || (j.b !== undefined && !j.b.entity.engine.visible)) continue
      const limit = j.init.limit
      if (limit !== undefined && ((j.motorSpeed > 0 && j.angle >= limit[1] - 1e-3) || (j.motorSpeed < 0 && j.angle <= limit[0] + 1e-3))) continue
      driven.add(j.a)
      if (j.b !== undefined) driven.add(j.b)
    }
    for (const b of bodies) {
      if (!b.dynamic) continue
      if (!b.asleep) {
        const still = !driven.has(b) && b.vx * b.vx + b.vy * b.vy + b.vz * b.vz < SLEEP_SPEED * SLEEP_SPEED && b.wx * b.wx + b.wy * b.wy + b.wz * b.wz < SLEEP_SPIN * SLEEP_SPIN
        b.still = still && b.turns ? b.still + 1 : 0
      }
      const ok = b.turns && (b.asleep || b.still >= SLEEP_TICKS)
      sleepy.set(b.island, (sleepy.get(b.island) ?? true) && ok)
    }
    for (const b of bodies) {
      if (!b.dynamic || b.asleep) continue
      if (sleepy.get(b.island) === true) {
        b.asleep = true
        b.vx = b.vy = b.vz = 0
        b.wx = b.wy = b.wz = 0
        b.rates.fill(0)
        b.rated.fill(0)
        this.#writeRest(b)
      }
    }
  }

  #writeRest(b: BodyState): void {
    this.#writePosition(b)
    if (b.turns) this.#writeRotation(b)
  }

  #writePosition(b: BodyState): void {
    const e = b.entity.engine
    const r = b.rot
    e.x = b.cx - (r[0] * b.ox + r[1] * b.oy + r[2] * b.oz) + 0
    e.y = b.cy - (r[3] * b.ox + r[4] * b.oy + r[5] * b.oz) + 0
    e.z = b.cz - (r[6] * b.ox + r[7] * b.oy + r[8] * b.oz) + 0
  }

  #writeRotation(b: BodyState): void {
    const e = b.entity.engine
    const t = b.locked !== undefined ? { yaw: b.euler[0], pitch: b.euler[1], angle: b.euler[2] } : physicsTurn(b.rot, e)
    e.yaw = t.yaw + 0
    e.pitch = t.pitch + 0
    e.angle = t.angle + 0
  }

  // One nonlinear Gauss-Seidel pass over a contact: pushes each point out along the normal from where the bodies now are.
  #solveContactPosition(p: Pair): void {
    const { a, b } = p
    const n = [p.nx, p.ny, p.nz]
    for (const c of p.points) {
      const rA = toWorld(a.rot, c.lA)
      const rB = toWorld(b.rot, c.lB)
      const dx = a.cx + rA[0] - (b.cx + rB[0])
      const dy = a.cy + rA[1] - (b.cy + rB[1])
      const dz = a.cz + rA[2] - (b.cz + rB[2])
      const depth = c.depth - (dx * n[0] + dy * n[1] + dz * n[2])
      const err = Math.max(0, Math.min(MAX_CORRECTION, depth - PENETRATION_SLOP)) * POSITION_BIAS
      if (err <= 0) continue
      const k = effective(a, n[0], n[1], n[2], rA[0], rA[1], rA[2]) + effective(b, n[0], n[1], n[2], rB[0], rB[1], rB[2])
      if (!(k > 0)) continue
      const j = err / k
      moveBy(a, n[0] * j, n[1] * j, n[2] * j, rA, (body, x, y, z) => this.#turn(body as BodyState, x, y, z))
      moveBy(b, 0 - n[0] * j, 0 - n[1] * j, 0 - n[2] * j, rB, (body, x, y, z) => this.#turn(body as BodyState, x, y, z))
    }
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
    let { x, y, z } = d
    let len = Math.sqrt(x * x + y * y + z * z)
    // Scale only extreme directions, so ordinary rays keep the same floating-point result.
    if (len < EPSILON || !Number.isFinite(len)) {
      const scale = Math.max(Math.abs(x), Math.abs(y), Math.abs(z))
      if (scale === 0) throw new GameError('raycast direction must have non-zero length')
      x /= scale
      y /= scale
      z /= scale
      len = Math.sqrt(x * x + y * y + z * z)
    }
    const dx = x / len
    const dy = y / len
    const dz = z / len
    const maxDist = maxDistance(options?.maxDistance)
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
    const position = checkVec3({ x: entity.engine.x + res.moved.x, y: entity.engine.y + res.moved.y, z: entity.engine.z + res.moved.z }, `moveAndSlide: position of "${entity.name}"`)
    entity.engine.x = position.x
    entity.engine.y = position.y
    entity.engine.z = position.z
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
    const maxDist = maxDistance(options?.maxDistance)
    // Orthographic cameras look both behind and ahead along their axis; start the pick ray behind the camera so objects at z=0 in front or behind can be hit.
    const start =
      eye.lens === 'orthographic'
        ? pt(origin.x - direction.x * maxDist, origin.y - direction.y * maxDist, origin.z - direction.z * maxDist)
        : origin
    const limit = eye.lens === 'orthographic' ? maxDist * 2 : maxDist
    const includeNonColliders = options?.includeNonColliders ?? false
    this.#checkModels(includeNonColliders)
    const candidates = this.#queryCandidates(options, includeNonColliders)
    if (eye.lens === 'orthographic' && maxDist > 10_000) {
      return raycastCandidates(origin, direction.x, direction.y, direction.z, maxDist, candidates, this.#models, !includeNonColliders, true)[0] ?? null
    }
    const hits = raycastCandidates(start, direction.x, direction.y, direction.z, limit, candidates, this.#models, !includeNonColliders)
    const hit = hits[0] ?? null
    if (hit === null || eye.lens !== 'orthographic') return hit
    return Object.freeze({ ...hit, distance: hit.distance - maxDist + 0 })
  }

  #resolveBody(ref: EntityRef, what: string): Stored {
    let entity: Stored | undefined
    if (typeof ref === 'string') entity = this.#byName.get(ref)
    else if (typeof ref === 'object' && ref !== null) entity = storedOf(ref) ?? this.#byName.get(ref.name)
    if (entity === undefined || entity.gate !== this.#all[0]?.gate) throw new GameError(`${what}: unknown entity ${show(ref)}`)
    if (!entity.hasPhysics) throw new GameError(`${what}: entity "${entity.name}" has no rigidbody or collider`)
    if (!isOpen(entity)) throw new GameError(`entity "${entity.name}" is read-only here; only start and update change the game`)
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
    return cameraOf(entity)
  }

  #queryCandidates(options: QueryOptions | undefined, includeNonColliders: boolean): Stored[] {
    this.#checkModels(includeNonColliders)
    // JavaScript's bitwise operators, like ~2 or 1 << 31, give signed 32-bit masks.
    const mask = options?.mask ?? 0xffffffff
    if (typeof mask !== 'number' || !Number.isInteger(mask) || mask < -0x80000000 || mask > 0xffffffff) {
      throw new GameError(`mask must be a 32-bit integer, got ${show(mask)}`)
    }
    const includeTriggers = options?.includeTriggers ?? false
    const ignoreSet = new Set<string>()
    if (options?.ignore !== undefined) {
      const list = Array.isArray(options.ignore) ? options.ignore : [options.ignore]
      for (const item of list) {
        if (item === null || item === undefined) continue
        const name: unknown = typeof item === 'string' ? item : typeof item === 'object' ? item.name : undefined
        if (typeof name !== 'string') throw new GameError(`ignore takes entity names or entities, got ${show(item)}`)
        ignoreSet.add(name)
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
