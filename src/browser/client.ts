import { parseSprites } from '../assets.ts'
import { Session, parseGame, pick, sessionGuard } from '../engine.ts'
import { show } from '../errors.ts'
import type { ModelInfo } from '../glb-data.ts'
import { loading, throughout } from '../guard.ts'
import { metrics, startMetrics, stringifyMetrics } from '../metrics.ts'
import { CENTER, ZERO, keyFromCode, type InputOptions, lookMoves, pointerMoves, schedule } from '../input.ts'
import { driverFor, isDrive, type Drive, type Driver, type EntityState, type Game, type Key, type Point, type SoundEntry } from '../types.ts'
import { loadImages, parseAssets, spriteImages, type Assets } from './assets.ts'
import { barePage } from './bare.ts'
import { loadModels } from './models.ts'
import { Recorder } from './playtest.ts'
import { Speaker } from './sound.ts'
import { TouchKeys } from './touch.ts'
import { View, parseView, type ViewModule } from './view.ts'

// run is served by threejam run, whose server takes the token with /events, /quit, and /record, and the build the page comes from with /events and /record, gives the failure when the latest save didn't build, and says whether to record the playtest, shot by threejam shot, and export is one file opened from disk, with no server behind it.
export type Config =
  | { readonly mode: 'run'; readonly seed: number; readonly token: string; readonly build: number; readonly failure?: string; readonly record?: boolean }
  | { readonly mode: 'shot'; readonly metrics?: boolean }
  | { readonly mode: 'export'; readonly seed?: number }

export interface ResetOptions extends InputOptions {
  readonly seed?: number
  readonly ticks?: number
  readonly set?: readonly string[]
  readonly drive?: boolean
}

export interface PageEngine {
  reset(options?: ResetOptions): number
  step(count?: number): number
  advanceTo(tick: number): number
  state(only?: string): EntityState[]
  // run and exported pages keep the latest sounds once there are more than 11,000; shot keeps them all.
  sounds(): SoundEntry[]
  pause(): void
  resume(): void
  readonly paused: boolean
  readonly tick: number
  readonly seed: number
}

declare global {
  interface Window {
    THREEJAM: unknown
    // A run page's HTML sets it when Esc comes before this script runs.
    THREEJAM_ESCAPED?: boolean
    engine: PageEngine
    advanceTime(ms: number): Promise<void>
    render_game_to_text(): string
  }
}

type Source =
  | { readonly kind: 'keyboard' }
  | { readonly kind: 'schedule'; readonly keysAt: (tick: number) => ReadonlySet<Key>; readonly pointerAt: (tick: number) => Point | undefined; readonly lookAt: (tick: number) => Point | undefined }
  | { readonly kind: 'driver'; readonly driver: Driver }

const TICK_MS = 1000 / 60
// Each mouse key by the button a pointer event names, with its bit in the event's buttons.
const BUTTONS: ReadonlyMap<number, { readonly key: Key; readonly bit: number }> = new Map([
  [0, { key: 'Mouse', bit: 1 }],
  [2, { key: 'MouseRight', bit: 2 }],
])

// The game's, view's, and driver's modules, each loaded when called.
export interface PageModules {
  readonly game: () => unknown
  readonly view: () => unknown
  readonly driver: (() => unknown) | undefined
}

declare global {
  // esbuild sets this to true for exported games, which have no server to reload them or save their playtests.
  const THREEJAM_EXPORT: boolean | undefined
}

const FIX_GAME = 'Fix the game and save; the page reloads.'

// The page's metrics, which only shot reads, and only when it asked for them.
const PAGE_METRICS = 'THREEJAM_PAGE_METRICS'
const getDescriptor = Object.getOwnPropertyDescriptor
const defineProperty = Object.defineProperty
const deleteProperty = Reflect.deleteProperty
const setProperty = Reflect.set

