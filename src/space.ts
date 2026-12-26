import { asin, atan2, cos, sin, tan } from './math.ts'
import type { Eye, Lens, Point, Point3 } from './types.ts'

// The world is right-handed: x is right, y up, and z toward the viewer, so a camera that isn't turned looks along -z.
// An entity turns by angle about its own z, then by pitch about x, then by yaw about y.
export interface Turn {
  readonly angle: number
  readonly yaw: number
  readonly pitch: number
}

export interface CameraRayInput {
  readonly x: number
  readonly y: number
  readonly z: number
  readonly angle: number
  readonly yaw: number
  readonly pitch: number
  readonly lens: Lens
  readonly fov: number
  readonly zoom: number
}

// A rotation's rows, one after another.
export type Mat3 = readonly [number, number, number, number, number, number, number, number, number]

const point3 = (x: number, y: number, z: number): Point3 => Object.freeze({ x, y, z })

export function matrixOf({ angle, yaw, pitch }: Turn): Mat3 {
  const [ca, sa] = [cos(angle), sin(angle)]
  const [cy, sy] = [cos(yaw), sin(yaw)]
  const [cp, sp] = [cos(pitch), sin(pitch)]
  return [cy * ca + sy * sp * sa, sy * sp * ca - cy * sa, sy * cp, cp * sa, cp * ca, -sp, cy * sp * sa - sy * ca, sy * sa + cy * sp * ca, cy * cp]
}

function apply(m: Mat3, x: number, y: number, z: number): Point3 {
  return point3(m[0] * x + m[1] * y + m[2] * z, m[3] * x + m[4] * y + m[5] * z, m[6] * x + m[7] * y + m[8] * z)
}

export function turnOf(m: Mat3): Turn {
  const pitch = asin(Math.max(-1, Math.min(1, -m[5])))
  // Looking straight up or down, yaw and angle turn about the same line, so yaw takes all of it.
  if (Math.abs(m[5]) > 0.9999999) return { pitch, yaw: atan2(-m[6], m[0]), angle: 0 }
  return { pitch, yaw: atan2(m[2], m[8]), angle: atan2(m[3], m[4]) }
}

// A unit quaternion (x, y, z, w).
export type Quat = readonly [number, number, number, number]

// The quaternion of a rotation whose yaw, pitch, and angle are these, without going through its matrix.
export function quatOf({ angle, yaw, pitch }: Turn): Quat {
  const [ca, sa] = [cos(angle / 2), sin(angle / 2)]
  const [cy, sy] = [cos(yaw / 2), sin(yaw / 2)]
  const [cp, sp] = [cos(pitch / 2), sin(pitch / 2)]
  // q = qYaw * qPitch * qAngle
  return [cy * sp * ca + sy * cp * sa, sy * cp * ca - cy * sp * sa, cy * cp * sa - sy * sp * ca, cy * cp * ca + sy * sp * sa]
}

export function matrixOfQuat([x, y, z, w]: Quat): Mat3 {
  return [
    1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
    2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
    2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y),
  ]
}

// Where a part is in the world, from its entity's place and turn and its own offset and turn.
export function attach(owner: Point3 & Turn, part: Point3 & Turn): Point3 & Turn {
  if (owner.yaw === 0 && owner.pitch === 0) {
    const [c, s] = owner.angle === 0 ? [1, 0] : [cos(owner.angle), sin(owner.angle)]
    const place = { x: owner.x + c * part.x - s * part.y, y: owner.y + s * part.x + c * part.y, z: owner.z + part.z }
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
  let [x, y, z] = [target.x - entity.x, target.y - entity.y, target.z - entity.z]
  // Scale only extreme differences, whose squares overflow or lose precision, so ordinary directions keep their result.
  const largest = Math.max(Math.abs(x), Math.abs(y), Math.abs(z))
  if (Number.isFinite(largest) && largest > 0 && (largest > 1e150 || largest < 1e-150)) {
    x /= largest
    y /= largest
    z /= largest
  }
  const level = Math.sqrt(x * x + z * z)
  if (level === 0 && y === 0) return
  // Straight up or down, any yaw faces the target, so it keeps the one it has.
  if (level > 0) entity.yaw = atan2(-x, -z)
  entity.pitch = atan2(y, level)
}

// The line into the world that a point on the screen, like ctx.input.pointer, covers: where it starts and its direction, one unit long.
export function ray(camera: CameraRayInput, point: Point): { readonly origin: Point3; readonly direction: Point3 } {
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
      if (!Number.isFinite(length)) {
        // The same direction, (x, y, -1) scaled down, when a very small zoom makes x and y too large to square.
        const z = (1.5 * camera.zoom) / tan(camera.fov / 2)
        const largest = Math.max(Math.abs(point.x), Math.abs(point.y), z)
        const a = point.x / largest
        const b = point.y / largest
        const c = z / largest
        const n = Math.sqrt(a * a + b * b + c * c)
        return { origin: point3(camera.x, camera.y, camera.z), direction: apply(turn, a / n, b / n, -c / n) }
      }
      return { origin: point3(camera.x, camera.y, camera.z), direction: apply(turn, x / length, y / length, -1 / length) }
    }
    default: {
      const _exhaustive: never = camera.lens
      return _exhaustive
    }
  }
}

// Projects a world point onto the screen (x from -2 to 2, y from -1.5 to 1.5, z > 0 in front of camera), or null if behind a perspective camera.
export function worldToScreen(camera: CameraRayInput, point: Point3): Point3 | null {
  const m = matrixOf(camera)
  const dx = point.x - camera.x
  const dy = point.y - camera.y
  const dz = point.z - camera.z
  // Inverse of orthonormal rotation matrix is its transpose.
  const lx = m[0] * dx + m[3] * dy + m[6] * dz
  const ly = m[1] * dx + m[4] * dy + m[7] * dz
  const lz = m[2] * dx + m[5] * dy + m[8] * dz
  switch (camera.lens) {
    case 'orthographic':
      return point3(lx * camera.zoom, ly * camera.zoom, -lz)
    case 'perspective': {
      const depth = -lz
      if (depth <= 0) return null
      const scale = (1.5 * camera.zoom) / (tan(camera.fov / 2) * depth)
      if (!Number.isFinite(scale) || scale === 0) {
        // Divide by the depth first, so a very near or very far point doesn't overflow or lose the scale.
        const factor = (1.5 * camera.zoom) / tan(camera.fov / 2)
        return point3(lx === 0 ? lx : (lx / depth) * factor, ly === 0 ? ly : (ly / depth) * factor, depth)
      }
      return point3(lx * scale, ly * scale, depth)
    }
    default: {
      const _exhaustive: never = camera.lens
      return _exhaustive
    }
  }
}

export type { Eye }
