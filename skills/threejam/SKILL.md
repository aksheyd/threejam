---
name: threejam
description: Builds 2D and 3D games with ThreeJam, using physics, joints, and ragdolls, and proves what those games do, with exact runs, state, and frames from its `threejam` CLI or MCP tools. Use when the user asks to make, change, test, or debug a ThreeJam game, or when a folder has a game.ts that calls defineGame from 'threejam'.
license: MIT
compatibility: Needs Node 22.18+ and ThreeJam from npm, installed in the project with npm install -D threejam, or run once without installing as npx threejam. shot needs Chrome or Chromium; check and sim run anywhere.
---

# Making games with ThreeJam

A ThreeJam game is a folder with a `game.ts`: entity data plus an `update` function, next to any images and sounds it uses. The engine owns the loop, time, input, and random numbers, so the same files, flags, and seed always give the same run. You build a game by editing files and proving what it does with `threejam`, not by watching a window.

## Setup

1. Get ThreeJam into the project, so `npx threejam` runs the copy installed there; anywhere else, `npx threejam` runs it once without installing it.
   - In a project, install it with `npm install -D threejam`.
   - With no project yet, start one: `npx threejam new my-game`, then run `npm install` in `my-game`. `new` writes a small playable game, its test, a `package.json`, and a `tsconfig.json`.

2. Read the manual in full before writing code: `node_modules/threejam/AGENTS.md` in the project, or `AGENTS.md` at the release this skill comes with, https://github.com/aksheyd/threejam/blob/v0.0.8/AGENTS.md. It covers entity fields, groups and grids, `oneOf`, images and sprites, 3D scenes, physics, joints, GLB models, `ctx` with its input, pointer, and sounds, `view.ts`, drivers, and testing. Start from the game `new` writes, or from the shape of a game in the repo's `games/` folder; Pong is the smallest, Asteroids uses images, sounds, the mouse, and `spawn`, Invaders draws its pixel art from text, and Racer's `view.ts` draws its 2D rules in 3D. For 3D, Skyhop is a platformer with an animated model, Ragdoll shows joints, Beacon is a first-person starter, and Outpost (`games/fps`) is a first-person shooter.

## Working loop

Run these from the project's root, with the game in `<dir>`.

1. Start a game with `npx threejam new <dir>`, which refuses a folder that has anything in it, or edit `<dir>/game.ts`, and `view.ts` for decoration only.
2. Run `npx threejam check <dir>` until it prints `ok: true`. It type-checks `game.ts` and `view.ts`, bundles the page to check their imports, checks the game's sprites and that the images entities name are in the folder or among its sprites, runs `start` and the first tick, then checks every image, sound, and GLB model file in the folder and fails on one it can't read or that isn't valid.
3. Prove each behavior with numbers from `npx threejam sim <dir> --ticks N`:
   - `--press Space@60` presses a key on one tick, and `--hold Left@30-90` holds it on a range of ticks. The mouse buttons are the keys `Mouse` and `MouseRight`, and `--pointer 0.5,-0.2@30` moves the pointer on tick 30, where it stays until the next move.
   - `--look 0.1,0@30` applies relative mouse movement on tick 30, to test first-person mouse-look.
   - `--driver bot.ts` picks the input each tick with code that reads the game, for input that has to react. It also gets the keys it held and the pointer from the tick before, so it can tap a key, and it can return `{ keys, pointer, pointerDelta }` to move the pointer.
   - The output lists the sounds the game played with their ticks, so a test can check that a hit made a sound.
   - `--until 'match.state=over'` or `--until 'ball.x>1.9'` stops on the first tick the condition holds, with `--ticks` as the limit, so you learn when something happens instead of guessing a tick. The output's `tick` and `reached` say where it stopped and whether the condition held. `sim` prints numbers rounded to 4 decimal places and `--until` compares exact ones, so stop on a moving number with `<` or `>`, or take its value from `--exact` output.
   - `--seeds 0-99` runs the same flags once for each of 100 seeds and ends with a summary: how many reached `--until`, how many failed, and the min, median, and max tick it held at. Check balance this way, like how often and how soon a player wins, instead of trusting one seed, and rerun a seed that stands out alone with `--seed N` to see its entities.
   - `--set paddle.w=1` or `--set 'bricks[*].points=5'` changes starting values for one run; `start` runs after them and can set a field again.
   - `--only ball,bricks --fields x,y --every 10` prints those entities and fields every 10 ticks. `ctx.print(...)` lines appear in `log`, and `--filter-output log` prints only them.
   - Pin the rules in `<dir>/game.test.ts` with `simulate` and `pick`, passing a driver as `simulate`'s `drive` option when needed, like the test `new` writes, and run it with `node --test <dir>/game.test.ts`.