// A game may replace array methods, which must not observe or change this browser-only trimming.
function keepLatestSounds<T>(sounds: readonly T[]): void {
  const length = sounds.length
  const removed = length - 10_000
  for (let i = 0; i < 10_000; i++) {
    setProperty(sounds, i, sounds[i + removed])
  }
  setProperty(sounds, 'length', 10_000)
}

// realm names the globals sim's realm has, which game code keeps while the page around it is bared.
export async function play(page: PageModules & { assets: unknown; config: unknown; realm: readonly string[] }): Promise<void> {
  const config = page.config
  if ((typeof THREEJAM_INCLUDE_METRICS === 'undefined' || THREEJAM_INCLUDE_METRICS) && typeof config === 'object' && config !== null && 'mode' in config && config.mode === 'shot' && 'metrics' in config && config.metrics === true) {
    const collector = startMetrics({ source: 'browser' })
    try {
      await collector.measureAsync('startup', () => playPage(page))
    } finally {
      try {
        defineProperty(window, PAGE_METRICS, { value: () => stringifyMetrics(collector.snapshot()), configurable: true })
      } catch {
        // A page that can't expose its metrics still runs the game.
      }
    }
    return
  }
  return playPage(page)
}

async function playPage(page: PageModules & { assets: unknown; config: unknown; realm: readonly string[] }): Promise<void> {
  const bare = barePage(page.realm)
  const config = parseConfig(page.config)
  const reloads = (typeof THREEJAM_EXPORT === 'undefined' || !THREEJAM_EXPORT) && config.mode === 'run'
  const recorder = (typeof THREEJAM_EXPORT === 'undefined' || !THREEJAM_EXPORT) && config.mode === 'run' && config.record ? new Recorder({ token: config.token, build: config.build }) : undefined
  let stopped = false
  // First, so the page of a game that fails below still reloads when a fix is saved, and still quits with Esc.
  if ((typeof THREEJAM_EXPORT === 'undefined' || !THREEJAM_EXPORT) && config.mode === 'run') {
    new EventSource(`/events?token=${encodeURIComponent(config.token)}&build=${config.build}`).onmessage = () => location.reload()
    let ending = false
    const end = () => {
      if (ending) return
      ending = true
      stopped = true
      // run saves the playtest as it stops, so the rest of it goes first.
      const quit = () => fetch(`/quit?token=${encodeURIComponent(config.token)}`, { method: 'POST' })
      void (recorder?.flush() ?? Promise.resolve())
        .then(quit)
        .catch(() => {})
        .finally(() => window.close())
      notice('Session ended.')
    }
    let lockedBeforeEsc = false
    document.addEventListener('pointerlockchange', () => {
      if (document.pointerLockElement !== null) lockedBeforeEsc = true
      else setTimeout(() => (lockedBeforeEsc = false), 50)
    })
    addEventListener('keydown', (event) => {
      if (event.code === 'Escape' && document.pointerLockElement === null && !lockedBeforeEsc) end()
    })
    // An Esc noted before this ran ends the session too, after the page says why a save didn't build, as a later Esc would.
    if (window.THREEJAM_ESCAPED === true) queueMicrotask(end)
  }
  const hooks = config.mode === 'shot' ? undefined : answerHooks()
  // Before the game runs, a failure shows on the page too, except in shot, which reads the page's error instead.
  const reported = (error: unknown, fix?: string): unknown => {
    hooks?.fail(error)
    if (config.mode !== 'shot') notice(`${error instanceof Error ? error.message : String(error)}${reloads && fix ? `\n\n${fix}` : ''}`)
    return error
  }
  const settingUp = <T>(step: () => T, fix?: string): T => {
    try {
      return step()
    } catch (error) {
      throw reported(error, fix)
    }
  }
  // After a save that doesn't build, the page comes with the last script that did, so it says why instead of playing that game.
  if ((typeof THREEJAM_EXPORT === 'undefined' || !THREEJAM_EXPORT) && config.mode === 'run' && config.failure !== undefined) throw reported(new Error(config.failure), FIX_GAME)
  const { game, drive, assets } = settingUp(() => partsOf(page, bare), FIX_GAME)
  const sprites = settingUp(() => parseSprites(game.sprites), FIX_GAME)
  const canvas = document.querySelector('canvas')
  if (!canvas) throw new Error('the page needs a <canvas>')
  if (game.title) document.title = game.title
  // Every image and model is ready before the first frame, so no frame shows one half loaded.
  const [files, models] = await Promise.all([loadImages(assets), loadModels(assets)]).catch((error: unknown) => {
    throw reported(error, 'Fix the file and save; the page reloads.')
  })
  const modelInfos: Record<string, ModelInfo> = Object.fromEntries([...models.entries()].map(([name, loaded]) => [name, loaded.info]))
  const custom = settingUp(() => viewOf(page.view), FIX_GAME)
  // A sprite's name has no dot and a file's has one, so neither takes the other's place.
  const view = settingUp(() => new View({ canvas, game, custom, images: new Map([...files, ...spriteImages(sprites)]), models }))
  let speaker: Speaker | undefined
  if (config.mode !== 'shot') {
    try {
      speaker = new Speaker(assets)
    } catch (error) {
      console.error(error)
    }
  }
  const seed = config.mode === 'shot' ? 0 : (config.seed ?? Math.floor(Math.random() * 2 ** 31))
  const down = new Set<Key>()
  // A tap shorter than a tick still counts as held for one tick.
  const tapped = new Set<Key>()
  const press = (key: Key) => {
    down.add(key)
    tapped.add(key)
  }
  let pointer = CENTER
  let pendingDx = 0
  let pendingDy = 0
  let session: Session | undefined
  let source: Source = { kind: 'keyboard' }
  let paused = false
  // The part of a tick advanceTime has been given but hasn't stepped, while it has the page's clock: from its first call until engine.resume().
  let spare: number | undefined
  // What the run was last reset with, which advanceTime starts it over with.
  let resetWith: ResetOptions = {}
  // How many of the session's sounds the speaker has had.
  let heard = 0
  // Sounds taken from the history before the speaker had them.
  let waitingSounds: SoundEntry[] = []

  const current = (): Session => {
    if (!session) throw new Error('call engine.reset() first')
    return session
  }
  const drawFrame = () => {
    const s = current()
    // Only sim returns what ctx.print wrote; a page that runs for long would otherwise keep every line.
    s.logs.length = 0
    view.draw({ drawables: s.drawables(), eye: s.eye(), lights: s.lights(), world: s.world, tick: s.tick })
  }
  const draw = () => {
    if (typeof THREEJAM_INCLUDE_METRICS === 'undefined' || THREEJAM_INCLUDE_METRICS) {
      const collector = metrics.collector
      if (collector !== undefined) {
        // Custom views run with the page's globals, so the reader goes away while they draw.
        const reader = getDescriptor(window, PAGE_METRICS)
        if (reader !== undefined) deleteProperty(window, PAGE_METRICS)
        try {
          collector.measure('rendering', drawFrame)
        } finally {
          if (reader !== undefined) defineProperty(window, PAGE_METRICS, reader)
        }
        return
      }
    }
    drawFrame()
  }
  // Runs of ticks happen in a bared page with the guard held up throughout, since doing either on each tick costs more than the tick.
  const ticking = (run: () => void, of: Session | undefined = session) => bare(() => throughout(run), of)
  // A page that runs for long keeps only its latest sounds; shot keeps every sound of its short run.
  const trimSounds = () => {
    if (config.mode === 'shot' || session === undefined || session.sounds.length <= 11_000) return
    const sounds = session.sounds
    if (speaker !== undefined) {
      for (; heard < sounds.length; heard++) {
        defineProperty(waitingSounds, waitingSounds.length, { value: sounds[heard], writable: true, enumerable: true, configurable: true })
      }
    }
    if (waitingSounds.length > 11_000) keepLatestSounds(waitingSounds)
    keepLatestSounds(sounds)
    heard = sounds.length
  }
  const stepOnce = () => {
    const s = current()
    try {
      stepSession(s)
    } finally {
      trimSounds()
      // Only sim returns what ctx.print wrote, so a long run of ticks doesn't keep every line until the next frame.
      s.logs.length = 0
    }
  }
  const stepSession = (s: Session) => {
    switch (source.kind) {
      case 'keyboard': {
        const keys = [...down, ...tapped]
        const delta: Point = pendingDx !== 0 || pendingDy !== 0 ? Object.freeze({ x: pendingDx, y: pendingDy }) : ZERO
        pendingDx = 0
        pendingDy = 0
        recorder?.add(s.tick + 1, keys, pointer, delta)
        s.step({ keys, pointer, pointerDelta: delta })
        tapped.clear()
        return
      }
      case 'schedule':
        s.step({ keys: source.keysAt(s.tick + 1), pointer: source.pointerAt(s.tick + 1), pointerDelta: source.lookAt(s.tick + 1) })
        return
      case 'driver':
        s.step(s.drive(source.driver))
        return
      default: {
        const _exhaustive: never = source
        void _exhaustive
      }
    }
  }

  const reset = (options: ResetOptions = {}): number => {
    const startup = (typeof THREEJAM_INCLUDE_METRICS === 'undefined' || THREEJAM_INCLUDE_METRICS) ? metrics.collector?.begin('startup') : undefined
    let next: Session
    try {
      next = new Session(game, { seed: options.seed ?? seed, set: options.set, assets: Object.keys(assets), models: modelInfos })
      let nextSource: Source = { kind: 'keyboard' }
      // The previous session stays until the new one has started.
      ticking(() => {
        nextSource = inputSource(options, drive, next)
        next.start()
      }, next)
      session = next
      source = nextSource
      heard = 0
      waitingSounds = []
      speaker?.clear()
      trimSounds()
      // Keys still held count in the new session; a tap released before the reset doesn't.
      tapped.clear()
      pendingDx = 0
      pendingDy = 0
      // The playtest is what a person plays, not what a test schedules or drives, and has no --set changes, which its replay would need too.
      if (options.ticks === undefined && !options.drive && (options.set ?? []).length === 0) recorder?.start(next.seed)
      else recorder?.stop()
      resetWith = options
      if (spare !== undefined) spare = 0
    } catch (error) {
      bare.restore(session)
      startup?.end(true)
      throw error
    }
    startup?.end()
    draw()
    return next.seed
  }

  window.engine = {
    reset,
    step(count = 1) {
      ticking(() => {
        for (let i = 0; i < count; i++) stepOnce()
      })
      draw()
      return current().tick
    },
    advanceTo(tick) {
      ticking(() => {
        while (current().tick < tick) stepOnce()
      })
      draw()
      return current().tick
    },
    state: (only) => pick(current().state(), only),
    sounds: () => [...current().sounds],
    pause: () => void (paused = true),
    resume() {
      paused = false
      spare = undefined
    },
    get paused() {
      return paused
    },
    get tick() {
      return current().tick
    },
    get seed() {
      return current().seed
    },
  }

  if (config.mode === 'shot') {
    view.resize(800, 600, 1)
    return
  }

  // A touch on a key wakes the page's audio as a key press does; a touch only counts for that once the finger lifts.
  const touch = new TouchKeys({
    press(key) {
      speaker?.unlock()
      hold(key, 'touch')
    },
    release(key) {
      speaker?.unlock()
      release(key, 'touch')
    },
    changed: () => fit(),
  })
  let ratio = devicePixelRatio
  const fit = () => {
    ratio = devicePixelRatio
    const room = touch.room(innerWidth, innerHeight)
    const scale = Math.min((innerWidth - room.left - room.right) / 800, (innerHeight - room.top - room.bottom) / 600)
    canvas.style.inset = `${room.top}px ${room.right}px ${room.bottom}px ${room.left}px`
    view.resize(Math.max(1, Math.floor(800 * scale)), Math.max(1, Math.floor(600 * scale)))
  }
  fit()
  addEventListener('resize', fit)

  const fail = (error: unknown) => {
    stopped = true
    hooks?.fail(error)
    // A replay reaches the tick that failed, as the playtest has it.
    void recorder?.flush()
    console.error(error)
    notice(`${error instanceof Error ? error.message : String(error)}${reloads ? '\n\nFix the game and save; the page reloads.' : ''}`)
  }

  try {
    reset()
  } catch (error) {
    fail(error)
    return
  }

  hooks?.start({
    advance(ms) {
      if (stopped) throw new Error('the page has stopped')
      try {
        if (spare === undefined) {
          // How far a page got playing on its own depends on how long it ran, so its run starts over, with the keys still held and none that were only tapped.
          if (!paused) {
            tapped.clear()
            pendingDx = 0
            pendingDy = 0
            reset(resetWith)
          }
          paused = true
          spare = 0
        }
        spare += (ms * 60) / 1000
        // Parts of a tick can add up to a hair short of it, as six calls of 1000 / 360 do, and that much still makes the tick.
        const ticks = Math.floor(spare + 1e-9)
        spare -= ticks
        ticking(() => {
          for (let i = 0; i < ticks; i++) stepOnce()
        })
        draw()
      } catch (error) {
        fail(error)
        throw error
      }
    },
    text: () => JSON.stringify({ tick: current().tick, entities: current().state() }),
  })

  // Several physical keys, or a key and an on-screen button, can hold the same game key.
  const sources = new Map<Key, Set<string>>()
  function hold(key: Key, source: string): void {
    let held = sources.get(key)
    if (held === undefined) sources.set(key, (held = new Set()))
    held.add(source)
    press(key)
  }
  function release(key: Key, source: string): void {
    const held = sources.get(key)
    held?.delete(source)
    if (held === undefined || held.size === 0) {
      sources.delete(key)
      down.delete(key)
    }
  }
  addEventListener('keydown', (event) => {
    speaker?.unlock()
    if (event.metaKey) return
    const key = keyFromCode(event.code)
    if (key) {
      hold(key, event.code)
      event.preventDefault()
    }
  })
  addEventListener('keyup', (event) => {
    const key = keyFromCode(event.code)
    if (key) release(key, event.code)
  })
  // The pointer is in screen units and stays on the screen, keeping its last place when the mouse leaves the page.
  const aim = (event: PointerEvent, accumulate: boolean) => {
    const box = canvas.getBoundingClientRect()
    const locked = document.pointerLockElement === canvas
    if (locked) {
      if (accumulate && box.width > 0 && box.height > 0) {
        pendingDx += (event.movementX / box.width) * 4
        pendingDy -= (event.movementY / box.height) * 3
      }
      return
    }
    const x = ((event.clientX - box.left) / box.width) * 4 - 2
    const y = 1.5 - ((event.clientY - box.top) / box.height) * 3
    const prev = pointer
    const next = Object.freeze({ x: Math.min(2, Math.max(-2, x)), y: Math.min(1.5, Math.max(-1.5, y)) })
    if (accumulate) {
      pendingDx += next.x - prev.x
      pendingDy += next.y - prev.y
    }
    pointer = next
  }
  if (game.pointerLock) {
    canvas.addEventListener('click', () => {
      if (document.pointerLockElement !== canvas) {
        try {
          const requested: unknown = canvas.requestPointerLock()
          if (requested instanceof Promise) void requested.catch(() => {})
        } catch {
          // Pointer lock may be unavailable in headless browsers.
        }
      }
    })
  }
  // The first finger on the page controls the pointer until it lifts.
  let finger: number | undefined
  const otherFinger = (event: PointerEvent): boolean => event.pointerType === 'touch' && finger !== undefined && event.pointerId !== finger
  // A button pressed or let go while another is held comes as a pointermove that names it, with buttons saying whether it's down now.
  addEventListener('pointermove', (event) => {
    if (otherFinger(event)) return
    aim(event, true)
    const button = BUTTONS.get(event.button)
    if (button === undefined) return
    const source = `pointer:${event.pointerId}`
    if (event.buttons & button.bit) hold(button.key, source)
    else release(button.key, source)
  })
  addEventListener('pointerdown', (event) => {
    speaker?.unlock()
    if (otherFinger(event)) return
    if (event.pointerType === 'touch') finger = event.pointerId
    aim(event, false)
    const button = BUTTONS.get(event.button)
    if (button) hold(button.key, `pointer:${event.pointerId}`)
  })
  addEventListener('pointerup', (event) => {
    if (otherFinger(event)) return
    if (event.pointerType === 'touch') finger = undefined
    const button = BUTTONS.get(event.button)
    if (button) release(button.key, `pointer:${event.pointerId}`)
  })
  // A pointer the browser takes over, like a finger that starts to pan the page, ends with pointercancel instead of pointerup, and a cancel needn't say which button it held.
  addEventListener('pointercancel', (event) => {
    if (otherFinger(event)) return
    if (event.pointerType === 'touch') finger = undefined
    for (const { key } of BUTTONS.values()) release(key, `pointer:${event.pointerId}`)
  })
  addEventListener('contextmenu', (event) => event.preventDefault())
  addEventListener('blur', () => {
    down.clear()
    sources.clear()
    touch.clear()
    finger = undefined
    tapped.clear()
    pendingDx = 0
    pendingDy = 0
  })

  let last = performance.now()
  let owed = 0
  const frame = (now: number) => {
    if (stopped) return
    try {
      if (!paused && !document.hidden) {
        owed = Math.min(owed + (now - last), 250)
        if (owed >= TICK_MS) {
          ticking(() => {
            for (; owed >= TICK_MS; owed -= TICK_MS) stepOnce()
          })
        }
      }
      last = now
      recorder?.pace(now)
      const { sounds } = current()
      const eye = current().eye()
      const waiting = waitingSounds
      waitingSounds = []
      for (const sound of waiting) speaker?.play(sound, eye)
      for (; heard < sounds.length; heard++) speaker?.play(sounds[heard], eye)
      touch.show(current().keysRead)
      // Moving the window to another display can change the pixel ratio without resizing it.
      if (devicePixelRatio !== ratio) fit()
      draw()
    } catch (error) {
      fail(error)
      return
    }
    requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
}

interface Parts {
  readonly game: Game
  readonly drive: Drive | undefined
  readonly assets: Assets
}

function partsOf(page: PageModules & { assets: unknown }, bare: <T>(run: () => T) => T): Parts {
  // The game's and driver's modules load with the guard up, as in the sandbox, so what their top level keeps is guarded too.
  const game = parseGame(defaultOf(bare(() => loading(page.game))))
  const driver = page.driver
  const drive = driver === undefined ? undefined : parseDrive(defaultOf(bare(() => loading(driver))))
  return { game, drive, assets: parseAssets(page.assets) }
}

// view.ts names itself in what its init or draw throws, but not in what its top level throws as it loads.
function viewOf(load: () => unknown): ViewModule {
  let module: unknown
  try {
    module = load()
  } catch (error) {
    throw new Error(`view.ts: ${error instanceof Error ? error.message : String(error)} (as it loaded)`, { cause: error })
  }
  return parseView(module)
}

function inputSource(options: ResetOptions, drive: Drive | undefined, session: Session): Source {
  if (options.drive) {
    if (!drive) throw new Error('this page was built without a driver')
    return { kind: 'driver', driver: sessionGuard(session, () => driverFor(drive)) }
  }
  const { ticks } = options
  if (ticks === undefined) {
    const scripted = (['press', 'hold', 'pointer', 'look'] as const).find((name) => (options[name]?.length ?? 0) > 0)
    if (scripted !== undefined) throw new Error(`engine.reset needs ticks with ${scripted}, like engine.reset({ ticks: 60, ${scripted}: [...] })`)
    return { kind: 'keyboard' }
  }
  return {
    kind: 'schedule',
    keysAt: schedule({ press: options.press ?? [], hold: options.hold ?? [], ticks, clip: true }),
    pointerAt: pointerMoves({ pointer: options.pointer ?? [], ticks, clip: true }),
    lookAt: lookMoves({ look: options.look ?? [], ticks, clip: true }),
  }
}

// What advanceTime and render_game_to_text do once the game has started.
interface Hooks {
  advance(ms: number): void
  text(): string
}

// The two hooks OpenAI's develop-web-game skill has a game add for its Playwright client, in place before the game loads, since that client puts a real-time advanceTime of its own there first; a call that comes before the game starts waits for it.
function answerHooks(): { start(hooks: Hooks): void; fail(error: unknown): void } {
  let started: Hooks | undefined
  let failure: { readonly error: unknown } | undefined
  let begin: (hooks: Hooks) => void = () => {}
  let refuse: (error: unknown) => void = () => {}
  const ready = new Promise<Hooks>((resolve, reject) => {
    begin = resolve
    refuse = reject
  })
  // A game that fails before any call has said why on the page already.
  ready.catch(() => {})
  window.advanceTime = async (ms: unknown) => {
    const given = milliseconds(ms)
    if (failure) throw failure.error
    const game = started ?? (await ready)
    game.advance(given)
  }
  window.render_game_to_text = () => {
    if (started) return started.text()
    throw failure?.error ?? new Error("the game hasn't started yet; await advanceTime(0), which waits for it")
  }
  return {
    start(hooks) {
      started = hooks
      begin(hooks)
    },
    fail(error) {
      failure ??= { error }
      refuse(error)
    },
  }
}

function milliseconds(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  throw new Error(`advanceTime takes the milliseconds to step, a number from 0 up like 1000 / 60 for one tick, not ${show(value)}`)
}

function parseConfig(value: unknown): Config {
  if (typeof value !== 'object' || value === null || !('mode' in value)) throw new Error('the page has no ThreeJam config')
  const seed = 'seed' in value && typeof value.seed === 'number' ? value.seed : undefined
  switch (value.mode) {
    case 'run': {
      if (typeof THREEJAM_EXPORT !== 'undefined' && THREEJAM_EXPORT) throw new Error(`unknown page mode ${String(value.mode)}`)
      const token = 'token' in value && typeof value.token === 'string' ? value.token : undefined
      const build = 'build' in value && typeof value.build === 'number' ? value.build : undefined
      if (seed === undefined || token === undefined || build === undefined) throw new Error('the run page has no seed, token, or build')
      const failure = 'failure' in value && typeof value.failure === 'string' ? value.failure : undefined
      return { mode: 'run', seed, token, build, failure, record: 'record' in value && value.record === true }
    }
    case 'shot':
      return (typeof THREEJAM_INCLUDE_METRICS === 'undefined' || THREEJAM_INCLUDE_METRICS) && 'metrics' in value && value.metrics === true ? { mode: 'shot', metrics: true } : { mode: 'shot' }
    case 'export':
      return { mode: 'export', seed }
    default:
      throw new Error(`unknown page mode ${String(value.mode)}`)
  }
}

function parseDrive(value: unknown): Drive {
  if (isDrive(value)) return value
  throw new Error('the driver file must export default a driver function or defineDriver(...)')
}

function defaultOf(module: unknown): unknown {
  return typeof module === 'object' && module !== null && 'default' in module ? module.default : undefined
}

function notice(message: string): void {
  const box = document.createElement('pre')
  box.textContent = message
  box.style.cssText =
    'position:fixed;inset:auto 16px 16px 16px;margin:0;padding:12px 16px;background:rgba(0,0,0,.8);color:#f2f2f2;' +
    'font:14px/1.4 ui-monospace,Menlo,monospace;white-space:pre-wrap;border-radius:6px'
  document.body.append(box)
}
