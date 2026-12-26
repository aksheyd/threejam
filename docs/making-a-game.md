# Making a game

A game is a folder with a `game.ts`, and `threejam new` writes one you can play and change right away. Its entities are plain data, and `update` changes them 60 times a second. Here's the heart of the game of catch that `npx threejam new games/catch` writes:

```ts
const entities = {
  camera: { lens: 'orthographic' },
  paddle: { x: 0, y: -1.3, w: 0.6, h: 0.08, color: 'deepskyblue', speed: 3 },
  ball: { x: 0, y: 1.2, w: 0.12, h: 0.12, shape: 'circle', color: 'orange', visible: false, speed: 1.5 },
  score: { x: -1.9, y: 1.38, text: 'SCORE 0', align: 'left', hud: true },
  missed: { x: 1.9, y: 1.38, text: 'MISSES 0', align: 'right', hud: true },
  message: { x: 0, y: 0.2, text: 'PRESS SPACE TO START', hud: true },
  game: { state: oneOf(['ready', 'play', 'over']), points: 0, misses: 0, most_misses: 3 },
} satisfies Entities

function play(world: Catch, ctx: Context): void {
  const { paddle, ball, game, message } = world
  const move = (ctx.input.held('Right') || ctx.input.held('D') ? 1 : 0) - (ctx.input.held('Left') || ctx.input.held('A') ? 1 : 0)
  const edge = 2 - paddle.w / 2
  paddle.x = Math.max(-edge, Math.min(edge, paddle.x + move * paddle.speed * ctx.dt))
  ball.y -= ball.speed * ctx.dt
  const caught = Math.abs(ball.y - paddle.y) < (ball.h + paddle.h) / 2 && Math.abs(ball.x - paddle.x) < (ball.w + paddle.w) / 2
  if (caught) {
    game.points += 1
    ctx.print(`caught, score ${game.points}`)
    ctx.play('coin')
    drop(ball, ctx)
  } else if (ball.y < -1.5) {
    game.misses += 1
    ctx.print(`missed, ${game.misses} of ${game.most_misses}`)
    if (game.misses < game.most_misses) {
      ctx.play('hit')
      drop(ball, ctx)
      return
    }
    game.state = 'over'
    ball.visible = false
    message.text = 'GAME OVER - PRESS SPACE'
    message.visible = true
    ctx.play('lose')
  }
}
```

The orthographic camera looks straight at the x,y plane. The paddle and ball are flat, both at `z: 0`, so their `x, y` centers match the screen, from -2 to 2 across and -1.5 to 1.5 up. `hud: true` keeps the score and prompts on the screen even if you move the camera. `ctx.dt` is always 1/60 of a second.

## Use depth

To see the difference between the two cameras, replace `game.ts` in a separate game folder with this example. The two boxes have the same dimensions. Press Space to switch lenses: in perspective the orange box looks smaller because it's farther away. In the orthographic view they look the same size.

```ts
import { defineGame, look } from 'threejam'

export default defineGame({
  entities: {
    camera: { lens: 'perspective', y: 1, z: 4 },
    near: { x: -0.8, shape: 'box', color: 'deepskyblue' },
    far: { x: 0.8, z: -2, shape: 'box', color: 'orange' },
    sun: { light: 'sun', pitch: -0.7, yaw: 0.5 },
    fill: { light: 'ambient', power: 0.4 },
    label: { y: 1.3, text: 'PERSPECTIVE', hud: true },
  },
  start({ camera }) {
    look(camera, { x: 0, y: 0, z: -1 })
  },
  update({ camera, near, far, label }, ctx) {
    if (ctx.input.pressed('Space')) {
      camera.lens = camera.lens === 'perspective' ? 'orthographic' : 'perspective'
      label.text = camera.lens
    }
    near.yaw += ctx.dt
    far.yaw = near.yaw
  },
})
```

`w`, `h`, and `d` give a solid's width, height, and depth, each 1 by default. Positive z is toward you. `yaw` turns about y, `pitch` about x, and `angle` about z, all in radians. `look` aims the camera by setting its yaw and pitch. The light from a sun travels the way it faces; a point light shines from its position. With no lights declared you get a sun and ambient light automatically.

For movement in the direction a character faces, import `forward` and use `const heading = forward(player)`. Add `heading.x * speed * ctx.dt` to `player.x` and likewise for y and z. For picking, use `ctx.pick()` for a collider hit under the pointer or `ray(camera, ctx.input.pointer)` for the world-space origin and direction. Declare `rigidbody` and `collider` for deterministic 3D physics, `model` for self-contained animated `.glb` models, and `pointerLock: true` with `ctx.input.pointerDelta` for first-person mouse-look. See [Skyhop](../games/skyhop/game.ts), [Beacon](../games/beacon/game.ts), and [Outpost](../games/fps/game.ts) for playable 3D examples.