4. Look at it: `npx threejam shot <dir> --at 1,120,600 --press Space@1 -o /tmp/<name>/frame.png` saves one PNG per tick from a single run, with the same input flags as `sim`. Open the PNGs.
5. To play it in a browser with a client that presses keys and steps frames, like the Playwright script of OpenAI's develop-web-game skill, give the client the address `npx threejam run <dir> --serve-only` prints, at a fixed port with `--port N`, or a file exported with `--seed N`. The page already answers `window.advanceTime(ms)` and `window.render_game_to_text()`, so don't add them to the game. Start the game with a step of the client's actions, like `space` or `left_mouse_button`, not with `--click-selector`: the client's first `advanceTime` call starts the run over without that click. The text is the tick and the entities as `sim --exact --format json` prints them, so check it against `sim` with the same seed and keys, the seed `run` prints or the one the file was exported with. Stop `run` when you're done.
6. Ask a person to play it with `npx threejam run <dir> --record <dir>/playtest.ts`, and to press Esc right where something feels off. Numbers and frames can't show whether it feels right. `run` saves their play as a driver file and prints the `sim` command that replays it exactly, with the seed and the number of ticks, so the last tick is where they stopped; the file's first line names them too, for when they ran it in their own terminal. Look at that moment with that `sim` command, and with `shot --at <ticks>` and the same `--driver` and `--seed`; once it's fixed, keep the playtest as a test: `import playtest from './playtest.ts'`, then `simulate(game, { ticks, seed, drive: playtest })`. Don't leave a `run` window open yourself.
7. To hand the game to someone, `npx threejam export <dir> -o <name>.html` writes one HTML file that plays it offline, images, sounds, and GLB models included. On a phone it shows a key below or beside the game for each keyboard key the game has read, once the game first reads it, so a game that waits for Space shows a Space key from the start. For a game jam that requires a widget script on every entry, like Vibe Jam, add its `https://` address with `--script`; without it, the file loads nothing from the network.

## Facts to plan with

- The screen shows x from -2 to 2 and y from -1.5 to 1.5; an entity's `x, y, z` is its center, `w, h, d` its size, and `angle` its turn counterclockwise in radians. The default camera and the HUD use these screen units.
- Entities with `text` are text, entities with `lens` are cameras, entities with `light` are lights, entities with `model` are GLB models, entities with `w`, `h`, `d`, `shape`, `color`, `opacity`, or `image` are shapes, and the rest are data. Declare every field you'll use with a starting value; each keeps the kind it starts with.
- Use `group(n, (i) => fields)` and `grid(rows, cols, ({ row, col }) => fields)` for many similar entities, and `oneOf([...])` for fields that take a fixed set of strings, including key names with `oneOf(KEYS, 'W')`.
- Entities can't be created or removed during a run, so declare a group of hidden members as a pool: `spawn(world.bullets, { x, y })` resets the first hidden one to its starting values, shows it, and returns it, and `visible = false` puts it back.
- Declare lists with `listOf(example)`, and values that start as `null` with `maybe(example)`, instead of `[]` and `null`, so what they hold is typed and checked.
- Give an entity `parts` when it's made of several shapes or text that move and turn together, like a pipe pair or a ship and its flame. A part's `x` and `y` are offsets from its entity, turned by its `angle`, and it hides with it.
- `image: 'rock.png'` draws a PNG, JPEG, WebP, GIF, or SVG file from the game's folder over a shape's `w` by `h`; a name the folder lacks is an error.
- To make pixel art without image tools, declare `sprites` in `defineGame`, like `sprites: { ship: { rows: ['..#..', '.###.', '#####'] } } satisfies Sprites`, and draw one with `image: 'ship'`, a name with no dot. In `rows`, `.` shows what's behind and every other character is a color from the sprite's `palette`, which defaults to a white `#` that `color` tints. Rows of different lengths, a character the palette lacks, more than 256 rows or pixels to a row, and sprites with more than 4,194,304 pixels in all, as in 64 sprites of 256 by 256, are errors. Assigning another sprite's name to `image` animates one.
- `update(world, ctx)` runs 60 times a second with `ctx.dt` of 1/60. Use `ctx.input` (keys, `Mouse`, and `ctx.input.pointer`), `ctx.random()`, `ctx.print()`, `ctx.play('explode')` for a built-in sound or a sound file in the folder, with a `pitch` from 1/16 to 16 if you give one, and `ctx.tick`, all read-only; the clock, `Math.random()`, `crypto`, timers, and `async` are errors, even through a function kept at a file's top level or taken from `Date.prototype`, and text and dates format as in `en-US` and UTC whatever the machine's settings. Only `start` and `update` change the world, and in a page game code sees none of the page, as in `sim`.
- Shuffle with Fisher–Yates on `ctx.random()`, as in `for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(ctx.random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]] }`, never with `sort(() => ctx.random() - 0.5)`, whose order differs between browsers, and keep promises out of game code, since their callbacks run after the tick, when the world refuses their writes.
- Text uses a 5x7 pixel font with capitals, digits, and a little punctuation; `size` is the letter height.
- Keep all changing state on entities, never in variables at the top of `game.ts`.
- `check`, `sim`, `shot`, and `export` run the game (and any `--driver`) in a sandbox with no files, processes, or network: a game can `import` only `threejam` and files next to it, the clock and `Math.random()` are errors, a run that passes `--timeout` seconds (default 30) stops with a `TIMEOUT` error, so an endless loop fails instead of hanging, and one whose heap grows past 1 GB fails with `GAME_ERROR`.
- For MCP clients, `npx threejam mcp add` registers `new`, `check`, `sim`, `shot`, and `export` as tools; each call reads the game from disk.

