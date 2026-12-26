// Finding, starting, and cleaning up after Chrome, for shot and for run's window.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readlinkSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { spawnTied } from './sandbox-process.ts'

// What Chrome needs from our environment to start, find its files, open a window, and play sound, so it never sees the rest, like tokens.
const CHROME_ENV = [
  'HOME', 'PATH', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL',
  'DISPLAY', 'XAUTHORITY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'PULSE_SERVER', 'CHROME_DEVEL_SANDBOX',
  'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_DIRS', 'XDG_DATA_DIRS',
  'SystemRoot', 'SystemDrive', 'windir', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
]
// Of those, what it needs only for a window: headless Chrome given a display still tries it, and can't make a WebGL context when the display is gone or refuses it.
const DISPLAY_ENV = ['DISPLAY', 'XAUTHORITY', 'WAYLAND_DISPLAY']

export function chromeEnv({ display }: { display: boolean }): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of CHROME_ENV) {
    const value = process.env[name]
    if (value !== undefined && (display || !DISPLAY_ENV.includes(name))) env[name] = value
  }
  // Chrome's socket path has a short limit; use /tmp when the configured folder is too long for it.
  if (process.platform === 'linux' && tmpdirHint(env.TMPDIR) !== undefined && existsSync('/tmp')) {
    env.TMPDIR = '/tmp'
    if (env.TMP !== undefined) env.TMP = '/tmp'
    if (env.TEMP !== undefined) env.TEMP = '/tmp'
  }
  return env
}

// Chrome on Linux binds its socket at TMPDIR/org.chromium.Chromium.XXXXXX/SingletonSocket, or in com.google.Chrome.XXXXXX for Google Chrome, and exits as it starts when that path passes the 107 bytes Linux allows a socket's.
const LONGEST_SOCKET = 107
const LONGEST_TMPDIR = LONGEST_SOCKET - '/org.chromium.Chromium.XXXXXX/SingletonSocket'.length

// Why a Chrome that exited as it started did, and what to do, when its TMPDIR leaves its socket no room.
export function tmpdirHint(tmpdir: string | undefined): string | undefined {
  if (process.platform !== 'linux' || tmpdir === undefined) return undefined
  const bytes = Buffer.byteLength(tmpdir.replace(/\/+$/, ''))
  if (bytes <= LONGEST_TMPDIR) return undefined
  return `as Chrome on Linux does in a TMPDIR over ${LONGEST_TMPDIR} bytes, where its socket goes, and ${tmpdir} is ${bytes}; set TMPDIR to a shorter folder, like /tmp`
}

// Chromium names the temporary folders it makes org.chromium.Chromium.XXXXXX, or com.google.Chrome.XXXXXX in Google Chrome, and its socket's folder is one of them.
const CHROMIUM_FOLDER = /^(com\.google\.Chrome|org\.chromium\.Chromium)\.\w{6}$/

// The Chromium folders in a TMPDIR too long for Chrome's socket, listed before Chrome starts there, so that the socket's folder it leaves can be told from other programs' folders of the same name.
export function socketFolders(tmpdir: string | undefined): string[] {
  return tmpdirHint(tmpdir) === undefined ? [] : entries(tmpdir).filter((name) => CHROMIUM_FOLDER.test(name))
}

// Chrome makes its socket's folder before it finds the socket's path too long, and exits leaving the folder empty; of the empty Chromium folders, one that wasn't there before goes if its socket wouldn't fit, so another program's stays, and so does one a Chrome whose socket fits is about to use.
export function removeSocketFolders(tmpdir: string | undefined, before: readonly string[]): void {
  if (tmpdir === undefined) return
  for (const name of entries(tmpdir)) {
    const folder = join(tmpdir, name)
    if (before.includes(name) || !CHROMIUM_FOLDER.test(name) || Buffer.byteLength(join(folder, 'SingletonSocket')) <= LONGEST_SOCKET) continue
    try {
      rmdirSync(folder)
    } catch {
      // A folder that holds anything stays.
    }
  }
}

// What a folder holds, or nothing when it can't be read.
function entries(folder: string | undefined): string[] {
  if (folder === undefined) return []
  try {
    return readdirSync(folder)
  } catch {
    return []
  }
}

// Chrome keeps the last of a switch it's given twice, and a wrapper script puts its own first, so this comes after them: Chrome opens no DevTools port at -1.
export const NO_DEVTOOLS_PORT = '--remote-debugging-port=-1'

export function findChrome(): string | undefined {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH
  return browserPaths().find((path) => existsSync(path))
}

// Chrome, then Chromium; every Windows has Edge, which is Chromium too.
function browserPaths(): string[] {
  if (process.platform === 'darwin') {
    return ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium']
  }
  if (process.platform === 'win32') {
    const { PROGRAMFILES, LOCALAPPDATA, 'PROGRAMFILES(X86)': PROGRAMFILES_X86 } = process.env
    const chrome = join('Google', 'Chrome', 'Application', 'chrome.exe')
    const edge = join('Microsoft', 'Edge', 'Application', 'msedge.exe')
    const places: ReadonlyArray<readonly [string | undefined, string]> = [
      [PROGRAMFILES, chrome],
      [PROGRAMFILES_X86, chrome],
      [LOCALAPPDATA, chrome],
      [LOCALAPPDATA, join('Chromium', 'Application', 'chrome.exe')],
      [PROGRAMFILES_X86, edge],
      [PROGRAMFILES, edge],
    ]
    return places.flatMap(([folder, file]) => (folder ? [join(folder, file)] : []))
  }
  const folders = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  return ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].flatMap((name) => folders.map((folder) => join(folder, name)))
}

