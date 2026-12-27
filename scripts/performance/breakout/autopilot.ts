import type { Driver, EntitiesOf, Key } from 'threejam'
import type game from './game.ts'

const driver: Driver<EntitiesOf<typeof game>> = ({ world, keys }) => {
  const out: Key[] = []
  if (world.game.state !== 'playing' && !keys.includes('Space')) out.push('Space')
  const difference = world.ball.x - world.paddle.x
  if (difference > 0.05) out.push('Right')
  else if (difference < -0.05) out.push('Left')
  return out
}

export default driver
