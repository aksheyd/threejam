// MCP clients cancel a call with notifications/cancelled. incur doesn't pass that to the command, so each line of the server's input is delivered in a context of its own request.
import { AsyncLocalStorage } from 'node:async_hooks'
import { rememberMetricsConflicts } from './metrics-output.ts'

const context = new AsyncLocalStorage<AbortSignal>()

const calls = new Map<string | number, AbortController>()
const argumentsOf = new WeakMap<AbortSignal, readonly string[]>()

// The names of every argument the MCP client sent, including those incur's schema drops.
export function callArguments(): readonly string[] {
  const signal = context.getStore()
  return (signal === undefined ? undefined : argumentsOf.get(signal)) ?? []
}

export function callSignal(): AbortSignal | undefined {
  return context.getStore()
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parse(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return record(value) ? value : undefined
  } catch {
    return undefined
  }
}

export function watchCancellation(): void {
  let pending: Buffer[] = []
  const input = process.stdin
  const emit = input.emit
  const deliver = (piece: Buffer | string): boolean => {
    const bytes = typeof piece === 'string' ? Buffer.from(piece) : piece
    if (bytes.length === 0 || bytes[bytes.length - 1] !== 10) {
      pending.push(bytes)
      return emit.call(input, 'data', piece)
    }
    const line = pending.length === 0 ? bytes : Buffer.concat([...pending, bytes])
    pending = []
    const message = parse(line.toString('utf8'))
    if (message?.method === 'notifications/cancelled' && record(message.params)) {
      const id = message.params.requestId
      if (typeof id === 'string' || typeof id === 'number') {
        calls.get(id)?.abort()
        calls.delete(id)
      }
      return emit.call(input, 'data', piece)
    }
    if (message?.method === 'tools/call' && (typeof message.id === 'string' || typeof message.id === 'number')) {
      const controller = new AbortController()
      calls.set(message.id, controller)
      if (record(message.params) && record(message.params.arguments)) {
        argumentsOf.set(controller.signal, Object.keys(message.params.arguments))
        if (typeof message.params.name === 'string') rememberMetricsConflicts(message.params.name, message.params.arguments)
      }
      return context.run(controller.signal, () => emit.call(input, 'data', piece))
    }
    return emit.call(input, 'data', piece)
  }
  input.emit = function (this: typeof input, event: string | symbol, ...args: unknown[]): boolean {
    if (event !== 'data' || args.length !== 1) return Reflect.apply(emit, this, [event, ...args]) as boolean
    const chunk = args[0]
    if (typeof chunk !== 'string' && !Buffer.isBuffer(chunk)) return Reflect.apply(emit, this, [event, ...args]) as boolean
    if (chunk.length === 0) return deliver(chunk)
    let result = false
    for (let start = 0; start < chunk.length; ) {
      const end = typeof chunk === 'string' ? chunk.indexOf('\n', start) : chunk.indexOf(10, start)
      const stop = end === -1 ? chunk.length : end + 1
      const piece = typeof chunk === 'string' ? chunk.slice(start, stop) : chunk.subarray(start, stop)
      result = deliver(piece) || result
      start = stop
    }
    return result
  }
}

// Forgets a call once its answer is written.
export function answered(text: string): void {
  if (calls.size === 0) return
  const message = parse(text)
  if (message !== undefined && message.method === undefined && (typeof message.id === 'string' || typeof message.id === 'number')) calls.delete(message.id)
}

let stopping: () => boolean = () => false

export function onStopping(check: () => boolean): void {
  stopping = check
}

// A call that was cancelled, or that ends while the process stops, writes no output file.
export function refuseStoppedWrite(): void {
  if (stopping() || callSignal()?.aborted) throw new Error('the call was stopped before it wrote its file')
}