## 3D games and physics

In the world, x points right, y points up, and z points toward the viewer. An unturned camera looks along negative z. Angles are in radians: `angle` turns about z, `pitch` about x, and `yaw` about y. For a 2D game, use `camera: { lens: 'orthographic' }` and keep shapes at `z: 0`.

This game drops a crate onto a floor and hangs a pendulum from the world:

```ts
import { defineGame, look, type Entities } from 'threejam'

const entities = {
  camera: { lens: 'perspective', fov: 1, x: 0, y: 3, z: 6 },
  sun: { light: 'sun', pitch: -0.9, yaw: -0.5, power: 0.9, range: 12 },
  sky: { light: 'ambient', power: 0.5 },
  floor: { y: -0.25, w: 8, h: 0.5, d: 8, shape: 'box', color: '#5d6b82', rigidbody: 'static', collider: 'box' },
  crate: { x: -1, y: 2, angle: 0.4, w: 0.8, h: 0.8, d: 0.8, shape: 'box', color: '#c88b4a', rigidbody: 'dynamic', collider: 'box', mass: 1, friction: 0.7 },
  pendulum: { x: 1.6, y: 1.5, w: 0.4, h: 0.4, d: 0.4, shape: 'sphere', color: '#3d7bd9', rigidbody: 'dynamic', collider: 'sphere' },
  goal: { x: 0, y: 0.5, z: -2, w: 1, h: 1, d: 1, shape: 'box', color: '#3cb371', opacity: 0.5, collider: 'box', trigger: true },
  label: { y: 1.2, text: 'SPACE TO PUSH', hud: true },
} satisfies Entities

export default defineGame({
  title: 'Physics',
  entities,
  joints: {
    swing: { kind: 'distance', a: 'pendulum', anchorA: { x: 0, y: 0, z: 0 }, anchorB: { x: 1, y: 2.5, z: 0 } },
  },
  start(world) {
    look(world.camera, { x: 0, y: 0.8, z: 0 })
  },
  update(world, ctx) {
    if (ctx.input.pressed('Space')) {
      const c = world.crate
      ctx.applyImpulse(c, { x: 2, y: 0, z: 0 }, { x: c.x, y: c.y + 0.4, z: c.z })
    }
    for (const t of ctx.triggers) {
      if (t.phase === 'enter' && t.trigger === 'goal') ctx.play('coin')
    }
  },
})
```

