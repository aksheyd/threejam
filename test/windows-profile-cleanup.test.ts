import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { cleanProfilesAfterExit } from '../src/shot.ts'

test('a cleanup process removes only the screenshot profiles of a server that was killed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'threejam-cleanup-'))
  const server = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  let helper: ReturnType<typeof cleanProfilesAfterExit> | undefined
  try {
    await once(server, 'spawn')
    assert.ok(server.pid !== undefined)
    const own = `threejam-chrome-${server.pid}_abcdef`
    const other = `threejam-chrome-${process.pid}_abcdef`
    for (const name of [own, other, 'threejam-chrome-abcdef']) {
      mkdirSync(join(dir, name))
      writeFileSync(join(dir, name, 'file'), '')
    }
    helper = cleanProfilesAfterExit(server.pid, dir)
    helper.ref()
    const ended = once(helper, 'exit')
    await new Promise((done) => setTimeout(done, 200))
    assert.equal(readdirSync(dir).length, 3)
    server.kill('SIGKILL')
    await ended
    assert.deepEqual(readdirSync(dir).sort(), [other, 'threejam-chrome-abcdef'].sort())
  } finally {
    server.kill('SIGKILL')
    helper?.kill('SIGKILL')
    rmSync(dir, { recursive: true, force: true })
  }
})
