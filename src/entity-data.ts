// Validation and copying of custom entity data.
import { GameError, show } from './errors.ts'
import { clonePlain } from './guard.ts'
import { CHOICE, LIST, MAYBE, isChoice, isList, isMaybe, type Choice, type Value } from './types.ts'

export type Fields = Record<string, Value>

// What a value may hold. Fields declared with oneOf, listOf, or maybe have one; plain fields hold any data.
export type Schema =
  | { readonly kind: 'any' }
  | { readonly kind: 'number' }
  | { readonly kind: 'string' }
  | { readonly kind: 'boolean' }
  | { readonly kind: 'choice'; readonly options: readonly string[] }
  | { readonly kind: 'tuple'; readonly items: readonly Schema[] }
  | { readonly kind: 'record'; readonly fields: ReadonlyMap<string, Schema> }
  | { readonly kind: 'list'; readonly item: Schema }
  | { readonly kind: 'maybe'; readonly value: Schema }

export type Container = Extract<Schema, { readonly kind: 'any' | 'tuple' | 'record' | 'list' }>

export const ANY: Container = { kind: 'any' }

export function chosen(where: string, field: string, choice: Choice<string>): string {
  const options = choice[CHOICE]
  if (!options.includes(choice.initial)) throw new GameError(`${where}: ${field} starts as ${show(choice.initial)}, which isn't one of ${listed(options)}`)
  return choice.initial
}

export function declaredSchema(where: string, field: string, raw: unknown): Schema | undefined {
  if (isChoice(raw)) return { kind: 'choice', options: raw[CHOICE] }
  if (isList(raw)) return { kind: 'list', item: exampleSchema(where, field, '', raw[LIST]) }
  if (isMaybe(raw)) return { kind: 'maybe', value: exampleSchema(where, field, '', raw[MAYBE]) }
  return undefined
}

// An example is written like a starting value; each value in it stands for any value of its kind.
function exampleSchema(where: string, field: string, path: string, example: unknown): Schema {
  const problem = (text: string) => new GameError(`${where}: ${field}: example${path} ${text}`)
  if (typeof example === 'number') {
    if (!Number.isFinite(example)) throw problem(`must be a finite number, got ${show(example)}`)
    return { kind: 'number' }
  }
  if (typeof example === 'string') return { kind: 'string' }
  if (typeof example === 'boolean') return { kind: 'boolean' }
  if (isChoice(example)) return { kind: 'choice', options: example[CHOICE] }
  if (isList(example)) return { kind: 'list', item: exampleSchema(where, field, `${path}[*]`, example[LIST]) }
  if (isMaybe(example)) return { kind: 'maybe', value: exampleSchema(where, field, path, example[MAYBE]) }
  if (Array.isArray(example)) return { kind: 'tuple', items: example.map((item: unknown, i) => exampleSchema(where, field, `${path}[${i}]`, item)) }
  if (isPlain(example)) {
    return { kind: 'record', fields: new Map(Object.entries(example).map(([key, item]) => [key, exampleSchema(where, field, `${path}.${key}`, item)])) }
  }
  if (example === null) throw problem("can't be null; use maybe(example) for a value that can be null")
  throw problem(`must be a number, string, boolean, array, plain object, oneOf, listOf, or maybe, got ${show(example)}`)
}

export function finite(where: string, field: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new GameError(`${where}: ${field} must be a finite number, got ${show(value)}`)
  return value
}

export function positive(where: string, field: string, value: unknown): number {
  const number = finite(where, field, value)
  if (number <= 0) throw new GameError(`${where}: ${field} must be greater than 0, got ${show(value)}`)
  return number
}

export function data(where: string, path: string, value: unknown): Value {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return finite(where, path, value)
  if (Array.isArray(value)) {
    const items: Value[] = []
    for (let i = 0; i < value.length; i++) items.push(data(where, `${path}[${i}]`, value[i]))
    return items
  }
  if (isPlain(value)) {
    const out: Fields = {}
    for (const [key, item] of Object.entries(value)) put(out, key, data(where, `${path}.${key}`, item))
    return out
  }
  throw new GameError(`${where}: ${path} must be a number, string, boolean, null, array, or plain object, got ${show(value)}`)
}

// Checks a whole value and returns a clean copy; shown is what a mismatch says the value must be.
export function conform(where: string, path: string, schema: Schema, value: unknown, shown: Schema = schema): Value {
  switch (schema.kind) {
    case 'any':
      return data(where, path, value)
    case 'number':
      if (typeof value === 'number' && Number.isFinite(value)) return value
      break
    case 'string':
      if (typeof value === 'string') return value
      break
    case 'boolean':
      if (typeof value === 'boolean') return value
      break
    case 'choice':
      if (typeof value === 'string' && schema.options.includes(value)) return value
      break
    case 'tuple':
      if (Array.isArray(value) && value.length === schema.items.length) {
        return schema.items.map((item, i) => conform(where, `${path}[${i}]`, item, value[i]))
      }
      break
    case 'record': {
      const keys = isPlain(value) ? Object.keys(value) : []
      if (isPlain(value) && keys.length === schema.fields.size && keys.every((key) => schema.fields.has(key))) {
        return Object.fromEntries([...schema.fields].map(([key, field]) => [key, conform(where, `${path}.${key}`, field, value[key])]))
      }
      break
    }
    case 'list':
      if (Array.isArray(value)) {
        const items: Value[] = []
        for (let i = 0; i < value.length; i++) items.push(conform(where, `${path}[${i}]`, schema.item, value[i]))
        return items
      }
      break
    case 'maybe':
      return value === null ? null : conform(where, path, schema.value, value, shown)
    default: {
      const _exhaustive: never = schema
      return _exhaustive
    }
  }
  throw new GameError(`${where}: ${path} must be ${expected(shown)}, got ${show(value)}`)
}

