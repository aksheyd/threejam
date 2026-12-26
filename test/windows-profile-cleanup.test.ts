import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { ROOT } from '../src/package.ts'
import type { CleanupMessage } from '../src/shot.ts'
import { until } from './until.ts'

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function killed(messages: (pid: number) => CleanupMessage[], beforeKill: () => void = () => {}): Promise<void> {
  const module = pathToFileURL(join(ROOT, 'src', 'shot.ts')).href
  const server = spawn(process.execPath, ['--input-type=module', '-e', `
import { cleanProfilesAfterExit, sendCleanup } from ${JSON.stringify(module)}
process.stdin.once('data', (data) => {
  const helper = cleanProfilesAfterExit()
  for (const message of JSON.parse(String(data))) sendCleanup(helper, message)
  process.stdout.write(String(helper.pid) + '\\n')
})
`], { stdio: ['pipe', 'pipe', 'inherit'] })
  let helper: number | undefined
  try {
    await once(server, 'spawn')
    assert.ok(server.pid !== undefined)
    server.stdin.write(JSON.stringify(messages(server.pid)))
    const [data] = await once(server.stdout, 'data')
    helper = Number(String(data).trim())
    assert.ok(Number.isInteger(helper) && helper > 0)
    beforeKill()
    const exited = once(server, 'exit')
    server.kill('SIGKILL')
    await exited
    const ended = helper
    await until('the cleanup process to end', () => !alive(ended))
  } finally {
    server.kill('SIGKILL')
    if (helper !== undefined && alive(helper)) process.kill(helper, 'SIGKILL')
  }
}

function folder(path: string): string {
  mkdirSync(path, { mode: 0o700 })
  return path
}

test('a cleanup process removes only the screenshot profiles of a server that was killed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'threejam-cleanup-'))
  try {
    const other = folder(join(dir, `threejam-chrome-${process.pid}_abcdef`))
    const unrelated = folder(join(dir, 'threejam-chrome-abcdef'))
    let own = ''
    await killed((pid) => {
      own = folder(join(dir, `threejam-chrome-${pid}_abcdef`))
      writeFileSync(join(own, 'file'), '')
      return [{ profile: relative(process.cwd(), own) }]
    }, () => assert.equal(readdirSync(dir).length, 3))
    assert.deepEqual(readdirSync(dir).sort(), [other, unrelated].map((path) => path.slice(dir.length + 1)).sort())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a cleanup process ignores folders and links its server did not create', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'threejam-cleanup-'))
  try {
    const important = folder(join(dir, 'important'))
    writeFileSync(join(important, 'important.txt'), 'keep')
    const socket = folder(join(dir, 'org.chromium.Chromium.abcdef'))
    writeFileSync(join(socket, 'SingletonSocket'), 'keep')
    const ownSocket = folder(join(dir, 'com.google.Chrome.abcdef'))
    writeFileSync(join(ownSocket, 'SingletonSocket'), '')
    let fake = ''
    let own = ''
    let linked = ''
    let shared = ''
    let finished = ''
    await killed((pid) => {
      fake = folder(join(dir, `threejam-chrome-${pid}_evil00`))
      writeFileSync(join(fake, 'threejam-temp'), important)
      own = folder(join(dir, `threejam-chrome-${pid}_own000`))
      finished = folder(join(dir, `threejam-chrome-${pid}_done00`))
      const messages: CleanupMessage[] = [{ profile: own }, { profile: finished }, { done: finished }]
      if (process.platform !== 'win32') {
        symlinkSync(join(socket, 'SingletonSocket'), join(fake, 'SingletonSocket'))
        symlinkSync(join(ownSocket, 'SingletonSocket'), join(own, 'SingletonSocket'))
        linked = join(dir, `threejam-chrome-${pid}_link00`)
        symlinkSync(important, linked)
        shared = folder(join(dir, `threejam-chrome-${pid}_shared`))
        chmodSync(shared, 0o777)
        symlinkSync(join(socket, 'SingletonSocket'), join(shared, 'SingletonSocket'))
        messages.push({ profile: linked }, { profile: shared })
      }
      return messages
    })
    assert.equal(existsSync(own), false)
    assert.equal(existsSync(ownSocket), process.platform === 'win32')
    assert.equal(existsSync(join(important, 'important.txt')), true)
    assert.equal(existsSync(join(socket, 'SingletonSocket')), true)
    assert.equal(existsSync(fake), true)
    assert.equal(existsSync(finished), true)
    if (process.platform !== 'win32') {
      assert.equal(existsSync(linked), true)
      assert.equal(existsSync(shared), true)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a cleanup process removes a temporary folder after its profile is already gone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'threejam-cleanup-'))
  try {
    const profile = folder(join(dir, 'profile'))
    const temp = folder(join(dir, 'abcdef'))
    writeFileSync(join(temp, 'file'), '')
    await killed(() => [{ profile }, { profile, temp }], () => rmSync(profile, { recursive: true }))
    assert.deepEqual(readdirSync(dir), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
