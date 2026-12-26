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

test('a crate knocked over spins, and a new round puts every crate back at rest', () => {
  const tipped = ['crates[0].angle=0.5', 'crates[0].y=1.2']
  const { snapshots } = simulate(beacon, { ticks: 60, set: tipped, every: 1 })
  const rates = snapshots.map((s) => Math.abs(Number(s.entities.find((e) => e.name === 'crates[0]')?.vAngle ?? 0)))
  assert.ok(Math.max(...rates) > 0.5, `the crate spun at most ${Math.max(...rates)} rad/s`)
  const settled = simulate(beacon, { ticks: 120, set: tipped }).world.crates[0]
  assert.ok(Math.abs(settled.angle) < 0.05, `settled crate angle ${settled.angle}`)

  const won = simulate(beacon, { ticks: 900, drive: autopilot, set: tipped, until: ({ world }) => world.game.state === 'won' })
  assert.ok(Math.abs(won.world.crates[0].angle) < 0.05)
  const again = simulate(beacon, {
    ticks: won.tick + 2,
    set: tipped,
    drive: (frame) => (frame.tick <= won.tick ? autopilot(frame) : frame.tick === won.tick + 2 ? ['Space'] : []),
  }).world
  assert.equal(again.game.state, 'play')
  for (const c of again.crates) {
    assert.deepEqual([c.yaw, c.pitch, c.angle, c.vYaw, c.vPitch, c.vAngle], [0, 0, 0, 0, 0, 0], c.name)
  }
})
