import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Session, defineGame, forward, look, simulate, type Entities, type Point3 } from '../src/index.ts'
import { attach, ray, worldToScreen } from '../src/space.ts'

function near(actual: Point3, expected: Point3): void {
  for (const axis of ['x', 'y', 'z'] as const) assert.ok(Math.abs(actual[axis] - expected[axis]) < 1e-9, `${JSON.stringify(actual)} should be ${JSON.stringify(expected)}`)
}

const LEVEL = { angle: 0, yaw: 0, pitch: 0 }

test('an entity faces -z until it turns, left by yaw and up by pitch, and look turns it to face a point, keeping its yaw when the point is straight up or down', () => {
  near(forward(LEVEL), { x: 0, y: 0, z: -1 })
  near(forward({ yaw: Math.PI / 2, pitch: 0 }), { x: -1, y: 0, z: 0 })
  near(forward({ yaw: 1, pitch: Math.PI / 2 }), { x: 0, y: 1, z: 0 })
  const eye = { x: 1, y: 2, z: 3, yaw: 0, pitch: 0 }
  look(eye, { x: 3, y: 1, z: 5 })
  near(forward(eye), { x: 2 / 3, y: -1 / 3, z: 2 / 3 })
  const { yaw } = eye
  look(eye, { x: 1, y: 9, z: 3 })
  assert.deepEqual([eye.yaw, eye.pitch], [yaw, Math.PI / 2])
})

test("a part's place and turn follow its entity's turn about every axis", () => {
  const owner = { x: 1, y: -2, z: 3, angle: 0.5, yaw: 0.3, pitch: -0.7 }
  const part = { x: 0, y: 0, z: 0, angle: 0.1, yaw: -0.2, pitch: 0.6 }
  const both = attach(owner, part)
  // Each axis of the part, turned by its entity, is that axis of the two turns together.
  for (const axis of [{ x: 1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: 1 }]) {
    const inPart = attach(part, { ...axis, ...LEVEL })
    near(attach(both, { ...axis, ...LEVEL }), attach(owner, { ...inPart, ...LEVEL }))
  }
  const ahead = forward(owner)
  near(attach(owner, { x: 0, y: 0, z: -2, ...LEVEL }), { x: 1 + 2 * ahead.x, y: -2 + 2 * ahead.y, z: 3 + 2 * ahead.z })
  // An entity turned only by angle, and a part turned only by pitch, still make one turn.
  near(forward(attach({ x: 0, y: 0, z: 0, angle: Math.PI / 2, yaw: 0, pitch: 0 }, { ...part, angle: 0, yaw: 0, pitch: Math.PI / 2 })), { x: -1, y: 0, z: 0 })
})

test('the first visible camera is the one a frame is drawn through, and a game without one gets the flat view of x from -2 to 2 and y from -1.5 to 1.5', () => {
  const plain = new Session(defineGame({ entities: { ball: { w: 1 } }, update() {} }))
  const eye = plain.eye()
  assert.deepEqual([eye.lens, eye.zoom, eye.x, eye.y], ['orthographic', 1, 0, 0])
  const { z, d, yaw, pitch, hud } = plain.world.ball
  assert.deepEqual([z, d, yaw, pitch, hud], [0, 1, 0, 0, false])
  const session = new Session(
    defineGame({ entities: { near: { lens: 'perspective', z: 4 }, far: { lens: 'orthographic', zoom: 0.5 }, lamp: { light: 'point', y: 2 } }, update: ({ near, lamp }) => void (near.visible = lamp.visible = false) }),
  )
  assert.deepEqual([session.eye().name, session.lights().map(({ name, light, range }) => [name, light, range])], ['near', [['lamp', 'point', 10]]])
  session.step([])
  assert.deepEqual([session.eye().name, session.lights()[0].visible], ['far', false])
  assert.deepEqual(session.state()[0], { name: 'near', x: 0, y: 0, visible: false, lens: 'perspective', z: 4 })
})

