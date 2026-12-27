import { defineGame, group, type Entities } from 'threejam'

const entities = {
  camera: { lens: 'perspective', y: 10, z: 20 },
  sun: { light: 'sun', pitch: -1 },
  floor: { y: -1, w: 200, h: 0.2, d: 200, shape: 'box', color: 'gray', rigidbody: 'static', collider: 'box' },
  bodies: group(300, (i) => ({
    x: (i % 9) * 0.8 - 3.6,
    z: (Math.floor(i / 9) % 9) * 0.8 - 3.6,
    y: 0.5 + Math.floor(i / 81) * 0.5,
    w: 0.3,
    h: 0.3,
    d: 0.3,
    shape: i % 3 === 0 ? 'sphere' as const : 'box' as const,
    color: 'blue',
    rigidbody: 'dynamic' as const,
    collider: i % 3 === 0 ? 'sphere' as const : 'box' as const,
    bounce: 0.8,
    vx: 0.4,
    vy: 1,
  })),
} satisfies Entities

export default defineGame({
  title: '3D physics, 300 bodies',
  entities,
  update(world) {
    for (const body of world.bodies) {
      if (body.grounded) body.vy = 2
      if (body.y < -5) {
        body.y = 1
        body.vy = 0
      }
    }
  },
})
