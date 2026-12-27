import { defineGame, group, type Entities } from 'threejam'

const entities = {
  camera: { lens: 'orthographic' },
  bodies: group(500, (i) => ({
    x: (i % 23) - 11.5,
    y: Math.floor(i / 23) - 11.5,
    w: 0.3,
    h: 0.3,
    d: 0.3,
    shape: i % 2 === 0 ? 'square' as const : 'circle' as const,
    color: 'orange',
    rigidbody: 'dynamic' as const,
    collider: i % 2 === 0 ? 'box' as const : 'sphere' as const,
    gravityScale: 0,
    bounce: 1,
    lockPositionZ: true,
    lockRotation: true,
    vx: ((i % 3) - 1) * 0.8 + 0.3,
    vy: ((i % 5) - 2) * 0.4,
  })),
} satisfies Entities

export default defineGame({
  title: '2D physics, 500 bodies',
  entities,
  update(world) {
    for (const body of world.bodies) {
      if (Math.abs(body.x) > 12.5) {
        body.x = Math.sign(body.x) * 12.5
        body.vx = -body.vx
      }
      if (Math.abs(body.y) > 12.5) {
        body.y = Math.sign(body.y) * 12.5
        body.vy = -body.vy
      }
    }
  },
})