## Check it and prove what it does

With the default seed, the first ball falls at x 1.61, where a paddle that stays put misses it; holding Right from tick 2 to tick 40 catches it:

```console
$ npx threejam check games/catch
ok: true
entities: 7

$ npx threejam sim games/catch --ticks 120 --press Space@1 --hold Right@2-40 --filter-output log
log[1]{tick,text}:
  98,"caught, score 1"
cta:
  description: "Suggested command:"
  commands[1]{command,description}:
    threejam shot games/catch --at 120 --press Space@1 --hold Right@2-40,See this tick as a PNG
```

## Look at it, play it, and share it

This `shot` writes `frames/catch-001.png` and `frames/catch-098.png` from one run, and `export` writes one HTML file, images and sounds included, that plays the game offline for anyone you send it to, or online, as the [example games](https://aksheyd.github.io/threejam/) do:

```bash
npx threejam shot games/catch --at 1,98 --press Space@1 --hold Right@2-40 -o frames/catch.png
npx threejam run games/catch
npx threejam export games/catch -o catch.html
```

All three build the same page, which holds only files from the game's folder and ThreeJam's own, so a game that imports a file from outside its folder fails there with that import's line. On a phone, the page shows a key next to the game for each key the game reads, so the game of catch gets Space, Left, Right, A, and D, and `sim` replays a finger on one as it does the key. For a game jam that requires its widget on every entry, like Vibe Jam, `--script` adds the widget's script, as in `npx threejam export games/catch -o catch.html --script https://jam.pieter.com/2026/widget.js`; without it, the file loads nothing from the network.

## Draw it in pixels

A game can have pixel art without image files or the tools to make them. `sprites` in `defineGame` declares each sprite as rows of characters, and `image` names one as it names a file. In each row, `.` shows what's behind and every other character is the color the sprite's `palette` gives it; without a palette, `#` is white, so `color` tints it as it tints text. This gives the game of catch a ball with a shine on it:

```ts
import { defineGame, oneOf, type Context, type Entities, type Sprites, type World } from 'threejam'

const sprites = {
  ball: { rows: ['.oo.', 'oyoo', 'oooo', '.oo.'], palette: { o: 'orange', y: 'yellow' } },
} satisfies Sprites

const entities = {
  ball: { x: 0, y: 1.2, w: 0.12, h: 0.12, image: 'ball', visible: false, speed: 1.5 },
  // ...the paddle, the text, and game, as before
} satisfies Entities

export default defineGame({
  title: 'catch',
  sprites,
  entities,
  // ...update, as before
})
```

`check` refuses a sprite the page couldn't draw as it refuses an image the folder lacks, like this ball, whose third row is a pixel short:

```console
$ npx threejam check games/catch
code: GAME_ERROR
message: "sprite \"ball\": rows[2] has 3 pixels, but rows[0] has 4, and every row must have the same number"
```

With `satisfies Sprites`, a misspelled field, like `pallete`, is a `TYPE_ERROR` instead. `sim` sees only a sprite's name, so the game plays as it did, and the page draws a sprite as it would a PNG of its pixels, the same in every `shot`. To animate one, assign another sprite's name to `image`, as [Invaders](../games/invaders) does to swap its fleet's poses as it marches.

## Test it

`new` also wrote `game.test.ts`, which pins what the game does, and `node --test` runs it, or `npm test` in a project `new` made:

```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { simulate } from 'threejam'
import game from './game.ts'

test('holding Right catches the first ball with a sound, and a paddle that stays put misses it', () => {
  const still = simulate(game, { ticks: 110, press: ['Space@1'] })
  assert.deepEqual(still.logs, [{ tick: 110, text: 'missed, 1 of 3' }])
  const moved = simulate(game, { ticks: 110, press: ['Space@1'], hold: ['Right@2-40'] })
  assert.deepEqual(moved.logs, [{ tick: 98, text: 'caught, score 1' }])
  assert.deepEqual(moved.sounds, [{ tick: 98, name: 'coin', volume: 1, pitch: 1 }])
  assert.equal(moved.world.score.text, 'SCORE 1')
})
```

## Going further

[`AGENTS.md`](../AGENTS.md) covers the rest: groups, grids, and `spawn`, parts, `oneOf`, `listOf`, and `maybe`, text, turning, images and sprites, sounds, the mouse, `view.ts`, drivers, and every rule the engine checks. It ships in the package too, as `node_modules/threejam/AGENTS.md`. The [example games](examples.md) show each of these in a full game.
