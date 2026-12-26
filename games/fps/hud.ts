import { worldToScreen } from 'threejam'
import { WEAPON_IDS, WEAPONS, WAVES, TOTAL_ENEMIES, WHITE, ACCENT, type FPS } from './scene.ts'
import { normalizeZero, ammo } from './shared.ts'

function timeText(ticks: number): string {
  const seconds = Math.floor(ticks / 60)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

export function hud(world: FPS): void {
  const { match: m, player: p, arsenal: a } = world
  const playing = m.state === 'play'
  const show = playing || m.state === 'paused'
  for (const item of [world.hudPanels, world.healthBar, world.healthText, world.ammoText, world.weaponText, world.waveText, world.objectiveText, world.scoreText, world.inventoryText, world.mapPlayer]) {
    item.visible = show
  }
  for (const b of world.mapBlocks) b.visible = show
  for (const [i, b] of world.mapPickups.entries()) b.visible = show && world.pickups[i].visible
  for (const [i, b] of world.mapEnemies.entries()) {
    const e = world.enemies[i]
    b.visible = show && e.visible
    b.x = 1.62 + e.x * 0.018
    b.y = 1.02 - e.z * 0.018
    const bar = world.enemyBars[i]
    const screen = worldToScreen(world.camera, { x: e.x, y: e.y + 2.15, z: e.z })
    bar.visible = playing && e.visible && e.sees && screen !== null && Math.abs(screen.x) < 1.85 && screen.y < 1.05 && screen.y > -1
    if (screen !== null) {
      bar.x = normalizeZero(screen.x)
      bar.y = normalizeZero(screen.y)
      bar.parts.fill.w = Math.max(0.001, 0.22 * e.health / e.maxHealth)
      bar.parts.fill.x = normalizeZero(-0.11 + bar.parts.fill.w / 2)
    }
  }
  world.mapPlayer.x = 1.62 + p.x * 0.018
  world.mapPlayer.y = 1.02 - p.z * 0.018

  world.healthText.text = `HEALTH ${Math.ceil(p.health)}`
  const fraction = p.health / 100
  world.healthBar.w = Math.max(0.001, 0.86 * fraction)
  world.healthBar.x = normalizeZero(-1.86 + world.healthBar.w / 2)
  world.healthBar.color = p.health > 50 ? '#55e6a5' : p.health > 25 ? ACCENT : '#ff5b55'
  const current = ammo(world)
  world.ammoText.text = `${current.loaded} / ${current.reserve}`
  world.ammoText.color = current.loaded === 0 ? '#ff5b55' : WHITE
  world.weaponText.text = `${WEAPON_IDS.indexOf(a.current) + 1} ${WEAPONS[a.current].name}`
  world.waveText.text = `WAVE ${Math.max(1, m.wave)} / ${WAVES.length}`
  const waveIndex = Math.max(1, m.wave) - 1
  const previous = WAVES.slice(0, waveIndex).reduce((n, w) => n + w.length, 0)
  const left = Math.max(0, WAVES[waveIndex].length + previous - m.kills)
  world.objectiveText.text = m.intermission > 0 ? `NEXT WAVE IN ${Math.ceil(m.intermission / 60)}` : `CLEAR THE OUTPOST - ${left} LEFT`
  world.scoreText.text = `SCORE ${m.score}`
  world.inventoryText.text = WEAPON_IDS.map((id, i) => `${i + 1} ${WEAPONS[id].name}`).join('  ')
  world.statusText.visible = playing && a.reload > 0
  world.statusText.text = a.reload > 0 ? 'RELOADING...' : ''
  world.noticeText.visible = playing && m.noticeTimer > 0
  world.noticeText.text = m.notice

  world.crosshair.visible = playing
  const gap = 0.045 + a.recoil * 0.035 - a.aim * 0.018 + (a.current === 'shotgun' ? 0.025 : 0)
  world.crosshair.parts.top.y = gap
  world.crosshair.parts.bottom.y = normalizeZero(-gap)
  world.crosshair.parts.left.x = normalizeZero(-gap)
  world.crosshair.parts.right.x = gap
  world.hitMarker.visible = playing && m.hitMarker > 0
  world.damageDirection.visible = playing && m.hurt > 0
  world.damageDirection.x = normalizeZero(-Math.sin(m.hurtAngle) * 0.35)
  world.damageDirection.y = normalizeZero(Math.cos(m.hurtAngle) * 0.35)
  world.damageDirection.angle = m.hurtAngle
  for (const edge of [world.damageTop, world.damageBottom, world.damageLeft, world.damageRight]) {
    edge.visible = playing && m.hurt > 0
    edge.opacity = 0.12 + 0.3 * (m.hurt / 24)
  }

  const menu = !playing
  world.menu.visible = menu
  for (const text of [world.menuKicker, world.menuTitle, world.menuLine1, world.menuLine2, world.menuLine3, world.menuLine4, world.menuLine5, world.menuButton]) text.visible = menu
  if (!menu) return

  world.menuLine2.text = 'WASD MOVE - MOUSE LOOK - SPACE JUMP'
  world.menuLine3.text = 'CLICK FIRE - RIGHT CLICK AIM - R RELOAD'
  world.menuLine4.text = '1 / 2 / 3 SWITCH WEAPON - P PAUSE'
  world.menuLine5.text = 'GREEN: HEALTH   YELLOW: AMMO'
  world.menuTitle.size = 0.25
  switch (m.state) {
    case 'ready':
      world.menuKicker.text = 'THREE WAVES. ONE OUTPOST.'
      world.menuTitle.text = 'OUTPOST'
      world.menuTitle.color = WHITE
      world.menuLine1.text = `ELIMINATE ALL ${TOTAL_ENEMIES} HOSTILES TO SECURE THE OUTPOST`
      world.menuButton.text = 'CLICK OR PRESS SPACE TO START'
      break
    case 'paused':
      world.menuKicker.text = 'OUTPOST'
      world.menuTitle.text = 'PAUSED'
      world.menuTitle.color = WHITE
      world.menuLine1.text = `WAVE ${m.wave} - ${m.kills} / ${TOTAL_ENEMIES} HOSTILES ELIMINATED`
      world.menuLine5.text = 'R RESTARTS THE GAME'
      world.menuButton.text = 'PRESS P TO RESUME'
      break
    case 'won':
    case 'lost': {
      const won = m.state === 'won'
      world.menuKicker.text = won ? 'ALL THREE WAVES CLEARED' : `FALLEN ON WAVE ${m.wave}`
      world.menuTitle.text = won ? 'OUTPOST SECURED' : 'OUTPOST OVERRUN'
      world.menuTitle.size = 0.17
      world.menuTitle.color = won ? '#55e6a5' : '#ff6b65'
      world.menuLine1.text = `SCORE ${m.score}   TIME ${timeText(m.ticks)}`
      world.menuLine2.text = `${m.kills} / ${TOTAL_ENEMIES} HOSTILES ELIMINATED`
      world.menuLine3.text = `ACCURACY ${m.shots === 0 ? 0 : Math.round((m.hits / m.shots) * 100)}%`
      world.menuLine4.text = `HEADSHOTS ${m.headshots}`
      world.menuLine5.text = ''
      world.menuButton.text = 'CLICK OR PRESS SPACE TO PLAY AGAIN'
      break
    }
    case 'play':
      break
    default: {
      const never: never = m.state
      return never
    }
  }
}
