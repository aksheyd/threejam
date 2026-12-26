import type { ViewFrame } from 'threejam'
import type game from './game.ts'

export function draw({ objects, camera }: ViewFrame<typeof game>): void {
  for (const [name, mesh] of objects) {
    if (!name.startsWith('pistol.parts.') && !name.startsWith('rifle.parts.') && !name.startsWith('shotgun.parts.')) continue
    const k = 0.4
    mesh.position.lerp(camera.position, 1 - k)
    mesh.scale.multiplyScalar(k)
    mesh.castShadow = false
  }
}