- **Scene:** Solid shapes are `box`, `sphere`, `cylinder`, and `cone`. Lights are `ambient`, `sun`, `point`, and `spot`; declaring any light replaces the default lighting. Set `roughness`, `metalness`, `emissive`, `castShadow`, and `receiveShadow` on solids, and `fog` on the game. Put text and controls on the screen with `hud: true`.
- **Cameras:** Import `look`, `forward`, `ray`, and `worldToScreen` from `'threejam'`. `look(camera, target)` aims an entity at another entity or a point, and `forward(entity)` gives the direction it faces.
- **Physics:** Set `rigidbody` to `'dynamic'`, `'kinematic'`, or `'static'`, and `collider` to `'box'`, `'sphere'`, `'capsule'`, `'cylinder'`, or `'none'`. The engine moves dynamic bodies after each `update`; don't also add their velocity to their position yourself. Game-wide `gravity` defaults to -9.81. Bodies take `mass`, `bounce`, `friction`, `linearDrag`, `angularDrag`, `gravityScale`, `colliderSize`, `colliderOffset`, and collision `layer` and `mask`.
- **Rotation:** Collisions make dynamic bodies tumble and roll. Use `lockRotation: true` for a character that should stay upright, or `lockRotationX`, `lockRotationY`, and `lockRotationZ` to lock pitch, yaw, and angle. `ctx.applyForce(entity, force, at?)` and `ctx.applyImpulse(entity, impulse, at?)` also turn the body when `at` is a world point away from its center; `ctx.applyTorque(entity, torque)` applies torque for one tick.
- **Events and queries:** Read `grounded` and `groundedOn`, `ctx.contacts` (`phase` of `'enter'`, `'stay'`, or `'exit'`, with `a` and `b`), and `ctx.triggers` (`phase`, `trigger`, and `other`). A collider with `trigger: true` reports overlaps without blocking. Find things with `ctx.raycast(origin, direction)`, `ctx.raycastAll`, `ctx.overlap`, and `ctx.sweep`; move a character along walls with `ctx.moveAndSlide(entity, displacement)`; find what is under the pointer with `ctx.pick()`. Its `distance` runs along the camera's `ray`, and is negative for an orthographic hit behind the camera.
- **Joints:** Declare `joints` in `defineGame`. Each joint connects entity `a` to entity `b`, or to the world when `b` is omitted; name group members like `'bodies[0]'`. `anchor` is the shared world point at the start, or `anchorA` and `anchorB` are offsets in each body's frame.
  - `'fixed'` keeps the relative position and rotation.
  - `'hinge'` turns about `axis`, with optional `limit: [min, max]` and `motor: { speed, maxTorque }`.
  - `'ball'` allows turning, with optional `swing` and `twist` limits about `axis`.
  - `'distance'` keeps the anchors `length` apart, or between `min` and `max`; `stiffness` below 1 makes it a spring.
  - Linked bodies don't collide with each other unless `collide: true`. Keep the masses of linked bodies within about 10 to 1. The rest pose is taken when `start` ends. At runtime, set `ctx.joints[name].enabled`, and call `ctx.joints[name].relink()` after moving the bodies to take their current poses as the new rest pose.
- **Ragdolls:** Make each body part a separate dynamic entity and connect neighboring parts with `'ball'` joints for the spine, neck, shoulders, and hips, and `'hinge'` joints with limits for elbows and knees, as in `games/ragdoll`. To turn a living character into a ragdoll, declare a hidden pool of limb bodies with their joints disabled, as in `games/fps`: on death, hide the character, place and show the limbs, call `relink()` on each joint and enable it, then apply an impulse in the direction of the hit. Reset the limbs' positions, rotations, and velocities when reusing or restarting them.
- **Models:** Put a self-contained `.glb` file next to `game.ts` and declare `{ model: 'hero.glb', animation: 'idle' }`. For a model, `w`, `h`, and `d` are scales. `ctx.modelInfo('hero.glb')` gives its animation clips, durations, and bounds. Set `animSpeed` and `animLoop`, or set `animTime` to choose a time. A model collider without `colliderSize` surrounds the model's bounds. Models can include skeletal animation, morph targets, and embedded textures; external files referenced by a model are refused.
- **First-person controls:** Set `pointerLock: true` on the game and read `ctx.input.pointerDelta` (`+x` right, `+y` up). Subtract its x from the player's `yaw` and add its y to the camera's `pitch`, clamping the pitch. Keep the camera at the player's eye height. See `games/beacon` and `games/fps`.
- **Sound:** Pass a world position as `at` to `ctx.play`, like `ctx.play('hit', { at: { x: 0, y: 1, z: -2 } })`, for positional sound.
- **Testing 3D:** Simulate enough ticks for bodies to land, and check positions, rotations, and `grounded`. For a ragdoll, check that its parts stay near each other and that every value remains finite. Call `defineGame` directly from the game's file so `simulate(game)` loads that folder's models, or pass `folder` or `models`.
- **Migrating a 2D game:** `z`, `yaw`, `pitch`, `d`, `lens`, `light`, and `hud` are engine fields; rename custom fields that use those names.

## Conventions

- Wait for the player's first key press before the action starts, and offer a restart after a win or game over.
- Put decoration that never affects play in `view.ts`, and keep everything collisions depend on in `game.ts`.
