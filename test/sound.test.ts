import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'
import { join } from 'node:path'
import { ROOT } from '../src/package.ts'
import type * as Sound from '../src/browser/sound.ts'
import type { Eye } from '../src/types.ts'
import { CHROME, testChrome } from './chrome.ts'

test('browser sounds fade with distance, and a reset drops sounds waiting for the audio to wake', { skip: !CHROME && 'needs Chrome' }, async () => {
  const bundle = await build({ entryPoints: [join(ROOT, 'src', 'browser', 'sound.ts')], bundle: true, format: 'iife', globalName: 'Sound', platform: 'browser', write: false })
  const chrome = await testChrome()
  try {
    const tab = await chrome.browser.newPage()
    await tab.setContent('<!doctype html><html><body></body></html>')
    await tab.addScriptTag({ content: bundle.outputFiles[0].text })
    const result = await tab.evaluate(async () => {
      const { Speaker } = Reflect.get(window, 'Sound') as typeof Sound
      let state: AudioContextState = 'suspended'
      let wake = () => {}
      const played: number[] = []
      const gains: number[] = []
      const frequencies = new Map<AudioParam, number>()
      const contexts: AudioContext[] = []
      const Original = window.AudioContext
      window.AudioContext = class extends Original {
        constructor() {
          super()
          contexts.push(this)
        }
        override get state(): AudioContextState {
          return state
        }
        override resume(): Promise<void> {
          return new Promise((done) => {
            wake = () => {
              state = 'running'
              done()
            }
          })
        }
      }
      const setFrequency = AudioParam.prototype.setValueAtTime
      const ramp = AudioParam.prototype.linearRampToValueAtTime
      AudioParam.prototype.setValueAtTime = function (this: AudioParam, value: number, time: number) {
        frequencies.set(this, value)
        return setFrequency.call(this, value, time)
      }
      AudioParam.prototype.linearRampToValueAtTime = function (this: AudioParam, value: number, time: number) {
        gains.push(value)
        return ramp.call(this, value, time)
      }
      const start = OscillatorNode.prototype.start
      OscillatorNode.prototype.start = function (this: OscillatorNode, when?: number) {
        played.push(frequencies.get(this.frequency) ?? 0)
        start.call(this, when)
      }
      try {
        const speaker = new Speaker({})
        speaker.unlock()
        speaker.play({ tick: 1, name: 'blip', volume: 1, pitch: 1 })
        speaker.clear()
        speaker.play({ tick: 1, name: 'blip', volume: 1, pitch: 2 })
        wake()
        await Promise.resolve()
        await Promise.resolve()
        const afterReset = [...played]
        played.length = 0
        gains.length = 0
        const listener: Eye = { name: 'camera', x: 0, y: 0, z: 0, angle: 0, yaw: 0, pitch: 0, lens: 'orthographic', fov: 60, zoom: 1, near: 0.1, far: 100 }
        for (const x of [0, 5, 10, 20, 30]) speaker.play({ tick: 2, name: 'blip', volume: 1, pitch: 1, at: { x, y: 0, z: 0 }, range: 20 }, listener)
        const positional = played.length
        const positionalGains = [...gains]
        const stopped: number[] = []
        const stop = AudioScheduledSourceNode.prototype.stop
        AudioScheduledSourceNode.prototype.stop = function (this: AudioScheduledSourceNode, when?: number) {
          if (when === undefined) stopped.push(1)
          stop.call(this, when)
        }
        speaker.play({ tick: 3, name: 'lose', volume: 1, pitch: 1 })
        speaker.clear()
        const stoppedByReset = stopped.length
        speaker.clear()
        speaker.play({ tick: 1, name: 'blip', volume: 1, pitch: 3 })
        return { afterReset, played: positional, gains: positionalGains, stoppedByReset, stoppedTwice: stopped.length, last: played.at(-1) }
      } finally {
        await Promise.all(contexts.map((context) => context.close()))
      }
    })
    assert.deepEqual(result.afterReset, [1760])
    assert.equal(result.played, 3)
    // A blip plays at 0.3 of the volume asked for, and loses volume with the square of the distance left before its range.
    const expected = [0.3, 0.3 * 0.75 * 0.75, 0.3 * 0.5 * 0.5]
    assert.equal(result.gains.length, expected.length)
    for (const [i, gain] of result.gains.entries()) assert.ok(Math.abs(gain - expected[i]) < 1e-9, `sound ${i}: ${gain}, expected ${expected[i]}`)
    // The initial blip, three positional blips, and the two oscillators of lose were playing; the new blip after the reset still plays.
    assert.equal(result.stoppedByReset, 6)
    assert.equal(result.stoppedTwice, 6)
    assert.equal(result.last, 2640)
  } finally {
    await chrome.close()
  }
})

test('sound files requested while decoding play when ready, unless the game resets first', { skip: !CHROME && 'needs Chrome' }, async () => {
  const bundle = await build({ entryPoints: [join(ROOT, 'src', 'browser', 'sound.ts')], bundle: true, format: 'iife', globalName: 'Sound', platform: 'browser', write: false })
  const chrome = await testChrome()
  try {
    const tab = await chrome.browser.newPage()
    await tab.setContent('<!doctype html><html><body></body></html>')
    await tab.addScriptTag({ content: bundle.outputFiles[0].text })
    const result = await tab.evaluate(async () => {
      const { Speaker } = Reflect.get(window, 'Sound') as typeof Sound
      const Original = window.AudioContext
      const fetchBefore = window.fetch
      const start = AudioBufferSourceNode.prototype.start
      const decoders: Array<() => void> = []
      const played: number[] = []
      const contexts: AudioContext[] = []
      window.fetch = async () => new Response(new Uint8Array([0]))
      window.AudioContext = class extends Original {
        constructor() {
          super()
          contexts.push(this)
        }
        override get state(): AudioContextState {
          return 'running'
        }
        override decodeAudioData(): Promise<AudioBuffer> {
          return new Promise((done) => {
            decoders.push(() => done(this.createBuffer(1, 100, 8000)))
          })
        }
      }
      AudioBufferSourceNode.prototype.start = function (this: AudioBufferSourceNode, when?: number) {
        played.push(this.playbackRate.value)
        start.call(this, when)
      }
      try {
        const speaker = new Speaker({ 'a.wav': 'a.wav' })
        speaker.play({ tick: 1, name: 'a.wav', volume: 1, pitch: 1 })
        speaker.clear()
        speaker.play({ tick: 1, name: 'a.wav', volume: 1, pitch: 2 })
        for (let i = 0; i < 100 && decoders.length === 0; i++) await new Promise((done) => setTimeout(done, 10))
        const before = [...played]
        for (const decode of decoders) decode()
        for (let i = 0; i < 100 && played.length === 0; i++) await new Promise((done) => setTimeout(done, 10))
        speaker.play({ tick: 2, name: 'a.wav', volume: 1, pitch: 3 })
        return { before, played }
      } finally {
        window.fetch = fetchBefore
        window.AudioContext = Original
        AudioBufferSourceNode.prototype.start = start
        await Promise.all(contexts.map((context) => context.close()))
      }
    })
    assert.deepEqual(result, { before: [], played: [2, 3] })
  } finally {
    await chrome.close()
  }
})
