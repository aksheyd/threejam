import assert from 'node:assert/strict'
import { test } from 'node:test'
import { forward, simulate } from 'threejam'
import autopilot from './autopilot.ts'
import skyhop from './game.ts'

test('the autopilot takes every gem and reaches the flag without a fall', () => {
  const { world, logs, reached } = simulate(skyhop, { ticks: 1200, drive: autopilot, until: ({ world }) => world.game.state === 'won' })
  assert.deepEqual([reached, world.game.gems, world.game.lives, world.message.text], [true, 5, 3, 'YOU MADE IT'])
  assert.deepEqual(logs.map(({ text }) => text.replace(/ at tick \d+/, '')), ['gem 1', 'gem 2', 'gem 3', 'gem 4', 'gem 5', 'won with 5 gems'])
})

test('nothing moves the player until Space starts the game, and then it runs the way it faces', () => {
  const waiting = simulate(skyhop, { ticks: 60, hold: ['W'] }).world
  assert.deepEqual([waiting.game.state, waiting.player.z], ['ready', 0.4])
  const { player } = simulate(skyhop, { ticks: 13, press: ['Space@1'], hold: ['W@2-13', 'D@2-13'] }).world
  const facing = forward(player)
  const ran = 2.2 * (12 / 60)
  assert.ok(Math.abs(player.x - facing.x * ran) < 1e-3 && Math.abs(player.z - facing.z * ran) < 1e-3, `at ${player.x}, ${player.z}`)
  assert.equal(player.grounded, true)
  assert.equal(player.groundedOn, 'islands[0]')
  assert.equal(player.animation, 'run')
})

test('a fall costs a life and puts the player back on its last island, and the third ends the game until Space', () => {
  const { world, logs, tick } = simulate(skyhop, { ticks: 900, press: ['Space@1'], hold: ['A@2-'], until: ({ world }) => world.game.state === 'over' })
  assert.deepEqual([world.game.state, world.player.last, logs.map(({ text }) => text)], ['over', 0, ['fell, 2 left', 'fell, 1 left', 'fell, 0 left']])
  const again = simulate(skyhop, { ticks: tick + 1, press: [`Space@1,${tick + 1}`], hold: ['A@2-'] }).world
  assert.deepEqual([again.game.state, again.game.lives, again.message.visible], ['play', 3, false])
})

test("an island's side stops the player, and a swinging one carries it", () => {
  const { world } = simulate(skyhop, { ticks: 90, press: ['Space@1'], set: ['islands[1].z=-1.7', 'islands[1].y=0.15'], hold: ['W@2-'] })
  assert.ok(Math.abs(world.player.z - (-1.7 + 0.7 + 0.12)) < 0.02, `at ${world.player.z}`)
  const swung = simulate(skyhop, { ticks: 90, press: ['Space@1'], set: ['islands[0].sway=0.8'] }).world
  assert.ok(Math.abs(swung.player.x - swung.islands[0].x) < 0.15, `player ${swung.player.x} vs island ${swung.islands[0].x}`)
  assert.ok(Math.abs(swung.player.x) > 0.25)
})
