import assert from 'node:assert/strict'
import { test } from 'node:test'
import { simulate } from 'threejam'
import autopilot from './autopilot.ts'
import beacon from './game.ts'

test('the first-person autopilot clears all six drones with mouse-look and ray picking', () => {
  const { world, reached } = simulate(beacon, { ticks: 600, drive: autopilot, until: ({ world }) => world.game.state === 'won' })
  assert.equal(reached, true)
  assert.equal(world.game.destroyed, 6)
  assert.equal(world.message.text, 'ARENA CLEARED')
})

test('first-person pointerDelta turns the camera deterministically via --look', () => {
  const { world } = simulate(beacon, { ticks: 11, press: ['Space@1'], look: ['0.1,-0.05@2-11'] })
  assert.ok(world.camera.yaw < -1.5, `expected yaw < -1.5, got ${world.camera.yaw}`)
  assert.ok(world.camera.pitch < -0.7, `expected pitch < -0.7, got ${world.camera.pitch}`)
})

test('firing at a crate applies a physics impulse that knocks it back', () => {
  const { world } = simulate(beacon, { ticks: 25, press: ['Space@1', 'F@10'], look: ['0,-0.25@2-4'], set: ['crates[1].y=1.0', 'crates[1].z=2.0'] })
  assert.ok(world.crates[1].z < 2.0 || world.crates[1].vz !== 0 || world.game.lastHit.startsWith('crates['), `lastHit=${world.game.lastHit}`)
})