test('a part inherits hud from its container and cannot change it independently', () => {
  const game = defineGame({
    entities: { ship: { parts: { wing: { shape: 'box', z: -2 } } } },
    update({ ship }) {
      if (ship.hud) {
        // @ts-expect-error a part inherits hud
        ship.parts.wing.hud = false
      }
      ship.hud = true
      ship.yaw = Math.PI / 2
    },
  })
  const session = new Session(game)
  session.step([])
  near(session.drawables()[0], { x: -2, y: 0, z: 0 })
  assert.equal(session.drawables()[0].hud, true)
  assert.equal(session.world.ship.parts.wing.hud, true)
  assert.throws(() => session.step([]), /set hud on "ship"/)
  assert.throws(() => simulate(game, { ticks: 0, set: ['ship.parts.wing.hud=true'] }), /set hud on "ship"/)
})

test('cameras, lights, and the fields of 3D are checked where they are set, and fov, zoom, power, and range stay free for other entities', () => {
  const failing = (entities: Entities) => () => new Session(defineGame({ entities, update() {} }))
  // @ts-expect-error a lens is one of two
  assert.throws(failing({ eye: { lens: 'fisheye' } }), /entity "eye": lens must be "orthographic" or "perspective", got "fisheye"/)
  assert.throws(failing({ eye: { lens: 'perspective', fov: 60 } }), /entity "eye": fov must be between 0 and pi, since it's in radians, got 60/)
  assert.throws(failing({ eye: { lens: 'orthographic', zoom: 0 } }), /entity "eye": zoom must be greater than 0/)
  assert.throws(failing({ eye: { lens: 'orthographic', hud: true } }), /entity "eye" is a camera, so it can't have hud/)
  // @ts-expect-error a light is one of four
  assert.throws(failing({ lamp: { light: 'area' } }), /entity "lamp": light must be "sun", "point", "spot", or "ambient", got "area"/)
  assert.throws(failing({ lamp: { light: 'point', power: -1 } }), /entity "lamp": power must be 0 or more, got -1/)
  assert.throws(failing({ crate: { shape: 'box', d: 0 } }), /entity "crate": d must be greater than 0/)
  // @ts-expect-error cameras cannot be parts
  assert.throws(failing({ ship: { parts: { eye: { lens: 'perspective' } } } }), /entity "ship\.parts\.eye" is a camera, and a part must be a shape, text, or model/)
  // @ts-expect-error parts inherit hud
  assert.throws(failing({ ship: { parts: { label: { text: 'A', hud: true } } } }), /entity "ship\.parts\.label": a part is on the screen or in the world with its entity, so set hud on "ship"/)
  const { world } = simulate(defineGame({ entities: { gun: { w: 1, power: 3, range: -2, zoom: 'x2', fov: false } }, update: ({ gun }) => void (gun.power += 1) }), { ticks: 1 })
  assert.deepEqual([world.gun.power, world.gun.range, world.gun.zoom, world.gun.fov], [4, -2, 'x2', false])
})

test('look faces targets at very large and very small distances', () => {
  const expected = { x: 0, y: 0, z: 0, yaw: 0.3, pitch: 0 }
  look(expected, { x: 1, y: 1, z: -1 })
  for (const scale of [1e-170, 1e-160, 1e155, 1e308]) {
    const actual = { x: 0, y: 0, z: 0, yaw: 0.3, pitch: 0 }
    look(actual, { x: scale, y: scale, z: -scale })
    assert.ok(Math.abs(actual.yaw - expected.yaw) < 1e-12 && Math.abs(actual.pitch - expected.pitch) < 1e-12, `scale ${scale}: ${JSON.stringify(actual)}`)
  }
})

test('perspective cameras keep their directions and projections at extreme values', () => {
  const camera = { x: 0, y: 0, z: 0, angle: 0, yaw: 0, pitch: 0, lens: 'perspective' as const, fov: 1, zoom: 1 }
  for (const zoom of [1e-200, 1e-300, 1e-320]) {
    const { direction } = ray({ ...camera, zoom }, { x: 1, y: 1 })
    near(direction, { x: Math.SQRT1_2, y: Math.SQRT1_2, z: 0 })
    near(ray({ ...camera, zoom }, { x: 0, y: 0 }).direction, { x: 0, y: 0, z: -1 })
  }
  const expected = worldToScreen(camera, { x: 1, y: 0, z: -1 })
  const actual = worldToScreen(camera, { x: 1e-320, y: 0, z: -1e-320 })
  assert.ok(expected !== null && actual !== null)
  assert.ok(Math.abs(actual.x - expected.x) < 1e-9, JSON.stringify(actual))
  assert.equal(actual.y, 0)
})
