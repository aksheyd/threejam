// Hops from island to island, waiting at each edge until the next island swings within reach.
import type { Driver, EntitiesOf, Key } from 'threejam'
import type skyhop from './game.ts'

const autopilot: Driver<EntitiesOf<typeof skyhop>> = ({ world, keys }) => {
  const { player, islands, game } = world
  const tap = (key: Key): Key[] => (keys.includes(key) ? [] : [key])
  if (game.state === 'ready') return tap('Space')
  if (game.state !== 'play') return []
  const target = islands[Math.min(player.last + 1, islands.length - 1)]
  const across = target.x - player.x
  const steer: Key[] = Math.abs(across) < 0.05 ? [] : [across > 0 ? 'D' : 'A']
  const onMatch = /^islands\[(\d+)\]$/.exec(player.groundedOn)
  const on = player.grounded && onMatch ? Number(onMatch[1]) : -1
  if (on < 0) return player.z > target.z ? ['W', ...steer] : steer
  const here = islands[on]
  if (player.z > here.z + 0.1) return Math.abs(here.x - player.x) < 0.05 ? ['W'] : ['W', here.x > player.x ? 'D' : 'A']
  if (player.z > here.z - here.d / 2 + 0.14) return ['W']
  const inside = Math.abs(target.x - here.x) < here.w / 2 ? Math.abs(across) < 0.2 : Math.abs(target.x - here.x) < 1.25
  return inside ? ['W', ...steer, ...tap('Space')] : []
}
export default autopilot
