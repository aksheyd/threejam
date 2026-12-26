import type { InputOptions } from './input.ts'
import { ChildProcess, spawn } from 'node:child_process'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { accessSync, constants, lstatSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { Socket } from 'node:net'
import { dirname, join, resolve, sep } from 'node:path'
import { finished } from 'node:stream/promises'
import type { Browser, CDPSession, Page } from 'puppeteer-core'
import { BrowserError, GameError, IoError, UsageError, quote } from './errors.ts'
import { LimitError, gameFailure } from './sandbox-process.ts'
import { STOPS } from './typecheck.ts'
import { endBy, timeLimit } from './bundling.ts'
import { inPool } from './load.ts'
import { isSystemError } from './fs-errors.ts'
import { metrics } from './metrics.ts'
import { callSignal, onStopping, refuseStoppedWrite } from './cancellation.ts'
import { makeFolder, saveFile } from './output.ts'
import { buildPage, serve, type Server } from './serve.ts'
import { NO_DEVTOOLS_PORT, chromeEnv, endGroup, findChrome, howEnded, killGroup, removeProfile, removeSocketFolders, socketFolder, socketFolders, tmpdirHint } from './chrome.ts'
import type { ResetOptions } from './browser/client.ts'
import { watchWindowsBrowser } from './windows-browser.ts'

export interface ShotOptions extends InputOptions {
  readonly dir: string
  readonly at: readonly number[]
  readonly out: string
  readonly seed?: number
  readonly driver?: string
  readonly set?: readonly string[]
  // Seconds the page may spend running the game and its view.ts, DEFAULT_TIMEOUT unless given.
  readonly timeout?: number
}

export function parseTicks(text: string): number[] {
  const parts = text.split(',').map((part) => part.trim())
  if (parts.some((part) => !/^\d+$/.test(part) || !Number.isSafeInteger(Number(part)))) {
    throw new UsageError(`--at ${quote(text)} should be whole ticks from 0 up, like 1,120,600`)
  }
  return [...new Set(parts.map(Number))].sort((a, b) => a - b)
}

// One rule for one tick or many, checked before Chrome starts.
export function framePaths(out: string, at: readonly number[]): string[] {
  if (!/\.png$/i.test(out)) throw new UsageError(`-o ${quote(out)} should be a .png file, like frame.png`)
  if (at.length === 1) return [out]
  const width = Math.max(3, String(Math.max(...at)).length)
  // Past the check above, the name ends in .png in some case, even a name that's only that.
  const [stem, extension] = [out.slice(0, -4), out.slice(-4)]
  return at.map((tick) => `${stem}-${String(tick).padStart(width, '0')}${extension}`)
}

// Chrome on Windows sometimes aborts a new tab's first navigation, so an aborted one gets one more try.
export async function openPage(tab: Page, url: string, { timeout, waitUntil = 'load' }: { timeout?: number; waitUntil?: 'load' | 'domcontentloaded' } = {}): Promise<void> {
  try {
    await tab.goto(url, { waitUntil, timeout })
  } catch (error) {
    if (!(error instanceof Error && error.message.startsWith('net::ERR_ABORTED'))) throw error
    await tab.goto(url, { waitUntil, timeout })
  }
}

// Headless Chrome, driven over a pipe instead of a DevTools port, with only the environment it needs; profile, when given, holds its profile, temp its temporary files in place of TMPDIR, by default on Windows a folder in the profile, switches go before ThreeJam's own, which they can't override, and signal kills it with every process it started.
export async function launchChrome(chrome: string, { protocolTimeout, profile, temp = profileTemp(profile), switches = [], signal }: { protocolTimeout?: number; profile?: string; temp?: string; switches?: readonly string[]; signal?: AbortSignal } = {}): Promise<Browser> {
  const where = chrome.replaceAll(sep, '/')
  const found = statSync(chrome, { throwIfNoEntry: false })
  if (found === undefined) throw new BrowserError(`there's no Chrome at ${where}; set CHROME_PATH to the executable of Chrome or Chromium, or Edge on Windows`)
  if (found.isDirectory()) throw new BrowserError(`${where} is a folder; set CHROME_PATH to the executable file of Chrome or Chromium, or Edge on Windows`)
  if (!executable(chrome)) throw new BrowserError(`${where} isn't executable; set CHROME_PATH to the executable file of Chrome or Chromium`)
  // Only shot loads Puppeteer, so the other commands start without it.
  const { default: puppeteer } = await import('puppeteer-core')
  // Puppeteer's defaults turn off IsolateSandboxedIframes so it can reach sandboxed frames, which these pages don't have.
  const defaults = (await puppeteer.defaultArgs({ browser: 'chrome', headless: true, userDataDir: profile })).map((arg) => {
    if (!arg.startsWith('--disable-features=')) return arg
    const features = arg.slice('--disable-features='.length).split(',')
    return `--disable-features=${features.filter((feature) => feature !== 'IsolateSandboxedIframes').join(',')}`
  })
  const headless = chromeEnv({ display: false })
  const env = temp === undefined ? headless : { ...headless, TMPDIR: temp, TMP: temp, TEMP: temp }
  if (temp !== undefined) makeFolder(temp)
  const before = socketFolders(env.TMPDIR)
  // Puppeteer hands back Chrome's process only once Chrome has answered it, so a launch cut short finds the process here, to wait for it.
  const started: ChildProcess[] = []
  const spot = (message: unknown) => {
    if (typeof message === 'object' && message !== null && 'process' in message && message.process instanceof ChildProcess) {
      const child = message.process
      started.push(child)
      // Node announces a child before it sets the child's process ID and arguments.
      if (process.platform === 'win32') {
        queueMicrotask(() => {
          if (child.spawnargs?.includes('--remote-debugging-pipe')) watchWindowsBrowser(child)
        })
      }
    }
  }
  subscribe('child_process', spot)
  try {
    return await unlessKilled(signal, puppeteer.launch({
      executablePath: chrome,
      pipe: true,
      env,
      protocolTimeout,
      signal,
      // Puppeteer would answer Ctrl-C by killing Chrome and ending the process before shot removes what it made; a Chrome whose pipe closes quits by itself.
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      ignoreDefaultArgs: true,
      // Software rendering repeats a frame byte for byte on one machine; on another it looks the same, though some pixels can be one shade off.
      args: [...defaults, ...switches, '--use-gl=angle', '--use-angle=swiftshader', '--remote-debugging-pipe', NO_DEVTOOLS_PORT],
    }))
  } catch (error) {
    // Puppeteer kills Chrome's process group only while Chrome runs, and a Chrome that exits as it starts can leave a zygote still starting, which makes the profile's folder again after shot removes it.
    const launched = started.find((child) => child.spawnargs.includes(`--user-data-dir=${profile}`))
    if (launched !== undefined) await endGroup(launched)
    if (signal?.aborted) {
      if (launched !== undefined) await within(10_000, gone(launched))
      throw new BrowserError(`Chrome at ${where} was stopped as it started`)
    }
    // Over a pipe, a Chrome that exits as it starts only closes the connection, which Puppeteer reports with a TargetCloseError its types don't export.
    if (!(error instanceof Error && error.name === 'TargetCloseError')) throw new BrowserError(`Chrome at ${where} didn't start: ${firstLine(error)}; set CHROME_PATH to a working Chrome or Chromium`)
    const hint = tmpdirHint(env.TMPDIR)
    if (hint !== undefined) removeSocketFolders(env.TMPDIR, before)
    // Chrome's exit can come in after the connection closes.
    const ended = launched !== undefined && (await within(2000, gone(launched))) ? ` (${howEnded(launched.exitCode, launched.signalCode)})` : ''
    throw new BrowserError(`Chrome at ${where} didn't start: it exited as soon as it started${ended}${hint === undefined ? '; set CHROME_PATH to a working Chrome or Chromium' : `, ${hint}`}`)
  } finally {
    unsubscribe('child_process', spot)
  }
}

// Puppeteer can wait for good on a Chrome that's been killed, as it does when Chrome dies just after answering the call that starts it or the one that opens a tab, so work gives way once signal aborts.
function unlessKilled<T>(signal: AbortSignal | undefined, work: Promise<T>): Promise<T> {
  if (signal === undefined) return work
  work.catch(() => {})
  const killed = new Promise<never>((_, reject) => {
    const fail = () => reject(new BrowserError('Chrome was killed'))
    if (signal.aborted) fail()
    else signal.addEventListener('abort', fail, { once: true })
  })
  return Promise.race([work, killed])
}

// On Windows, where Chrome keeps no socket in its temporary folder, one in its profile holds its temporary files, so those a killed Chrome leaves go with the profile.
function profileTemp(profile: string | undefined): string | undefined {
  return process.platform === 'win32' && profile !== undefined ? join(profile, 'temp') : undefined
}

export async function shoot(options: ShotOptions): Promise<string[]> {
  const cancel = callSignal()
  if (cancel === undefined) return interruptible((killer) => drawFrames(options, killer))
  return inPool(() => shootCancellable(options, cancel))
}

async function shootCancellable(options: ShotOptions, cancel: AbortSignal): Promise<string[]> {
  let detach = () => {}
  try {
    return await interruptible((killer) => {
      const stop = () => killer.abort()
      if (cancel.aborted) stop()
      else cancel.addEventListener('abort', stop, { once: true })
      detach = () => cancel.removeEventListener('abort', stop)
      return drawFrames(options, killer)
    })
  } finally {
    detach()
  }
}

async function drawFrames({ dir, at, out, seed, press, hold, pointer, look, driver, set, timeout: given }: ShotOptions, killer: AbortController): Promise<string[]> {
  const collector = metrics.collector
  const timeout = timeLimit(given)
  const paths = framePaths(out, at)
  const chrome = findChrome()
  if (!chrome) throw new BrowserError('shot needs Chrome or Chromium, or Edge on Windows; set CHROME_PATH to its executable')
  if (killer.signal.aborted) throw new BrowserError('the screenshot was cancelled')
  const page = await buildPage({ dir, config: collector === undefined ? { mode: 'shot' } : { mode: 'shot', metrics: true }, driver, timeout })
  let server: Server | undefined
  let browser: Browser | undefined
  let stuck = false
  let tab: Page | undefined
  let cdp: CDPSession | undefined
  // A profile of shot's own, so that it and the socket it links to go after Chrome, however Chrome stopped, and that socket's folder as the link named it once Chrome had started.
  let profile: string | undefined
  let socket: string | undefined
  let temp: string | undefined
  try {
    const { PuppeteerError } = await import('puppeteer-core')
    const startup = collector?.begin('startup')
    try {
      server = await serve({ page })
      const watched = process.platform === 'win32' || process.argv.slice(2).includes('--mcp')
      profile = mkdtempSync(join(tmpdir(), watched ? `threejam-chrome-${process.pid}_` : 'threejam-chrome-'))
      if (watched && process.argv.slice(2).includes('--mcp')) {
        exitCleanup ??= cleanProfilesAfterExit()
        sendCleanup(exitCleanup, { profile: resolve(profile) })
      }
      temp = shotTemp()
      if (exitCleanup !== undefined && temp !== undefined) sendCleanup(exitCleanup, { profile: resolve(profile), temp: resolve(temp) })
      browser = await launchChrome(chrome, { profile, ...(temp === undefined ? {} : { temp }), protocolTimeout: callLimit(timeout), signal: killer.signal, ...(collector === undefined ? {} : { switches: ['--enable-precise-memory-info'] }) })
      socket = socketFolder(profile)
      tab = await unlessKilled(killer.signal, browser.newPage())
      await tab.setViewport({ width: 800, height: 600, deviceScaleFactor: 1 })
    } catch (error) {
      startup?.end(true)
      throw error
    }
    const opened = tab
    const crashed = pageFailure(opened)
    const cancelled = new Promise<never>((_, reject) => {
      const fail = () => reject(new BrowserError('the screenshot was cancelled'))
      if (killer.signal.aborted) fail()
      else killer.signal.addEventListener('abort', fail, { once: true })
    })
    cancelled.catch(() => {})
    // The game and its view.ts run as the page loads and in reset and advanceTo, which share one time limit; screenshots and saving them don't count.
    let spent = 0
    const limited = async <T>(when: string, work: Promise<T>): Promise<T> => {
      const started = Date.now()
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = new Promise<never>((_, reject) => {
        const message = `the page ran past the ${timeout} s time limit ${when}; look for a loop that never ends in view.ts, or allow more time with --timeout`
        timer = setTimeout(() => {
          stuck = true
          reject(new LimitError('TIMEOUT', message))
        }, Math.max(0, timeout * 1000 - spent))
      })
      try {
        return await Promise.race([work, crashed, late, cancelled])
      } finally {
        clearTimeout(timer)
        spent += Date.now() - started
      }
    }
    // What the page's code throws is the game's, while Puppeteer's own errors mean Chrome failed.
    const inPage = <T>(when: string, work: Promise<T>) =>
      limited(
        when,
        work.catch((error: unknown) => {
          throw error instanceof PuppeteerError ? error : gameFailure(firstLine(error))
        }),
      )
    try {
      await limited('as it loaded', openPage(opened, server.url, { timeout: 0 }))
      await limited('as it loaded', opened.waitForFunction('window.engine !== undefined', { timeout: 0 }))
    } catch (error) {
      startup?.end(true)
      throw error
    }
    startup?.end()
    if (collector !== undefined) {
      try {
        cdp = await opened.createCDPSession()
      } catch {
        // Screenshots still record their time when the browser's memory can't be read.
      }
    }
    const reset: ResetOptions = { seed: seed ?? 0, ticks: Math.max(...at), press, hold, pointer, look, set, drive: driver !== undefined }
    await inPage('drawing tick 0', opened.evaluate((options) => window.engine.reset(options), reset))
    for (const path of paths) makeFolder(dirname(path))
    const capture = async (i: number): Promise<void> => {
      const data = await Promise.race([opened.screenshot({ type: 'png', clip: { x: 0, y: 0, width: 800, height: 600 } }), cancelled])
      if (killer.signal.aborted) throw new BrowserError('the screenshot was cancelled')
      saveScreenshot(paths[i], data)
    }
    for (const [i, tick] of at.entries()) {
      await inPage(`drawing tick ${tick}`, opened.evaluate((t) => window.engine.advanceTo(t), tick))
      if (collector === undefined) {
        await capture(i)
      } else {
        // The screenshot is taken in Chrome, so its memory is the page's heap.
        let heap = collector.samplesNext('screenshots', 'browser') ? await browserHeap(cdp) : null
        let ended: number | undefined
        const span = collector.begin('screenshots', { now: () => ended ?? performance.now(), heap: () => heap, rss: () => null }, 'browser')
        let failed = false
        try {
          await capture(i)
        } catch (error) {
          failed = true
          throw error
        } finally {
          ended = performance.now()
          if (span.sampled) heap = await browserHeap(cdp)
          span.end(failed)
        }
      }
    }
    return paths
  } catch (error) {
    const known = [UsageError, GameError, BrowserError, IoError, LimitError].some((kind) => error instanceof kind)
    if (known || isSystemError(error)) throw error
    throw new BrowserError(`Chrome failed while drawing the game: ${firstLine(error)}`)
  } finally {
    if (collector !== undefined && tab !== undefined && !stuck && !killer.signal.aborted) {
      try {
        const text: unknown = await withDeadline(tab.evaluate(() => {
          const read: unknown = Reflect.get(window, 'THREEJAM_PAGE_METRICS')
          const value: unknown = typeof read === 'function' ? Reflect.apply(read, undefined, []) : undefined
          return value
        }), 2000)
        if (typeof text === 'string') collector.merge(JSON.parse(text), 'browser')
      } catch {
        // A page that crashed or closed has no metrics to give back.
      }
    }
    await closeChrome(browser, killer, { stuck: stuck || killer.signal.aborted })
    server?.close()
    try {
      await page.dispose()
    } finally {
      if (temp !== undefined) {
        try {
          rmSync(temp, { recursive: true, force: true, maxRetries: 5 })
        } catch {
          // Chrome's helpers may still hold a file; the shot itself has ended.
        }
      }
      if (profile !== undefined) {
        removeProfile(profile, socket)
        if (exitCleanup !== undefined) {
          try {
            if (lstatSync(profile, { throwIfNoEntry: false }) === undefined && (temp === undefined || lstatSync(temp, { throwIfNoEntry: false }) === undefined)) {
              sendCleanup(exitCleanup, { done: resolve(profile) })
            }
          } catch {
            // The cleanup process checks the folders again when this process ends.
          }
        }
      }
    }
  }
}

// A killed Chrome leaves its temporary folders, including ones its profile doesn't link to, so each shot gives Chrome a folder of its own when Chrome's socket still fits there.
function shotTemp(): string | undefined {
  if (process.platform !== 'linux') return undefined
  const base = process.env.TMPDIR ?? tmpdir()
  const folders = tmpdirHint(base) !== undefined ? ['/tmp'] : base === '/tmp' ? [base] : [base, '/tmp']
  for (const folder of folders) {
    if (tmpdirHint(join(folder, 'XXXXXX')) !== undefined) continue
    try {
      return mkdtempSync(`${folder}${folder.endsWith(sep) ? '' : sep}`)
    } catch {
      // Try the next folder, or let Chrome use the temporary folder it would have used.
    }
  }
  return undefined
}

async function browserHeap(cdp: CDPSession | undefined): Promise<number | null> {
  if (cdp === undefined) return null
  try {
    const usage = await withDeadline(cdp.send('Runtime.getHeapUsage'), 2000)
    return typeof usage?.usedSize === 'number' ? usage.usedSize : null
  } catch {
    return null
  }
}

// Metrics never hold up a shot for long: a page that doesn't answer gives none.
async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

// Puppeteer ends any one call into Chrome after 180 s unless told otherwise, which would cut short a page step that a longer --timeout allows.
export function callLimit(seconds: number): number {
  return Math.max(180_000, (seconds + 30) * 1000)
}

// A page stuck in the game's loop isn't waited on: Chrome is killed then, as when closing takes longer than wait milliseconds.
export async function closeChrome(browser: Browser | undefined, killer: AbortController, { stuck = false, wait = 10_000 }: { stuck?: boolean; wait?: number } = {}): Promise<void> {
  const chrome = browser?.process()
  if (browser === undefined || !chrome) return
  const running = chrome.exitCode === null && chrome.signalCode === null
  const ended = gone(chrome)
  // Aborting has Puppeteer kill Chrome's process group, or its process tree on Windows; on Linux that leaves only Chrome's crash handlers, which exit once Chrome is gone.
  if (running && (stuck || !(await within(wait, browser.close().catch(() => {}))))) killer.abort()
  // Puppeteer kills the group only while Chrome itself runs, so this ends a crashed Chrome's helpers, which can take longer than the wait below to notice it's gone; that wait, unlike endGroup's, ends once they've exited, even where no one reaps them.
  killGroup(chrome)
  await within(10_000, ended)
}

// Chrome's exit, and the end of its output: on macOS and Linux every process Chrome starts shares that output, which ends once none is left to write to the profile, even after Chrome itself has crashed; on Windows its sandboxed helpers don't inherit it.
function gone(chrome: ChildProcess): Promise<unknown> {
  const running = chrome.exitCode === null && chrome.signalCode === null
  return Promise.allSettled([running && once(chrome, 'exit'), ...[chrome.stdout, chrome.stderr].map((output) => output && finished(output))])
}

// Whether work settled within ms milliseconds.
async function within(ms: number, work: Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const waited = new Promise<false>((done) => (timer = setTimeout(() => done(false), ms)))
  const settled = await Promise.race([work.then(() => true), waited])
  clearTimeout(timer)
  return settled
}

// What stops each shot running in this process, and why they were stopped, by the first signal or by this process exiting, which also stops any shot that starts before the last of them is done.
const shots = new Set<() => void>()
let stopped: NodeJS.Signals | 'exiting' | undefined
let drained = () => {}

function stop(reason: NodeJS.Signals | 'exiting'): void {
  stopped ??= reason
  for (const halt of shots) halt()
}

// Once an exit has begun, nothing in this process answers a call again, though the shots it stops are done before it ends.
let ending = false

// Whether shots are stopping, as a signal or an exit stops them, so that, as no shot does, nothing answers while they clean up before the process ends.
export function halted(): boolean {
  return stopped !== undefined || ending
}

onStopping(halted)

function saveScreenshot(path: string, data: Uint8Array): void {
  refuseStoppedWrite()
  saveFile(path, data)
}

// Runs a call unless shots are stopping, and settles it only if they still aren't once it's done, so that no call starts or answers while they clean up.
export function unlessStopped<T>(call: () => Promise<T>): Promise<T> {
  if (halted()) return new Promise<never>(() => {})
  return new Promise<T>((done) => done(call())).then(
    (value) => (halted() ? new Promise<never>(() => {}) : value),
    (error: unknown) => (halted() ? new Promise<never>(() => {}) : Promise.reject(error)),
  )
}

// An MCP client can kill its server at any time; a separate process removes the profiles this server leaves.
let exitCleanup: ChildProcess | undefined

export type CleanupMessage =
  | { readonly profile: string; readonly temp?: string }
  | { readonly done: string }

export function sendCleanup(helper: ChildProcess, message: CleanupMessage): void {
  const pipe = helper.stdin
  if (pipe === null || pipe.destroyed || !pipe.writable) return
  const absolute = 'done' in message ? { done: resolve(message.done) } : { profile: resolve(message.profile), ...(message.temp === undefined ? {} : { temp: resolve(message.temp) }) }
  const line = `${JSON.stringify(absolute)}\n`
  try {
    pipe.write(line)
  } catch {
    // Without the cleanup process, this process still removes its own folders when the shot ends.
  }
  if (pipe instanceof Socket) pipe.unref()
}

export function cleanProfilesAfterExit(): ChildProcess {
  const script = `
const fs = require('node:fs');
const path = require('node:path');
const folders = new Map();
let pending = '';
function linked(read) {
  try { return read(); } catch { return undefined; }
}
// Only a folder of this user's that other users can't change is safe to read links from or to remove.
function privateFolder(folder) {
  const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
  if (stat === undefined) return false;
  if (!stat.isDirectory()) return false;
  if (process.geteuid !== undefined && (stat.uid !== process.geteuid() || (stat.mode & 0o022) !== 0)) return false;
  return true;
}
function clean(attempt) {
  let failed = false;
  let found = false;
  for (const entry of folders.values()) {
    const { profile, temp } = entry;
    try {
      if (privateFolder(profile)) {
        found = true;
        const link = linked(() => fs.readlinkSync(path.join(profile, 'SingletonSocket')));
        if (link !== undefined) {
          const socket = path.dirname(path.resolve(profile, link));
          if (/^(com\\.google\\.Chrome|org\\.chromium\\.Chromium)\\.\\w{6}$/.test(path.basename(socket)) && privateFolder(socket)) {
            for (const name of ['SingletonSocket', 'SingletonCookie']) fs.rmSync(path.join(socket, name), { force: true });
            try { fs.rmdirSync(socket); } catch {}
          }
        }
      }
    } catch { failed = true; }
    try {
      if (temp !== undefined && privateFolder(temp)) {
        found = true;
        fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
      }
    } catch { failed = true; }
    try {
      if (privateFolder(profile)) fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
    } catch { failed = true; }
  }
  if (failed && attempt < 20) setTimeout(() => clean(attempt + 1), 250);
  else if (found && attempt === 0) setTimeout(() => clean(1), 500);
}
// The server alone writes to this pipe, which closes however the server ends.
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  pending += chunk;
  let end;
  while ((end = pending.indexOf('\\n')) !== -1) {
    const line = pending.slice(0, end);
    pending = pending.slice(end + 1);
    const message = JSON.parse(line);
    if (typeof message.done === 'string') folders.delete(message.done);
    else if (typeof message.profile === 'string') {
      const entry = folders.get(message.profile) || { profile: message.profile };
      if (typeof message.temp === 'string') entry.temp = message.temp;
      folders.set(message.profile, entry);
    }
  }
});
let started = false;
function finish() {
  if (started) return;
  started = true;
  clean(0);
}
process.stdin.on('end', finish);
process.stdin.on('close', finish);
`
  const env = { ...process.env }
  delete env.NODE_OPTIONS
  const helper = spawn(process.execPath, ['-e', script], { detached: true, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, cwd: dirname(process.execPath), env })
  helper.once('error', () => {})
  helper.stdin?.on('error', () => {})
  helper.once('exit', () => {
    helper.stdin?.destroy()
    if (exitCleanup === helper) exitCleanup = undefined
  })
  if (helper.stdin instanceof Socket) helper.stdin.unref()
  helper.unref()
  return helper
}

// Stops the shots still running as a signal does, so that each kills its Chrome, removes what it made, and answers no call, and waits at most ms milliseconds for them, as an MCP server does before it exits. The time starts before they're stopped, since on Windows Puppeteer kills each Chrome with a taskkill that holds this process until it's done.
export async function endShots(ms: number): Promise<void> {
  ending = true
  if (shots.size === 0) return
  const empty = new Promise<void>((done) => (drained = done))
  const waited = within(ms, empty)
  stop('exiting')
  await waited
}

// A signal, or this process exiting, kills each shot's Chrome through its killer, so the shot fails and cleans up as on any failure, for up to grace milliseconds, and none of them settles, so none can write a reply, which a closed terminal or a client that has gone refuses anyway; once the last of them is done after a signal, the process ends as the signal would have ended it.
export async function interruptible<T>(work: (killer: AbortController) => Promise<T>, grace = 15_000): Promise<T> {
  const killer = new AbortController()
  let halt = () => {}
  const halted = new Promise<void>((done) => {
    halt = () => {
      killer.abort()
      done()
    }
  })
  if (shots.size === 0) for (const signal of STOPS) process.on(signal, stop)
  shots.add(halt)
  if (stopped !== undefined) halt()
  // A work that throws before it returns a promise fails as one that rejects does.
  const outcome = new Promise<T>((done) => done(work(killer)))
  const settled = outcome.then(() => {}, () => {})
  await Promise.race([settled, halted])
  // A shot stuck where the kill doesn't reach can't hold the process for longer than its grace.
  if (stopped !== undefined) await within(grace, settled)
  shots.delete(halt)
  if (shots.size === 0) for (const signal of STOPS) process.off(signal, stop)
  if (stopped === undefined) return outcome
  if (shots.size === 0) {
    const reason = stopped
    stopped = undefined
    if (reason === 'exiting') drained()
    else endBy(reason)
  }
  return new Promise<never>(() => {})
}

// Windows has no execute permission to check, so there any file passes.
function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

// Puppeteer puts the page's stack, with the page server's address, in an error's message after its first line.
function firstLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n', 1)[0].trim()
}

function pageFailure(tab: Page): Promise<never> {
  const failed = new Promise<never>((_, reject) => {
    tab.on('pageerror', (error) => reject(gameFailure(`the page failed: ${firstLine(error)}`)))
  })
  failed.catch(() => {})
  return failed
}
