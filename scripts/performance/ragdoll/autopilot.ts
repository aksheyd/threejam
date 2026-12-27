// Lets the ragdoll settle, then knocks it over with Space at tick 120.
import type { Driver, EntitiesOf, Key } from 'threejam'
import type ragdoll from './game.ts'

const autopilot: Driver<EntitiesOf<typeof ragdoll>> = ({ tick }): Key[] => (tick === 120 ? ['Space'] : [])
export default autopilot