// How a process ended, as a message gives it.
export function howEnded(code: number | null, signal: NodeJS.Signals | null): string {
  return signal === null ? `exit code ${code}` : `signal ${signal}`
}

export interface AppWindow {
  // Settles with how Chrome ended, once it has exited.
  readonly exited: Promise<string>
  // Settles once Chrome and every process it started that can write to its profile are gone, and its profile with them.
  readonly closed: Promise<void>
  close(): void
}

// macOS and Linux keep the processes a process starts in its process group unless they leave it; Windows has no process groups.
const GROUPS = process.platform !== 'win32'

// On macOS and Linux, a Chrome still running grace milliseconds after it's closed is killed.
export function openWindow(url: string, { grace = 2000 }: { grace?: number } = {}): AppWindow | undefined {
  const chrome = findChrome()
  if (!chrome) {
    openBrowser(url)
    return undefined
  }
  const profile = mkdtempSync(join(tmpdir(), 'threejam-profile-'))
  // The window's profile is temporary, so on macOS Chrome needs no access to the user's keychain, which can keep the window from loading.
  const args = [`--app=${url}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=800,628', NO_DEVTOOLS_PORT, ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : [])]
  const env = chromeEnv({ display: true })
  const before = socketFolders(env.TMPDIR)
  // On macOS and Linux, Chrome leads a process group of its own, tied to this process so that the group ends however run does, even by SIGKILL. The group holds every process Chrome starts that can write to its profile, and Chrome's output goes nowhere: its crash handlers share that output from outside the group, keeping their reports elsewhere, and on macOS something has held it open for seconds after Chrome exited. On Windows, where libuv's job object already ends Chrome with run, close comes once nothing holds Chrome's stderr.
  const child = GROUPS ? spawnTied(chrome, args, { env, stdio: 'ignore' }) : spawn(chrome, args, { stdio: ['ignore', 'ignore', 'pipe'], env })
  child.stderr?.resume()
  let closing = false
  child.once('exit', (code, signal) => {
    const hint = closing || (code === 0 && signal === null) ? undefined : tmpdirHint(env.TMPDIR)
    if (hint === undefined) return
    removeSocketFolders(env.TMPDIR, before)
    process.stderr.write(`Chrome at ${chrome} exited as soon as it started (${howEnded(code, signal)}), ${hint}.\n`)
  })
  const exited = new Promise<string>((done) => child.once('exit', (code, signal) => done(howEnded(code, signal))))
  child.once('error', (error) => {
    process.stderr.write(`Couldn't start ${chrome} (${error.message}), so the default browser opens the game.\n`)
    openBrowser(url)
  })
  // Read before Chrome is asked to close, which takes the link to it away.
  let socket: string | undefined
  const closed = new Promise<void>((done) =>
    child.once('close', async () => {
      await endGroup(child)
      removeProfile(profile, socket)
      done()
    }),
  )
  return {
    exited,
    closed,
    close: () => {
      if (closing) return
      closing = true
      socket = socketFolder(profile)
      child.kill()
      if (!GROUPS || child.exitCode !== null || child.signalCode !== null) return
      const late = setTimeout(() => void endGroup(child), grace).unref()
      child.once('exit', () => clearTimeout(late))
    },
  }
}

// Kills what is left of the process group that Chrome leads, and says whether anything was.
export function killGroup(chrome: ChildProcess): boolean {
  if (!GROUPS || chrome.pid === undefined) return false
  try {
    process.kill(-chrome.pid, 'SIGKILL')
    return true
  } catch {
    return false
  }
}

// Kills what is left of the process group that Chrome leads, then waits for all of it to be gone, for at most 2 s, since a process that a busy disk holds up, or that no one reaps, can outlast the kill.
export async function endGroup(chrome: ChildProcess): Promise<void> {
  const group = chrome.pid
  if (group === undefined || !killGroup(chrome)) return
  for (const deadline = Date.now() + 2000; Date.now() < deadline; await new Promise((wait) => setTimeout(wait, 10))) {
    try {
      process.kill(-group, 0)
    } catch {
      return
    }
  }
}

// Chrome on macOS and Linux keeps its socket in a folder of its own in the temporary folder, linked from its profile, and removes it when it closes but not when it's killed or sent a signal; a TMPDIR of ours would lengthen the socket's path, and past 107 bytes Chrome on Linux won't start. Chrome removes the link before the folder, so one killed while it closes can leave the folder with nothing linking to it, and socket is the folder as the link named it while Chrome ran.
export function removeProfile(profile: string, socket = socketFolder(profile)): void {
  if (socket !== undefined) {
    try {
      for (const name of ['SingletonSocket', 'SingletonCookie']) rmSync(join(socket, name), { force: true })
      rmdirSync(socket)
    } catch {
      // Chrome removed the folder itself, or it holds something else, which stays.
    }
  }
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
  } catch {
    // A file that Chrome's helpers still hold, as Windows can keep one a moment, is left for the OS.
  }
}

// The folder that a Chrome running with this profile keeps its socket in, if it made one; Chrome on Windows has no socket.
export function socketFolder(profile: string): string | undefined {
  try {
    return dirname(resolve(profile, readlinkSync(join(profile, 'SingletonSocket'))))
  } catch {
    return undefined
  }
}

function openBrowser(url: string): void {
  // start is a cmd command whose first quoted argument is a title, and detached would give cmd a console window.
  const opener =
    process.platform === 'win32'
      ? spawn('cmd', ['/c', 'start', '', url], { stdio: 'ignore' })
      : spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true })
  opener.once('error', (error) => process.stderr.write(`Couldn't open a browser (${error.message}); open ${url} in one.\n`))
  opener.unref()
}
