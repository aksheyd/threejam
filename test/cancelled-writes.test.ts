import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { ROOT } from '../src/package.ts'
import { folder, game } from './games.ts'

test('a cancelled MCP call leaves its output file as it was, while another call still writes', () => {
  const dir = join(ROOT, folder({ 'game.ts': game({ update: '' }) }))
  const cancelled = join(dir, 'cancelled.html')
  const kept = join(dir, 'kept.html')
  writeFileSync(cancelled, 'previous export')
  const url = (path: string) => JSON.stringify(pathToFileURL(path).href)
  const script = `
import { answered, refuseStoppedWrite, watchCancellation } from ${url(join(ROOT, 'src', 'cancellation.ts'))}
import { exportGame } from ${url(join(ROOT, 'src', 'export.ts'))}
watchCancellation()
const work = []
process.stdin.on('data', (chunk) => {
  const text = String(chunk)
  if (!text.endsWith('\\n')) return
  const message = JSON.parse(text)
  if (message.method !== 'tools/call') return
  const out = message.params.out
  work.push(exportGame({ dir: ${JSON.stringify(dir)}, out, seed: 0 }).then(() => 'written', (error) => error.message))
})
const messageType = process.argv[1]
const send = (text) => process.stdin.emit('data', messageType === 'string' ? text : Buffer.from(text))
const line = (message) => JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n'
const first = line({ id: 1, method: 'tools/call', params: { out: ${JSON.stringify(cancelled)} } })
send(first + line({ id: 2, method: 'tools/call', params: { out: ${JSON.stringify(kept)} } }) + line({ method: 'notifications/cancelled', params: { requestId: 1 } }))
const results = await Promise.all(work)
answered(JSON.stringify({ jsonrpc: '2.0', id: 1 }))
refuseStoppedWrite()
console.log(JSON.stringify(results))
process.exit(0)
`
  for (const kind of ['buffer', 'string']) {
    writeFileSync(cancelled, 'previous export')
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, kind], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').at(-1) ?? ''), ['the call was stopped before it wrote its file', 'written'], kind)
    assert.equal(readFileSync(cancelled, 'utf8'), 'previous export')
    assert.equal(existsSync(kept), true)
  }
})

test('a cancelled MCP call stops its type check and removes its temporary folder', () => {
  const dir = join(ROOT, folder({ 'game.ts': game({ update: '' }) }))
  const temp = mkdtempSync(join(tmpdir(), 'threejam-typecheck-'))
  const script = `
import { watchCancellation } from ${JSON.stringify(pathToFileURL(join(ROOT, 'src', 'cancellation.ts')).href)}
import { typecheck } from ${JSON.stringify(pathToFileURL(join(ROOT, 'src', 'typecheck.ts')).href)}
watchCancellation()
let work
process.stdin.on('data', (chunk) => {
  const message = JSON.parse(String(chunk))
  if (message.method === 'tools/call') work = typecheck({ file: ${JSON.stringify(join(dir, 'game.ts'))}, dom: false }).then(() => 'checked', (error) => error.message)
})
process.stdin.emit('data', JSON.stringify({ id: 1, method: 'tools/call' }) + '\\n')
process.stdin.emit('data', JSON.stringify({ method: 'notifications/cancelled', params: { requestId: 1 } }) + '\\n')
console.log(await work)
process.exit(0)
`
  try {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: ROOT, encoding: 'utf8', timeout: 30_000, env: { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp } })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), 'the type check was cancelled')
    assert.deepEqual(readdirSync(temp).filter((name) => name.startsWith('threejam-check-')), [])
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
