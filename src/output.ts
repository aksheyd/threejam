// The folders and files that new, shot, export, and run write.
import { randomBytes } from 'node:crypto'
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { IoError } from './errors.ts'
import { isSystemError, reasonOf } from './fs-errors.ts'

// Node's mkdirSync({ recursive: true }) never returns for a folder under /proc, so the missing folders are made one at a time, from the nearest one that exists.
export function makeFolder(folder: string): void {
  const missing: string[] = []
  let at = resolve(folder)
  while (!existsSync(at) && dirname(at) !== at) {
    missing.unshift(at)
    at = dirname(at)
  }
  if (statSync(at, { throwIfNoEntry: false })?.isDirectory() === false) throw new IoError(`couldn't make the folder ${shown(folder)}: ${shown(at)} is a file`)
  for (const path of missing) {
    try {
      mkdirSync(path)
    } catch (error) {
      if (isSystemError(error) && error.code === 'EEXIST' && statSync(path).isDirectory()) continue
      throw new IoError(`couldn't make the folder ${shown(path)}: ${reasonOf(error)}`)
    }
  }
}

// Exports and screenshots replace their file whole, so a reader sees the old file or the new one. A symbolic link stays, and the file it names is written.
export function saveFile(file: string, data: string | Uint8Array): void {
  let target = file
  try {
    for (let links = 0; lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink(); links++) {
      if (links >= 40) {
        // Writing through the loop gives the system's own error.
        writeFileSync(file, data)
        return
      }
      target = resolve(realpathSync(dirname(target)), readlinkSync(target))
    }
    const previous = lstatSync(target, { throwIfNoEntry: false })
    if (previous !== undefined && !previous.isFile()) {
      writeFileSync(target, data)
      return
    }
    if (previous !== undefined) accessSync(target, constants.W_OK)
  } catch (error) {
    throw new IoError(`couldn't write ${shown(file)}: ${reasonOf(error)}`)
  }
  replaceFile(target, data, undefined, file, true)
}

// Writes a new file beside the one named, then renames it into place: a link there is replaced rather than written through, and a write cut short leaves the file as it was.
export function replaceFile(file: string, data: string | Uint8Array, mode?: number, reported = file, inPlace = false): void {
  const beside = join(dirname(file), `.threejam-${randomBytes(6).toString('hex')}.tmp`)
  try {
    const previous = mode === undefined ? lstatSync(file, { throwIfNoEntry: false }) : undefined
    if (mode !== undefined) {
      writeFileSync(beside, data, { flag: 'wx', mode })
    } else if (previous?.isFile()) {
      const kept = previous.mode & 0o777
      writeFileSync(beside, data, { flag: 'wx', mode: kept & 0o600 })
      chmodSync(beside, kept)
    } else {
      writeFileSync(beside, data, { flag: 'wx' })
    }
    renameSync(beside, file)
  } catch (error) {
    // Whatever was already at the name beside isn't this write's to remove.
    if (!(isSystemError(error) && error.code === 'EEXIST')) rmSync(beside, { force: true })
    // An existing writable file can still be written in a folder that takes no new files, or when the file itself is mounted.
    if (inPlace && isSystemError(error) && ['EACCES', 'EPERM', 'EROFS', 'EBUSY'].includes(String(error.code))) {
      try {
        if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
          writeFileSync(file, data)
          return
        }
      } catch {
        // Report the error that kept the file from being replaced.
      }
    }
    throw new IoError(`couldn't write ${shown(reported)}: ${reasonOf(error)}`)
  }
}

function shown(path: string): string {
  return resolve(path).replaceAll(sep, '/')
}
