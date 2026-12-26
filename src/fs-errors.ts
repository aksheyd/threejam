// What Node's file system and child processes say when the operating system refuses.
import { getSystemErrorMap } from 'node:util'

export interface SystemError extends Error {
  readonly code: string
  readonly syscall: string
  readonly errno?: unknown
  readonly path?: unknown
}

// What Node's fs and child_process throw when the OS refuses, which names the system call and usually the path.
export function isSystemError(error: unknown): error is SystemError {
  return error instanceof Error && typeof Reflect.get(error, 'code') === 'string' && typeof Reflect.get(error, 'syscall') === 'string'
}

// What the OS said, like "permission denied", without the code and path Node puts around it.
export function reasonOf(error: unknown): string {
  if (!isSystemError(error)) return error instanceof Error ? error.message : String(error)
  return (typeof error.errno === 'number' ? getSystemErrorMap().get(error.errno)?.[1] : undefined) ?? error.code
}
