import { aabbOverlap, type BodySnapshot } from './collision.ts'
import type { Aabb } from './gjk.ts'

interface Fat extends Record<keyof Aabb, number> {
  x0: number
  y0: number
  z0: number
  x1: number
  y1: number
  z1: number
  large: boolean
  active: boolean
}

const MAX_CELLS = 27
const SAFE_CELL = 4503599627370496 // 2^52

function finite(a: Aabb): boolean {
  return Number.isFinite(a.minX) && Number.isFinite(a.minY) && Number.isFinite(a.minZ) && Number.isFinite(a.maxX) && Number.isFinite(a.maxY) && Number.isFinite(a.maxZ)
}

// Candidate pairs in entity order. Each body keeps expanded bounds, so small corrections leave its pairs unchanged.
export class LinearPairs {
  #bodies: readonly BodySnapshot[] = []
  #fat: Fat[] = []
  #pairs: number[][] = []
  #unsorted: boolean[] = []
  #buckets: number[][] = []
  #large: number[] = []
  #seen: Uint32Array = new Uint32Array(0)
  #stamp = 0
  #cell = 1
  #mask = 0
  #found: number[] = []
  #active = false

  get active(): boolean {
    return this.#active
  }

  clear(): void {
    this.#active = false
  }

  build(bodies: readonly BodySnapshot[]): void {
    this.#bodies = bodies
    this.#active = false
    const n = bodies.length
    let total = 0
    let count = 0
    for (let i = 0; i < n; i++) {
      const a = bodies[i].shape.aabb
      if (!finite(a)) return
      if (bodies[i].entity.engine.rigidbody === 'dynamic') {
        total += Math.max(a.maxX - a.minX, a.maxY - a.minY, a.maxZ - a.minZ)
        count++
      }
    }
    const cell = count > 0 ? (8 * total) / count : 1
    this.#cell = Number.isFinite(cell) && cell > 0 ? cell : 1
    let size = 16
    while (size < n * 2) size *= 2
    this.#mask = size - 1
    for (const bucket of this.#buckets) bucket.length = 0
    this.#buckets.length = size
    for (let i = 0; i < size; i++) if (this.#buckets[i] === undefined) this.#buckets[i] = []
    this.#large.length = 0
    if (this.#seen.length < n) {
      this.#seen = new Uint32Array(n)
      this.#stamp = 0
    }
    this.#fat.length = n
    this.#pairs.length = n
    this.#unsorted.length = n
    for (let i = 0; i < n; i++) {
      let f = this.#fat[i]
      if (f === undefined) {
        f = { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0, x0: 0, y0: 0, z0: 0, x1: 0, y1: 0, z1: 0, large: false, active: false }
        this.#fat[i] = f
      }
      f.active = !bodies[i].entity.engine.trigger
      if (this.#pairs[i] === undefined) this.#pairs[i] = []
      this.#pairs[i].length = 0
      this.#unsorted[i] = false
      if (f.active && !this.#insert(i)) return
    }
    let pairs = 0
    for (let i = 0; i < n; i++) {
      if (!this.#fat[i].active) continue
      const list = this.#pairs[i]
      this.#query(i, list, true)
      list.sort(ascending)
      pairs += list.length
    }
    // Checking every pair costs less than keeping an index when most pairs overlap.
    this.#active = pairs <= (n * (n - 1)) / 4
  }

  list(i: number): readonly number[] {
    const list = this.#pairs[i]
    if (this.#unsorted[i]) {
      list.sort(ascending)
      let write = 0
      for (let read = 0; read < list.length; read++) {
        if (write === 0 || list[read] !== list[write - 1]) list[write++] = list[read]
      }
      list.length = write
      this.#unsorted[i] = false
    }
    return list
  }

  // Returns true when candidates changed or the index turned itself off.
  move(i: number): boolean {
    if (!this.#active) return false
    const f = this.#fat[i]
    if (!f.active) return false
    const a = this.#bodies[i].shape.aabb
    if (a.minX >= f.minX && a.maxX <= f.maxX && a.minY >= f.minY && a.maxY <= f.maxY && a.minZ >= f.minZ && a.maxZ <= f.maxZ) return false
    if (!finite(a)) {
      this.#active = false
      return true
    }
    this.#remove(i)
    if (!this.#insert(i)) {
      this.#active = false
      return true
    }
    const found = this.#found
    this.#query(i, found, false)
    const list = this.#pairs[i]
    list.length = 0
    this.#unsorted[i] = true
    for (const j of found) {
      if (j > i) list.push(j)
      else {
        this.#pairs[j].push(i)
        this.#unsorted[j] = true
      }
    }
    return true
  }

  #hash(x: number, y: number, z: number): number {
    return (Math.imul(x | 0, 73856093) ^ Math.imul(y | 0, 19349663) ^ Math.imul(z | 0, 83492791)) & this.#mask
  }

  #insert(i: number): boolean {
    const f = this.#fat[i]
    const a = this.#bodies[i].shape.aabb
    const dynamic = this.#bodies[i].entity.engine.rigidbody === 'dynamic'
    const margin = dynamic ? Math.min(this.#cell * 0.25, Math.max(a.maxX - a.minX, a.maxY - a.minY, a.maxZ - a.minZ) * 0.5) : 0
    f.minX = a.minX - margin
    f.minY = a.minY - margin
    f.minZ = a.minZ - margin
    f.maxX = a.maxX + margin
    f.maxY = a.maxY + margin
    f.maxZ = a.maxZ + margin
    f.x0 = Math.floor(f.minX / this.#cell)
    f.y0 = Math.floor(f.minY / this.#cell)
    f.z0 = Math.floor(f.minZ / this.#cell)
    f.x1 = Math.floor(f.maxX / this.#cell)
    f.y1 = Math.floor(f.maxY / this.#cell)
    f.z1 = Math.floor(f.maxZ / this.#cell)
    if (!finite(f)) return false
    const cells = (f.x1 - f.x0 + 1) * (f.y1 - f.y0 + 1) * (f.z1 - f.z0 + 1)
    // Beyond 2^52, incrementing a cell coordinate may not change it.
    const safe = Math.abs(f.x0) < SAFE_CELL && Math.abs(f.x1) < SAFE_CELL && Math.abs(f.y0) < SAFE_CELL && Math.abs(f.y1) < SAFE_CELL && Math.abs(f.z0) < SAFE_CELL && Math.abs(f.z1) < SAFE_CELL
    f.large = !safe || !(cells <= MAX_CELLS)
    if (f.large) {
      this.#large.push(i)
      return true
    }
    for (let x = f.x0; x <= f.x1; x++) {
      for (let y = f.y0; y <= f.y1; y++) {
        for (let z = f.z0; z <= f.z1; z++) this.#buckets[this.#hash(x, y, z)].push(i)
      }
    }
    return true
  }

  #remove(i: number): void {
    const f = this.#fat[i]
    if (f.large) {
      remove(this.#large, i)
      return
    }
    for (let x = f.x0; x <= f.x1; x++) {
      for (let y = f.y0; y <= f.y1; y++) {
        for (let z = f.z0; z <= f.z1; z++) remove(this.#buckets[this.#hash(x, y, z)], i)
      }
    }
  }

  #query(i: number, out: number[], later: boolean): void {
    out.length = 0
    if (++this.#stamp >= 0xffffffff) {
      this.#seen.fill(0)
      this.#stamp = 1
    }
    const stamp = this.#stamp
    const f = this.#fat[i]
    const dynamic = this.#bodies[i].entity.engine.rigidbody === 'dynamic'
    if (f.large) {
      for (let j = later ? i + 1 : 0; j < this.#bodies.length; j++) {
        if (!this.#fat[j].active || j === i) continue
        if (!dynamic && this.#bodies[j].entity.engine.rigidbody !== 'dynamic') continue
        if (aabbOverlap(f, this.#fat[j])) out.push(j)
      }
      return
    }
    const seen = this.#seen
    const fat = this.#fat
    const bodies = this.#bodies
    const low = later ? i + 1 : 0
    for (let x = f.x0; x <= f.x1; x++) {
      for (let y = f.y0; y <= f.y1; y++) {
        for (let z = f.z0; z <= f.z1; z++) {
          const bucket = this.#buckets[this.#hash(x, y, z)]
          for (let k = 0; k < bucket.length; k++) {
            const j = bucket[k]
            if (j === i || j < low || seen[j] === stamp) continue
            seen[j] = stamp
            if (!dynamic && bodies[j].entity.engine.rigidbody !== 'dynamic') continue
            if (aabbOverlap(f, fat[j])) out.push(j)
          }
        }
      }
    }
    for (const j of this.#large) {
      if (j < low) continue
      if (!dynamic && bodies[j].entity.engine.rigidbody !== 'dynamic') continue
      if (aabbOverlap(f, fat[j])) out.push(j)
    }
  }
}

function ascending(a: number, b: number): number {
  return a - b
}

function remove(list: number[], i: number): void {
  const at = list.indexOf(i)
  if (at < 0) return
  list[at] = list[list.length - 1]
  list.length--
}
