import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { ROOT } from '../src/package.ts'

export interface Sandbox {
  readonly pid: number
  readonly request: number | null
  ended: boolean
}

// Records the sandboxes an MCP server starts, and the request each belongs to, without starting PowerShell for every check on Windows.
export function trackSandboxes(t: TestContext, threads?: number): { env: NodeJS.ProcessEnv; read(): Sandbox[]; running(request?: number): Sandbox[]; received(): number[] } {
  const dir = mkdtempSync(join(tmpdir(), 'threejam-mcp-sandboxes-'))
  const log = join(dir, 'sandboxes.jsonl')
  const inputLog = join(dir, 'input.jsonl')
  const preload = join(dir, 'preload.mjs')
  const cancellation = pathToFileURL(join(ROOT, 'src', 'cancellation.ts')).href
  writeFileSync(preload, `
import { appendFileSync } from 'node:fs'
import { ChildProcess } from 'node:child_process'
import { subscribe } from 'node:diagnostics_channel'
import { callSignal } from ${JSON.stringify(cancellation)}

if (process.argv.includes('--mcp')) {
  ${threads === undefined ? '' : `const os = await import('node:os')
  const { syncBuiltinESMExports } = await import('node:module')
  os.default.availableParallelism = () => ${threads}
  syncBuiltinESMExports()`}
  const requests = new WeakMap()
  const write = (event) => appendFileSync(${JSON.stringify(log)}, JSON.stringify(event) + '\\n')
  let pending = ''
  const emit = process.stdin.emit
  process.stdin.emit = function (event, ...args) {
    if (event === 'data') {
      pending += String(args[0])
      const lines = pending.split('\\n')
      pending = lines.pop() ?? ''
      for (const line of lines) {
        try {
          const message = JSON.parse(line)
          const signal = callSignal()
          if (message.method === 'tools/call' && signal !== undefined) requests.set(signal, message.id)
          if (message.method === 'tools/call') appendFileSync(${JSON.stringify(inputLog)}, JSON.stringify({ received: message.id }) + '\\n')
        } catch {}
      }
    }
    return Reflect.apply(emit, this, [event, ...args])
  }
  subscribe('child_process', (message) => {
    const child = message.process
    if (!(child instanceof ChildProcess)) return
    const signal = callSignal()
    const request = signal === undefined ? null : requests.get(signal) ?? null
    child.once('spawn', () => {
      if (!child.spawnargs.includes('--permission')) return
      write({ pid: child.pid, request, ended: false })
      child.once('exit', () => write({ pid: child.pid, request, ended: true }))
    })
  })
}
`)
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const read = (): Sandbox[] => {
    if (!existsSync(log)) return []
    const all: Sandbox[] = []
    const active = new Map<number, Sandbox>()
    const text = readFileSync(log, 'utf8')
    for (const line of text.split('\n').slice(0, -1)) {
      if (line === '') continue
      const event = JSON.parse(line) as Sandbox
      if (event.ended) {
        const started = active.get(event.pid)
        if (started !== undefined) started.ended = true
        active.delete(event.pid)
      } else {
        all.push(event)
        active.set(event.pid, event)
      }
    }
    return all
  }
  return {
    env: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(preload).href}`.trim() },
    read,
    received() {
      if (!existsSync(inputLog)) return []
      return readFileSync(inputLog, 'utf8').split('\n').slice(0, -1).map((line) => (JSON.parse(line) as { received: number }).received)
    },
    running(request?: number) {
      return read().filter((sandbox) => !sandbox.ended && (request === undefined || sandbox.request === request))
    },
  }
}
