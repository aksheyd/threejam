import { defineGame, group, type Entities } from 'threejam'

const entities = {
  camera: { lens: 'orthographic' },
  shapes: group(100, (i) => ({
    x: (i % 10) * 0.36 - 1.62,
    y: Math.floor(i / 10) * 0.27 - 1.2,
    w: 0.12,
    h: 0.12,
    shape: i % 2 === 0 ? 'square' as const : 'circle' as const,
    color: 'orange',
    vx: 0.5 + (i % 5) * 0.1,
  })),
} satisfies Entities

export default defineGame({
  title: '2D benchmark',
  entities,
  update(world, ctx) {
    for (const shape of world.shapes) {
      shape.x += shape.vx * ctx.dt
      if (shape.x > 1.9 || shape.x < -1.9) shape.vx = -shape.vx
    }
  },
})
