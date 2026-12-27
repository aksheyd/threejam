import { defineGame, group, type Entities } from 'threejam'

const entities = {
  camera: { lens: 'perspective', y: 1, z: 5 },
  sun: { light: 'sun', pitch: -1 },
  floor: { y: -1, w: 4, h: 0.2, d: 4, shape: 'box', color: 'gray', rigidbody: 'static', collider: 'box' },
  boxes: group(20, (i) => ({
    x: (i % 5) * 0.6 - 1.2,
    y: Math.floor(i / 5) * 0.5,
    w: 0.3,
    h: 0.3,
    d: 0.3,
    shape: 'box' as const,
    color: 'blue',
    rigidbody: 'dynamic' as const,
    collider: 'box' as const,
    bounce: 0.8,
    vx: 0.4,
    vy: 1,
  })),
} satisfies Entities

export default defineGame({
  title: '3D benchmark',
  entities,
  update(world) {
    for (const box of world.boxes) {
      if (box.grounded) box.vy = 2
      if (box.x > 1.8 || box.x < -1.8) box.vx = -box.vx
    }
  },
})