// Checks one assignment inside a value, like list.push(item) or pair[0] = 1, and returns what to store.
export function change(where: string, path: string, schema: Container, target: object, prop: string, value: unknown): unknown {
  const size = Array.isArray(target) ? target.length : 0
  switch (schema.kind) {
    case 'any':
    case 'list': {
      if (schema.kind === 'any' && !Array.isArray(target)) return data(where, path + step(target, prop), value)
      if (prop === 'length') {
        if (typeof value === 'number' && value <= size) return value
        throw new GameError(`${where}: ${path} grows only by adding items, like ${path}.push(item)`)
      }
      if (!isIndex(prop)) {
        const holds = schema.kind === 'list' ? `holds ${describe(schema)}` : 'is an array'
        throw new GameError(`${where}: ${path} ${holds}, so it can't have "${prop}"`)
      }
      if (Number(prop) > size) throw new GameError(`${where}: ${path}[${prop}] would leave a gap, since ${path} has ${size} items`)
      return schema.kind === 'list' ? conform(where, `${path}[${prop}]`, schema.item, value) : data(where, path + step(target, prop), value)
    }
    case 'tuple': {
      if (prop === 'length' && value === size) return value
      const item = isIndex(prop) ? schema.items[Number(prop)] : undefined
      if (item === undefined) throw new GameError(`${where}: ${path} holds ${describe(schema)}, so it keeps ${schema.items.length} items`)
      return conform(where, `${path}[${prop}]`, item, value)
    }
    case 'record': {
      const field = schema.fields.get(prop)
      if (field === undefined) throw new GameError(`${where}: ${path} has no key "${prop}"; it holds ${describe(schema)}`)
      return conform(where, `${path}.${prop}`, field, value)
    }
    default: {
      const _exhaustive: never = schema
      return _exhaustive
    }
  }
}

export function within(schema: Schema, prop: string): Schema {
  switch (schema.kind) {
    case 'maybe':
      return within(schema.value, prop)
    case 'any':
      return ANY
    case 'list':
      return schema.item
    case 'tuple':
      return schema.items[Number(prop)] ?? ANY
    case 'record':
      return schema.fields.get(prop) ?? ANY
    case 'number':
    case 'string':
    case 'boolean':
    case 'choice':
      return ANY
    default: {
      const _exhaustive: never = schema
      return _exhaustive
    }
  }
}

// The schema of a value that is an object, which a maybe holds once it isn't null.
export function container(schema: Schema): Container {
  switch (schema.kind) {
    case 'maybe':
      return container(schema.value)
    case 'any':
    case 'tuple':
    case 'record':
    case 'list':
      return schema
    case 'number':
    case 'string':
    case 'boolean':
    case 'choice':
      return ANY
    default: {
      const _exhaustive: never = schema
      return _exhaustive
    }
  }
}

function expected(schema: Schema): string {
  switch (schema.kind) {
    case 'any':
      return 'a number, string, boolean, null, array, or plain object'
    case 'number':
      return 'a finite number'
    case 'string':
      return 'a string'
    case 'boolean':
      return 'true or false'
    case 'choice':
      return `one of ${listed(schema.options)}`
    case 'maybe':
      return `${expected(schema.value)} or null`
    case 'tuple':
    case 'record':
    case 'list':
      return describe(schema)
    default: {
      const _exhaustive: never = schema
      return _exhaustive
    }
  }
}

// Describes a schema the way TypeScript writes the type, like { x: number; y: number }[].
export function describe(schema: Schema): string {
  switch (schema.kind) {
    case 'any':
      return 'Value'
    case 'number':
    case 'string':
    case 'boolean':
      return schema.kind
    case 'choice':
      return schema.options.map((option) => JSON.stringify(option)).join(' | ')
    case 'tuple':
      return `[${schema.items.map(describe).join(', ')}]`
    case 'record':
      return schema.fields.size === 0 ? '{}' : `{ ${[...schema.fields].map(([key, field]) => `${key}: ${describe(field)}`).join('; ')} }`
    case 'list': {
      const union = schema.item.kind === 'maybe' || (schema.item.kind === 'choice' && schema.item.options.length > 1)
      return union ? `(${describe(schema.item)})[]` : `${describe(schema.item)}[]`
    }
    case 'maybe':
      return `${expected(schema.value)} | null`
    default: {
      const _exhaustive: never = schema
      return _exhaustive
    }
  }
}

export function isIndex(prop: string): boolean {
  return /^(?:0|[1-9]\d*)$/.test(prop)
}

export function kindOfValue(value: Value): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'an array'
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`
}

export function step(target: object, prop: string): string {
  return Array.isArray(target) ? `[${prop}]` : `.${prop}`
}

function listed(options: readonly string[]): string {
  return options.map((option) => JSON.stringify(option)).join(', ')
}

// Assignment to __proto__ would change the object's prototype instead of storing the key.
export function put(target: Fields, key: string, value: Value): void {
  if (key === '__proto__') Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true })
  else target[key] = value
}

const cloneAtLoad: ((value: unknown) => unknown) | undefined = typeof structuredClone === 'function' ? structuredClone.bind(globalThis) : undefined

export function copy(value: Value): Value {
  if (value === null || typeof value !== 'object') return value
  return (cloneAtLoad ?? clonePlain)(value) as Value
}

export function isPlain(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
