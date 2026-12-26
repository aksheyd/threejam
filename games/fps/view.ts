import type { ViewFrame } from 'threejam'
import type game from './game.ts'

export function draw({ THREE, objects, camera }: ViewFrame<typeof game>): void {
  for (const [name, mesh] of objects) {
    if (!name.startsWith('pistol.parts.') && !name.startsWith('rifle.parts.') && !name.startsWith('shotgun.parts.')) continue
    const k = 0.4
    mesh.position.lerp(camera.position, 1 - k)
    mesh.scale.multiplyScalar(k)
    mesh.castShadow = false
  }

  const barrels = {
    pistol: ['barrel'],
    rifle: ['barrel'],
    shotgun: ['barrelL', 'barrelR'],
  }
  for (const [weapon, names] of Object.entries(barrels)) {
    const flash = objects.get(`${weapon}.parts.flash`)
    if (flash === undefined || !flash.visible) continue
    const tip = new THREE.Vector3()
    for (const name of names) {
      const barrel = objects.get(`${weapon}.parts.${name}`)
      if (barrel === undefined) continue
      barrel.updateMatrix()
      tip.add(new THREE.Vector3(0, 0, -0.5).applyMatrix4(barrel.matrix))
    }
    tip.divideScalar(names.length)
    flash.position.copy(tip)
    // Draw the flash over the weapon, which otherwise hides part of it behind the handguard.
    flash.renderOrder = -999
    flash.material.depthTest = false
    flash.material.depthWrite = false
  }
}
