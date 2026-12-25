// Ragdoll, a 3D playground for joints: a ragdoll of eleven bodies held by ten joints falls, a tilted box tips onto its face, and a GLB hero drops.
// Space knocks the ragdoll over, R puts everything back, and W, A, S, and D turn the camera.
import { defineGame, group, look, type Context, type Entities, type JointInit, type Point3, type World } from 'threejam'

const FLOOR = 12
const SKIN = '#e8b48a'
const SHIRT = '#3d7bd9'
const PANTS = '#2f3a56'
const WHITE = '#f4f6fb'

type Part = { x: number; y: number; z: number; w: number; h: number; d: number; angle: number; mass: number; color: string; shape: 'box' | 'sphere' | 'cylinder' }

// Limbs lie along y, as capsules do; the arms are turned to hang outward a little.
const PARTS: Record<string, Part> = {
  pelvis: { x: 0, y: 1.05, z: 0, w: 0.36, h: 0.2, d: 0.22, angle: 0, mass: 4, color: PANTS, shape: 'box' },
  chest: { x: 0, y: 1.38, z: 0, w: 0.42, h: 0.46, d: 0.24, angle: 0, mass: 4, color: SHIRT, shape: 'box' },
  head: { x: 0, y: 1.78, z: 0, w: 0.26, h: 0.26, d: 0.26, angle: 0, mass: 1.5, color: SKIN, shape: 'sphere' },
  upperArmL: { x: -0.32, y: 1.46, z: 0, w: 0.12, h: 0.3, d: 0.12, angle: -0.25, mass: 1, color: SHIRT, shape: 'cylinder' },
  forearmL: { x: -0.39, y: 1.18, z: 0, w: 0.1, h: 0.28, d: 0.1, angle: -0.25, mass: 1, color: SKIN, shape: 'cylinder' },
  upperArmR: { x: 0.32, y: 1.46, z: 0, w: 0.12, h: 0.3, d: 0.12, angle: 0.25, mass: 1, color: SHIRT, shape: 'cylinder' },
  forearmR: { x: 0.39, y: 1.18, z: 0, w: 0.1, h: 0.28, d: 0.1, angle: 0.25, mass: 1, color: SKIN, shape: 'cylinder' },
  thighL: { x: -0.1, y: 0.76, z: 0, w: 0.15, h: 0.4, d: 0.15, angle: 0, mass: 1, color: PANTS, shape: 'cylinder' },
  shinL: { x: -0.1, y: 0.34, z: 0, w: 0.12, h: 0.42, d: 0.12, angle: 0, mass: 1, color: PANTS, shape: 'cylinder' },
  thighR: { x: 0.1, y: 0.76, z: 0, w: 0.15, h: 0.4, d: 0.15, angle: 0, mass: 1, color: PANTS, shape: 'cylinder' },
  shinR: { x: 0.1, y: 0.34, z: 0, w: 0.12, h: 0.42, d: 0.12, angle: 0, mass: 1, color: PANTS, shape: 'cylinder' },
}

const NAMES = Object.keys(PARTS)

// Where each pair of bodies meets, in the world at the start.
const JOINTS: Record<string, JointInit> = {
  spine: { kind: 'ball', a: 'bodies[0]', b: 'bodies[1]', anchor: { x: 0, y: 1.15, z: 0 }, swing: 0.5, twist: [-0.5, 0.5] },
  neck: { kind: 'ball', a: 'bodies[1]', b: 'bodies[2]', anchor: { x: 0, y: 1.63, z: 0 }, swing: 0.6 },
  shoulderL: { kind: 'ball', a: 'bodies[1]', b: 'bodies[3]', anchor: { x: -0.27, y: 1.58, z: 0 }, swing: 1.4 },
  elbowL: { kind: 'hinge', a: 'bodies[3]', b: 'bodies[4]', anchor: { x: -0.355, y: 1.32, z: 0 }, axis: { x: 1, y: 0, z: 0 }, limit: [0, 2.4] },
  shoulderR: { kind: 'ball', a: 'bodies[1]', b: 'bodies[5]', anchor: { x: 0.27, y: 1.58, z: 0 }, swing: 1.4 },
  elbowR: { kind: 'hinge', a: 'bodies[5]', b: 'bodies[6]', anchor: { x: 0.355, y: 1.32, z: 0 }, axis: { x: 1, y: 0, z: 0 }, limit: [0, 2.4] },
  hipL: { kind: 'ball', a: 'bodies[0]', b: 'bodies[7]', anchor: { x: -0.1, y: 0.96, z: 0 }, swing: 1.0, twist: [-0.6, 0.6] },
  kneeL: { kind: 'hinge', a: 'bodies[7]', b: 'bodies[8]', anchor: { x: -0.1, y: 0.55, z: 0 }, axis: { x: 1, y: 0, z: 0 }, limit: [-2.4, 0] },
  hipR: { kind: 'ball', a: 'bodies[0]', b: 'bodies[9]', anchor: { x: 0.1, y: 0.96, z: 0 }, swing: 1.0, twist: [-0.6, 0.6] },
  kneeR: { kind: 'hinge', a: 'bodies[9]', b: 'bodies[10]', anchor: { x: 0.1, y: 0.55, z: 0 }, axis: { x: 1, y: 0, z: 0 }, limit: [-2.4, 0] },
}

