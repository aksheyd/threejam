import { deflateSync } from 'node:zlib'

// A PNG of RGBA pixels, row by row from the top.
export function png(width: number, height: number, pixel: (x: number, y: number) => readonly [number, number, number, number]): Uint8Array {
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) raw.set(pixel(x, y), y * (width * 4 + 1) + 1 + x * 4)
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(data.length, 0)
    head.write(type, 4, 'ascii')
    let c = 0xffffffff
    for (const b of Buffer.concat([head.subarray(4), data])) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
    const tail = Buffer.alloc(4)
    tail.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0)
    return Buffer.concat([head, data, tail])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

// Builds a GLB from accessors and images laid out one after another.
export class GlbBuilder {
  readonly #chunks: Buffer[] = []
  #length = 0
  readonly views: Record<string, unknown>[] = []
  readonly accessors: Record<string, unknown>[] = []
  readonly json: Record<string, unknown>

  constructor() {
    this.json = { asset: { version: '2.0' }, scene: 0, bufferViews: this.views, accessors: this.accessors }
  }

  view(bytes: Uint8Array): number {
    const pad = (4 - (this.#length % 4)) % 4
    this.#chunks.push(Buffer.alloc(pad))
    this.#length += pad
    this.views.push({ buffer: 0, byteOffset: this.#length, byteLength: bytes.byteLength })
    this.#chunks.push(Buffer.from(bytes))
    this.#length += bytes.byteLength
    return this.views.length - 1
  }

  floats(values: readonly number[], type: string, extra: Record<string, unknown> = {}): number {
    const size = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[type] ?? 1
    const view = this.view(new Uint8Array(new Float32Array(values).buffer))
    this.accessors.push({ bufferView: view, componentType: 5126, count: values.length / size, type, ...extra })
    return this.accessors.length - 1
  }

  bytes(values: readonly number[], componentType: number, type: string): number {
    const size = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[type] ?? 1
    const view = this.view(Uint8Array.from(values))
    this.accessors.push({ bufferView: view, componentType, count: values.length / size, type })
    return this.accessors.length - 1
  }

  image(bytes: Uint8Array, mimeType: string): number {
    const images = (this.json.images ??= []) as Record<string, unknown>[]
    images.push({ bufferView: this.view(bytes), mimeType })
    return images.length - 1
  }

  // A square facing +z, centered, with UVs.
  quad(size: number, material?: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
    const h = size / 2
    const position = this.floats([-h, -h, 0, h, -h, 0, h, h, 0, -h, -h, 0, h, h, 0, -h, h, 0], 'VEC3', { min: [-h, -h, 0], max: [h, h, 0] })
    const normal = this.floats(Array(6).fill([0, 0, 1]).flat(), 'VEC3')
    const uv = this.floats([0, 1, 1, 1, 1, 0, 0, 1, 1, 0, 0, 0], 'VEC2')
    return { attributes: { POSITION: position, NORMAL: normal, TEXCOORD_0: uv, ...extra }, ...(material === undefined ? {} : { material }) }
  }

  build(): Uint8Array {
    const pad = (4 - (this.#length % 4)) % 4
    const bin = Buffer.concat([...this.#chunks, Buffer.alloc(pad)])
    const json = { ...this.json, buffers: [{ byteLength: bin.length }] }
    const text = Buffer.from(JSON.stringify(json), 'utf8')
    const jsonPad = Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)
    const j = Buffer.concat([text, jsonPad])
    const head = Buffer.alloc(20)
    head.writeUInt32LE(0x46546c67, 0)
    head.writeUInt32LE(2, 4)
    head.writeUInt32LE(20 + j.length + 8 + bin.length, 8)
    head.writeUInt32LE(j.length, 12)
    head.writeUInt32LE(0x4e4f534a, 16)
    const bh = Buffer.alloc(8)
    bh.writeUInt32LE(bin.length, 0)
    bh.writeUInt32LE(0x004e4942, 4)
    return Buffer.concat([head, j, bh, bin])
  }
}
