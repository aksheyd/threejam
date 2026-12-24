import { asin, atan2, cos, sin, tan } from './math.ts'
import type { Eye, Point, Point3 } from './types.ts'

// The world is right-handed: x is right, y up, and z toward the viewer, so a camera that isn't turned looks along -z.
// An entity turns by angle about its own z, then by pitch about x, then by yaw about y.
export interface Turn {
  readonly angle: number
  readonly yaw: number
  readonly pitch: number
}

// A rotation's rows, one after another.
type Matrix = readonly [number, number, number, number, number, number, number, number, number]

const point3 = (x: number, y: number, z: number): Point3 => Object.freeze({ x, y, z })

function matrixOf({ angle, yaw, pitch }: Turn): Matrix {
  const [ca, sa] = [cos(angle), sin(angle)]
  const [cy, sy] = [cos(yaw), sin(yaw)]
  const [cp, sp] = [cos(pitch), sin(pitch)]
  return [cy * ca + sy * sp * sa, sy * sp * ca - cy * sa, sy * cp, cp * sa, cp * ca, -sp, cy * sp * sa - sy * ca, sy * sa + cy * sp * ca, cy * cp]
}

function apply(m: Matrix, x: number, y: number, z: number): Point3 {
  return point3(m[0] * x + m[1] * y + m[2] * z, m[3] * x + m[4] * y + m[5] * z, m[6] * x + m[7] * y + m[8] * z)
}

function turnOf(m: Matrix): Turn {
  const pitch = asin(Math.max(-1, Math.min(1, -m[5])))
  // Looking straight up or down, yaw and angle turn about the same line, so yaw takes all of it.
  if (Math.abs(m[5]) > 0.9999999) return { pitch, yaw: atan2(-m[6], m[0]), angle: 0 }
  return { pitch, yaw: atan2(m[2], m[8]), angle: atan2(m[3], m[4]) }
}

// Where a part is in the world, from its entity's place and turn and its own offset and turn.
export function attach(owner: Point3 & Turn, part: Point3 & Turn): Point3 & Turn {
  if (owner.yaw === 0 && owner.pitch === 0) {
    const [c, s] = owner.angle === 0 ? [1, 0] : [cos(owner.angle), sin(owner.angle)]
    const place = { x: owner.x + (c * part.x - s * part.y), y: owner.y + (s * part.x + c * part.y), z: owner.z + part.z }
    if (owner.angle === 0 || (part.yaw === 0 && part.pitch === 0)) return { ...place, angle: owner.angle + part.angle, yaw: part.yaw, pitch: part.pitch }
  }
  const [a, b] = [matrixOf(owner), matrixOf(part)]
  const at = apply(a, part.x, part.y, part.z)
  const cell = (row: number, column: number) => a[row * 3] * b[column] + a[row * 3 + 1] * b[column + 3] + a[row * 3 + 2] * b[column + 6]
  const turn = turnOf([cell(0, 0), cell(0, 1), cell(0, 2), cell(1, 0), cell(1, 1), cell(1, 2), cell(2, 0), cell(2, 1), cell(2, 2)])
  return { x: owner.x + at.x, y: owner.y + at.y, z: owner.z + at.z, ...turn }
}

// The direction an entity faces, one unit long: along -z when it isn't turned, as a camera looks.
export function forward({ yaw, pitch }: { readonly yaw: number; readonly pitch: number }): Point3 {
  const level = cos(pitch)
  return point3(0 - sin(yaw) * level, sin(pitch), 0 - cos(yaw) * level)
}

// Sets an entity's yaw and pitch so that it faces a point, as a camera that follows something does each tick.
export function look(entity: { readonly x: number; readonly y: number; readonly z: number; yaw: number; pitch: number }, target: Point3): void {
  const [x, y, z] = [target.x - entity.x, target.y - entity.y, target.z - entity.z]
  const level = Math.sqrt(x * x + z * z)
  if (level === 0 && y === 0) return
  // Straight up or down, any yaw faces the target, so it keeps the one it has.
  if (level > 0) entity.yaw = atan2(-x, -z)
  entity.pitch = atan2(y, level)
}

// The line into the world that a point on the screen, like ctx.input.pointer, covers: where it starts and its direction, one unit long.
export function ray(camera: Omit<Eye, 'name'>, point: Point): { readonly origin: Point3; readonly direction: Point3 } {
  const turn = matrixOf(camera)
  switch (camera.lens) {
    case 'orthographic': {
      const from = apply(turn, point.x / camera.zoom, point.y / camera.zoom, 0)
      return { origin: point3(camera.x + from.x, camera.y + from.y, camera.z + from.z), direction: apply(turn, 0, 0, -1) }
    }
    case 'perspective': {
      // The screen's top edge, at y 1.5, is half of fov above its center.
      const scale = tan(camera.fov / 2) / (1.5 * camera.zoom)
      const [x, y] = [point.x * scale, point.y * scale]
      const length = Math.sqrt(x * x + y * y + 1)
      return { origin: point3(camera.x, camera.y, camera.z), direction: apply(turn, x / length, y / length, -1 / length) }
    }
    default: {
      const _exhaustive: never = camera.lens
      return _exhaustive
    }
  }
}