const WALLS: readonly Point3[] = [
  { x: 0, y: 0.25, z: -FLOOR / 2 },
  { x: 0, y: 0.25, z: FLOOR / 2 },
  { x: -FLOOR / 2, y: 0.25, z: 0 },
  { x: FLOOR / 2, y: 0.25, z: 0 },
]

const entities = {
  camera: { lens: 'perspective' as const, fov: 0.9, x: 3, y: 3, z: 6, orbit: 0.35, rise: 1.9 },
  sun: { light: 'sun' as const, yaw: -0.6, pitch: -1, color: '#fff4e0', power: 0.9, range: 14 },
  sky: { light: 'ambient' as const, color: '#c8dcff', power: 0.5 },
  floor: {
    x: 0,
    y: -0.25,
    z: 0,
    w: FLOOR,
    h: 0.5,
    d: FLOOR,
    shape: 'box' as const,
    color: '#5d6b82',
    roughness: 0.9,
    rigidbody: 'static' as const,
    collider: 'box' as const,
    friction: 0.8,
  },
  walls: group(WALLS.length, (i) => ({
    ...WALLS[i],
    w: i < 2 ? FLOOR + 0.4 : 0.4,
    h: 0.5,
    d: i < 2 ? 0.4 : FLOOR + 0.4,
    shape: 'box' as const,
    color: '#7b89a3',
    rigidbody: 'static' as const,
    collider: 'box' as const,
  })),
  ramp: {
    x: -3.6,
    y: 0.3,
    z: -3.2,
    w: 1.6,
    h: 0.2,
    d: 2.4,
    pitch: -0.3,
    shape: 'box' as const,
    color: '#8fa0bd',
    rigidbody: 'static' as const,
    collider: 'box' as const,
    friction: 0.8,
  },
  bodies: group(NAMES.length, (i) => {
    const p = PARTS[NAMES[i]]
    return {
      x: p.x,
      y: p.y,
      z: p.z,
      w: p.w,
      h: p.h,
      d: p.d,
      angle: p.angle,
      shape: p.shape,
      color: p.color,
      roughness: 0.6,
      rigidbody: 'dynamic' as const,
      collider: p.shape === 'cylinder' ? ('capsule' as const) : p.shape,
      mass: p.mass,
      friction: 0.7,
      angularDrag: 0.5,
      home_x: p.x,
      home_y: p.y,
      home_z: p.z,
      home_angle: p.angle,
    }
  }),
  crate: {
    x: 1.7,
    y: 1.5,
    z: -2.2,
    w: 0.8,
    h: 0.8,
    d: 0.8,
    angle: 0.4,
    shape: 'box' as const,
    color: '#c88b4a',
    roughness: 0.75,
    rigidbody: 'dynamic' as const,
    collider: 'box' as const,
    friction: 0.7,
    home_x: 1.7,
    home_y: 1.5,
    home_z: -2.2,
    home_angle: 0.4,
  },
  hero: {
    model: 'hero.glb',
    x: -2.0,
    y: 1,
    z: 0.6,
    rigidbody: 'dynamic' as const,
    collider: 'box' as const,
    friction: 0.7,
    home_x: -2.0,
    home_y: 1,
    home_z: 0.6,
  },
  hint: { y: 1.35, text: 'SPACE KNOCK - R RESET - WASD ORBIT', size: 0.09, color: WHITE, hud: true },
  game: { knocks: 0, ticks: 0 },
} satisfies Entities

type Ragdoll = World<typeof entities>

function reset(world: Ragdoll, ctx: Context): void {
  for (const body of [...world.bodies, world.crate, world.hero]) {
    body.x = body.home_x
    body.y = body.home_y
    body.z = body.home_z
    body.angle = 'home_angle' in body ? body.home_angle : 0
    body.yaw = 0
    body.pitch = 0
    body.vx = 0
    body.vy = 0
    body.vz = 0
    body.vYaw = 0
    body.vPitch = 0
    body.vAngle = 0
  }
  for (const name of Object.keys(JOINTS)) ctx.joints[name].relink()
  world.game.ticks = 0
}

function place(world: Ragdoll): void {
  const { camera } = world
  camera.x = Math.sin(camera.orbit) * 4.6
  camera.z = Math.cos(camera.orbit) * 4.6
  camera.y = camera.rise
  look(camera, { x: 0, y: 0.8, z: 0 })
}

export default defineGame({
  title: 'Ragdoll',
  background: '#1c2433',
  entities,
  joints: JOINTS,
  start(world) {
    place(world)
  },
  update(world, ctx) {
    const { camera, game } = world
    game.ticks += 1
    const { held, pressed } = ctx.input
    if (held('A')) camera.orbit -= 0.03
    if (held('D')) camera.orbit += 0.03
    if (held('W')) camera.rise = Math.min(6, camera.rise + 0.04)
    if (held('S')) camera.rise = Math.max(0.8, camera.rise - 0.04)
    camera.orbit += 0.002
    place(world)
    if (pressed('R')) reset(world, ctx)
    if (pressed('Space')) {
      const chest = world.bodies[1]
      ctx.applyImpulse(chest, { x: 0, y: 18, z: -40 }, { x: chest.x + 0.1, y: chest.y + 0.15, z: chest.z })
      game.knocks += 1
      ctx.play('hit')
    }
  },
})
