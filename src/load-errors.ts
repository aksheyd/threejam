// Turns loading, simulation, and type errors into messages with file locations.
import { isAbsolute, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { within } from './confine.ts'
import { isSystemError, reasonOf, type SystemError } from './fs-errors.ts'
import { BrowserError, BuildError, IoError, RunError, UsageError, errorText } from './errors.ts'
import { ENGINE } from './package.ts'
import { LimitError, isRecord, during } from './sandbox-process.ts'

export function describe(error: unknown): string {
  if (error instanceof UsageError || error instanceof LimitError || error instanceof BuildError || error instanceof BrowserError || error instanceof IoError) {
    return error.message
  }
  if (isSystemError(error)) return systemMessage(error)
  const inner = error instanceof RunError ? error.cause : error
  const where = locate(inner)
  const text = !(inner instanceof Error)
    ? errorText(inner)
    : inner.name === 'GameError' || inner.name === 'Error'
      ? inner.message
      : `${inner.name}: ${inner.message}`
  const line = where === undefined ? text : `${where}: ${text}`
  return error instanceof RunError ? `${line} (${during(error.phase, error.tick)})` : line
}

function systemMessage(error: SystemError): string {
  return `couldn't ${error.syscall}${typeof error.path === 'string' ? ` ${error.path.replaceAll(sep, '/')}` : ''}: ${reasonOf(error)}`
}

export function buildMessage(failure: unknown): string {
  if (!isRecord(failure) || !Array.isArray(failure.errors)) return String(failure)
  return failure.errors
    .map((error: unknown) => {
      if (!isRecord(error) || typeof error.text !== 'string') return String(error)
      const location = error.location
      const text = error.text.replace('No matching export in "threejam-api:api"', 'No matching export in "threejam"')
      return isRecord(location) && typeof location.file === 'string' && location.namespace !== 'threejam' ? `${location.file}:${location.line}: ${text}` : text
    })
    .join('; ')
}

// A frame reads "at name (place)" or "at place", where the place is a file URL or a path, which may hold spaces or a drive letter, then :line:column.
export const errorFolders = new WeakMap<Error, readonly string[]>()

function locate(error: unknown): string | undefined {
  let stack = error instanceof Error ? (error.stack ?? '') : ''
  const folders = error instanceof Error ? (errorFolders.get(error) ?? []) : []
  if (error instanceof Error && typeof error.message === 'string' && error.message.includes('\n')) {
    // The message itself can hold lines that look like stack frames.
    const header = error.name === '' ? error.message : `${error.name}: ${error.message}`
    if (stack.startsWith(header)) stack = stack.slice(header.length)
  }
  for (const line of stack.split('\n')) {
    const match = /^\s*at (?:.*? \()?(.+?):(\d+):\d+\)?$/.exec(line)
    if (!match) continue
    let file = match[1]
    if (file.startsWith('file://')) {
      // A game can throw an error with any stack; a frame that names no file says nothing about where it failed.
      try {
        file = fileURLToPath(file)
      } catch {
        continue
      }
    }
    if (!isAbsolute(file) || file.startsWith(ENGINE + sep)) continue
    const own = folders.some((folder) => within(folder, file) && !file.slice(folder.length).includes(`${sep}node_modules${sep}`))
    if (!own && file.includes(`${sep}node_modules${sep}`)) continue
    return `${shownPath(file)}:${match[2]}`
  }
  return undefined
}

// Forward slashes on every OS keep messages the same for agents and tests.
export function shownPath(file: string): string {
  return relative(process.cwd(), file).replaceAll(sep, '/')
}
