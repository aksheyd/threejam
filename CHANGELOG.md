# Changelog

Every release of [`threejam`](https://www.npmjs.com/package/threejam), newest first. Until 1.0, a release can break a game or a script that worked with the one before, and each one that does says how under Breaking changes.

## Unreleased

### Breaking changes

- GLB animations with no keyframes, times that aren't a list of single numbers, or output values that don't match their keyframes are refused by every command. Previously sim accepted them, and the browser page failed or stopped responding.
- `ctx.pick()` with an orthographic camera returns the distance from the camera's plane, as it does with a perspective camera. The distance is negative for a hit behind the camera. Previously it included the search distance behind the camera, which depended on `maxDistance`.
- The CLI refuses extra positional arguments, and MCP tools refuse arguments they don't have, with `USAGE` before running the command. Remove the extra arguments, and repeat a flag for each of several values, like `--press Space@1 --press W@1`.
- Plain arrays in game state refuse holes and extra properties, as typed lists do. Fill a sparse grid with `null`, or use an object, and keep extra data in separate fields.
- Games and drivers import ThreeJam only as `threejam`. Replace imports of the engine's files by path with `threejam`, and keep each game and driver entry file inside its own folder, including when the entry is a symbolic link.
- GLB models with malformed node transforms, cycles, nodes with more than one parent, mismatched mesh attributes, or invalid primitive modes are refused. sim, run, shot, and export refuse a game folder that holds any broken GLB, as `check` does; fix or remove the unused model.
- A reconstructed library game whose callbacks are used by games in different folders with different files needs `{ folder }`, or `{ models }` and `{ assets }`, when it uses an image, sound file, or model.
- Physics queries refuse masks outside the 32-bit range, ignored entries that are neither entities, names, `null`, nor `undefined`, and angles that are not finite. A move, impulse, or physics step whose result isn't finite fails.
- Rays that start inside a cylinder or capsule hit it at distance 0, as they do other shapes. Ignore that entity in the query to hit what is behind it.
- Moving platforms carry riders only along axes the rider doesn't lock.
- Long sweeps and slides hit thin obstacles that sampling could miss, so a moving body may stop where it previously passed through.
- Two entities or parts can't have the same name. Rename one of them.
- Text refuses characters outside the pixel font, such as `ſ`, that uppercase to one of its letters. Use the letters of the font.
- `SharedArrayBuffer` is `undefined` in sim, as it is in a normal browser page.

### Added

- `benchmark` measures startup, simulation throughput, screenshots, memory, and parallel runs of built-in 2D and 3D games.

### Changed

- Sandboxed simulations start faster by reusing the bundled engine and reading source maps only when reporting errors.

- Games read and write entity fields faster, with the same validation.

- Rigid body physics and joints run faster by reusing temporary values and comparing body properties directly.

- Physics for many bodies with locked rotation finds collisions faster by keeping a spatial grid as bodies move.

- `run` and exported pages keep the latest 10,000 sounds once `window.engine.sounds()` would hold more than 11,000, so a page that plays for a long time doesn't keep growing. `sim` and `shot` still keep every sound.

- Exported games leave out live reload and playtest recording, and leave out the model renderer when the game has no GLB models.

### Fixed

- When an MCP server is killed, cleanup removes only the screenshot folders that server created, including temporary folders left if it was killed during cleanup.
- Trimming the sounds a page keeps no longer calls array methods that a game replaced.
- `Math.hypot` rejects BigInt values as the platform does, and `pick()` recognizes parts by their naming in copied state.
- A missing entry in an array of parts gives an error naming that part, and the portable `Math.hypot` reports the same function length as the platform's.

- Perspective cameras give a direction and a projection at very small zoom and very small distances.

- Rays and orthographic picking with a very long reach keep the correct hit point and normal, and rays hit very small curved shapes correctly.

- Rays with a very long reach no longer report a hit on a cylinder they miss, and rays hit very large spheres, capsules, and cylinders correctly.

- Extremely long sweeps report a finite distance to what they hit, and slides stop the requested distance before it.

- Printing a circular object with no prototype, or assigning one to an entity, gives the usual text or game error.

- `--only` and `pick()` select an entity's own parts, even when entity names contain `.parts`.

- `look` faces targets that are extremely far away or extremely close.

- An MCP server that its client kills during a screenshot removes the screenshot's temporary folders on Linux, macOS, and Windows, even when the client hasn't closed the server's input.
- Very heavy bodies are pushed out of the objects they overlap, and joints hold them as they hold lighter bodies.
- `Math.hypot` gives the same result in every browser during `start`, `update`, and drivers.
- On macOS, `run` opens its window without accessing the user's keychain, so the window loads when the home folder has no keychain.

- On Linux, `shot` and `run` start Chrome with `/tmp` when `TMPDIR` is too long for Chrome's socket.
- Browser pages play sound files requested before those files finished decoding.

- On Windows, stopping a screenshot no longer prints a `taskkill` error when a browser process has already ended.
- A mouse button and a finger on the screen hold `Mouse` independently, and `engine.reset()` drops a tap that was released before the reset while keeping keys that are still held.
- Pressing Esc again after ending a run shows one notice and ends the session once.
- A watched page reports a deleted `game.ts` once.
- Skinned GLB points and lines are drawn and follow their bones; a custom view finds them as `THREE.Points` and `THREE.Line` objects.
- Models on the HUD show their own colors and textures without lighting, as solid shapes on the HUD do.
- `THREEJAM_METRICS` refuses to replace a game's files or another output of the same command, including when `benchmark` refuses a shared output file.
- `new` recognizes a project whose `package.json` starts with a UTF-8 byte order mark, as Windows editors can write.
- An unreadable game folder fails with `IO_ERROR` and `permission denied`, and an unreadable exported asset gives the same reason as `check`.

- A rigid distance joint of length zero keeps its two anchors together in every direction.
- Text wider than the largest texture the browser takes is drawn whole, and the browser resizes the canvas when only the device pixel ratio changes.
- `engine.reset()` in the browser refuses scripted input given without `ticks`, keeps the previous session when the new one's `start` fails, and starts each session without the globals an earlier session defined.
- Resetting a game in the browser stops the sounds that were already playing.
- Individual MCP simulations and screenshots share the concurrency limit of simulations with several seeds, and wait their turn when it is full.
- export and shot replace output files in one step, so another process reads either the previous file or the complete new one. Symbolic links still lead to the file that is written.
- Cancelling an MCP call closes that call's screenshot browser and stops its type check, while other calls continue.
- check, sim, shot, run, and export refuse asynchronous `start` and `update` callbacks in the sandbox, as the browser does.
- GLB points, lines, line loops, and line strips without skinning are drawn as points and lines; a custom view finds them as `THREE.Points` and `THREE.Line` objects.
- run stops a rebuild after a save that runs past its time limit, shows why, and follows the next save.
- On Linux and macOS, sim stops a game whose sandbox uses more than 2 GB of memory, counting typed arrays and other buffers periodically as the game runs, including short runs and buffers the game never writes to. On Node 22, the sandbox may miss memory added by resizing an `ArrayBuffer` if the game never writes to that memory.
- The first key or touch plays the sound it starts, each sound file plays as soon as it loads, and reloading a recorded page starts its recording over.
- run saves a whole playtest when the page quits during resets, and reloads the page when an unreadable image or sound becomes readable again.
- Breakout's ball bounces off the face of a brick it reaches near a corner, and an animation whose time grows past any finite number stops with an error.
- An MCP client that cancels a call stops that call's simulations, including its seeds.
- A cancelled or stopped export or screenshot writes no file, and a screenshot removes Chrome's folders even when closing its page fails.
- shot drops open-ended `--hold` and `--look` spans that start after the captured tick, as it does other input after that tick.
- check reports type errors in paths that hold a carriage return or a line separator, and sim keeps large fractional numbers.
- new removes a file it could only partly write and finds the project behind a linked folder, run saves a playtest to a file with a long name, and skills add prints only structured data when asked for it.
- Custom fields and nested data keep names such as `toString` and `__proto__`, and typed lists refuse holes.
- A perspective camera needs a positive `near` whatever order its fields are set in, and a refused change of model leaves the previous model in place.
- Entities and their nested data refuse changes to their prototype and attempts to make them non-extensible.
- A failed spawn leaves the entity and its parts as they were, and two entities can't have the same name.
- Each session keeps its own changes to built-in functions, the engine copies game data independently of those changes, and dates refuse objects that turn into strings that depend on the time zone.
- Library sessions refuse invalid game settings, as sim does.
- Raycasts take directions of any length but zero, and physics queries refuse angles that are not finite.
- Physics changes only the entities of its own world, and only during `start` and `update`; a move that would leave an entity at an infinite position fails and leaves it where it was.
- Long sweeps and slides hit thin obstacles, and a shape that overlaps another can move away from it.
- An impulse that would make a velocity infinite fails and leaves the body as it was, and deleting an item from a typed list fails instead of leaving a gap.
- Bodies wake when their support moves and a joint is relinked, joint anchors stay fixed to their entities when collider offsets change, and slow hinge motors keep turning.
- Rays that start inside a cylinder or capsule hit it at distance 0, as they do other shapes, and physics queries refuse invalid masks, ignored entities, and sliding options; queries still take signed 32-bit masks such as `-1` and skip `null` or `undefined` entries in `ignore`.
- GLB models draw their vertex colors, and changing a model's opacity keeps the transparency of its materials.
- GLB models without declared position bounds get bounds from their positions, and sparse animation times give the animation its full length.
- GLB models whose nodes form a cycle or have more than one parent are refused.
- Model bounds include initial morph weights, and switching an entity's model frees the materials and animation of the model it had.
- Exported pages run games whose code holds `<!--` followed by `<script`.
- sim, run, shot, and export refuse a broken GLB in the game folder, as `check` does.
- Errors keep their phase when a game throws a value with no text or an error with a malformed stack, and long error messages are printed without a long pause.
- Games and drivers import ThreeJam only as `threejam`, as documented, and each entry file must be in its own folder.
- run shows view.ts when it is added while the game runs and stops using it when it is removed.
- Errors in games whose folder is under node_modules name the line that failed.
- The page keeps a key held while any key or touch button for it is held, follows the first finger on the canvas, and clears on-screen buttons when the window loses focus.
- The page starts without sound when audio can't start, a reset with invalid input keeps the current session, and resetting a recorded game no longer saves the session before the reset.
- sim prints large whole numbers as they are, and `--fields` refuses a name that no printed entity has.
- Moving platforms carry riders only along unlocked axes, respawned bodies drop forces queued before they respawned, and physics stops with an error when its result isn't finite.
- Saving over a file keeps its permissions, run refuses to record into the game's game.ts or view.ts, and export reports an unreadable image as IO_ERROR.
- new writes only new files and removes the ones it wrote if it fails, and makes a standalone project under an unrelated folder whose package.json is named threejam.
- shot removes every temporary folder its Chrome made on Linux, even when Chrome is stopped.
- Plain arrays refuse holes, as typed lists do, and text refuses characters outside the pixel font that uppercase to one of its letters.
- A reconstructed library game whose callbacks are used in different folders reads the same files as before when those folders hold the same assets, and otherwise fails only when it uses an image, sound file, or model, unless the caller passes a folder or the files.
- GLB models with malformed node transforms or mesh attributes are refused, and triangle strips and fans are drawn as the triangles they describe.
- sim gives games the same globals as a page does, and a page discards printed lines, which only sim returns.

## [0.0.8](https://github.com/aksheyd/threejam/compare/v0.0.7...v0.0.8) - 2026-12-26

ThreeJam is now an engine for 2D and 3D games, with deterministic 3D physics, joints, ragdolls, animated GLB models, and first-person controls. Outpost, Ragdoll, and Beacon are new 3D games, and Skyhop now uses the engine's physics. From [#60](https://github.com/aksheyd/threejam/pull/60).

### Breaking changes

- Dynamic bodies that don't `lockRotation` now tumble, roll, and sleep, so games that relied on them keeping their rotation see them turn. Bodies with `lockRotation` move as before when no other body turns and the world has no joints or cylinder and capsule pairs.
- Cylinder and capsule colliders now meet boxes, cylinders, and capsules at their exact surfaces, which can change contacts on rotated edges.
- A model collider with no `colliderSize` now surrounds the model's bounds instead of centering on the model's origin.
- In Node, `simulate` and `Session` now read the models and assets in the folder of the file that called `defineGame`, so a model, image, or sound the folder lacks fails as it does in `sim`.
- `z`, `yaw`, `pitch`, `d`, `lens`, `light`, and `hud` are now engine fields. Rename any custom fields with those names. `fov` and `zoom` are reserved only on cameras, `power` and `range` only on lights. Games without a camera keep the default orthographic view.
- In `view.ts`, `camera` can now be perspective or orthographic, and an entity mesh's material can be standard or basic. Narrow the type before using properties specific to one kind. Meshes now sit at their actual z positions; use `renderOrder` for layering flat meshes and `hud` for screen overlays.

### Added

- A 3D world with perspective and orthographic cameras, boxes, spheres, cylinders, cones, lights (including spot lights), fog, PBR material fields, shadows, and a HUD, all declared in `game.ts`. `look`, `forward`, `ray`, and `worldToScreen` handle aiming, camera rays, and screen projection.
- Opt-in deterministic 3D rigid body physics (`rigidbody`, `collider` for box, sphere, capsule, and cylinder, `trigger`, `mass`, `bounce`, `friction`, drag, axis locks, and collision layers), contact and trigger events, and overlap, sweep, slide, raycast, and screen-point `ctx.pick` queries.
- Joints (`fixed`, `hinge`, `ball`, and `distance`) declared in `joints`, with `ctx.joints` to enable them, drive hinge motors, read their angles, and `relink()`. `ctx.applyTorque`, and an optional world point `at` for `applyForce` and `applyImpulse`.
- [Outpost](games/fps), a first-person shooter with three weapons, three waves of enemies, pickups, and enemies that become ragdolls.
- [Ragdoll](games/ragdoll), a 3D playground with a jointed ragdoll, a tumbling crate, and a GLB prop.
- GLB models now draw normal, metallic-roughness, emissive, and occlusion maps, texture samplers and a second UV set, CUBICSPLINE animation, morph targets and their weights, and sparse accessors, and skinned meshes follow their bones by index.
- Self-contained GLB (glTF 2.0 binary) models with deterministic engine-driven node and skeletal animations, sandboxed without external URIs, validated by `check`, and supported in `sim`, `shot`, `run`, and `export`.
- First-person mouse-look controls (`pointerLock: true`, `ctx.input.pointerDelta`, `--look`, and driver support) recorded by `run --record` and replayed identically in `sim`, `shot`, and drivers.
- [Skyhop](games/skyhop) rewritten on engine physics with an animated GLB character, and a new first-person 3D starter game, [Beacon](games/beacon). Existing 2D examples keep their exact appearance.

## [0.0.7](https://github.com/aksheyd/threejam/compare/v0.0.6...v0.0.7) - 2026-10-08

`check` reads the start of every image and sound file in a game's folder and fails on one the page couldn't use, `run --port` and `--host` serve the page where you choose, and command lines that incur refused with its own codes, and MCP calls the MCP SDK refused with none, fail as `USAGE`, in ThreeJam's words. A sound's `pitch` must now be from 1/16 to 16. `run`, `shot`, `check`, `sim`, and the MCP server stop cleanly in more cases, and a file that never ends, like a FIFO, can't hold a command for good. From [#33](https://github.com/aksheyd/threejam/pull/33) through [#57](https://github.com/aksheyd/threejam/pull/57).

### Breaking changes

- `ctx.play` takes a `pitch` from 1/16 to 16, four octaves down to four up, and any other pitch is an error at the call, as a `volume` outside 0 to 1 is, in `sim`, `check`, and the page alike. So a game whose pitch grows past 16 now stops at that call. Before, any finite pitch above 0 passed `sim` and `check`, but one far outside that range, like `1e40` or `1e-50`, made the page's Web Audio throw, which stopped the game in the browser.

### Added

- `run --port N` serves the page at the port you name, and `run --host ADDRESS` on another IP address of the machine, like `0.0.0.0`, so the page opens from another machine or from the host of a Docker container. `run` warns when other machines can reach the page, and it still answers only its own page, with the session's token.

### Fixed

- A misspelled command, a subcommand or shell that `mcp`, `skills`, or `completions` lacks, a flag before the command, and a bad value for `--format`, `--token-limit`, or `--token-offset` fail with `USAGE` and one line in ThreeJam's words, like `threejam has no command "siim"; did you mean sim? Its commands are new, check, sim, shot, run, export, mcp, skills, and completions`. Before, incur printed them itself, with the code `COMMAND_NOT_FOUND`, `UNKNOWN`, or `INVALID_SHELL`, and for a command, with a block of suggested commands.
- Over MCP, a call whose arguments don't fit the tool's schema fails with text that starts with its code, like every other failed call: `USAGE: ticks: expected a whole number from 0 up, got 1.5`. Before, it was the MCP SDK's `Input validation error: Invalid arguments for tool sim: ...`, with no code.
- A `game.ts`, `view.ts`, or `--driver` that links to a file outside its folder, and a game or driver inside ThreeJam's own files, fail with `BUILD_ERROR`, as an import from outside the folder does. Before, they failed with `USAGE`.
- On a terminal, `mcp add` refusing a word it doesn't take prints one `Error (USAGE): ...` line, as other failures do there. Before, it printed `code` and `message` lines.
- `--help` names the value of a number flag, like `--ticks`, `<number>`, as the manifest does. Before, it said `<value>`.
- Once an MCP server gets Ctrl-C, SIGTERM, or a closed terminal's SIGHUP, or begins to exit after its stdin closed, it answers nothing and starts no call while the shots it stopped clean up, as no shot did. Before, a call that ended then still answered, and one that came then ran, so `new` could still write its files, and the MCP SDK still answered what it answers before ThreeJam runs, like a call whose arguments don't fit the tool's schema, or a request for the list of tools.
- A run with `--every` that runs out of memory says the snapshots `--every` keeps count toward that, and to keep fewer with `--only`, a larger `--every`, or `--until`. Before, it said only to look for a list or a loop that keeps growing.
- `mcp add` registers the server with the Node that ran it, by its absolute path, or by a name on the PATH that leads to that Node, like Homebrew's `/opt/homebrew/bin/node`, which an upgrade keeps. Before, it registered a bare `node`, which an agent finds on its own PATH, where it can be an older Node that can't run a clone's TypeScript, or none, as for an app started from a desktop.
- A sound file the page can't load or decode no longer silences the game's other sound files: each loads on its own, and the browser's console names each one that fails. Before, one bad file left every sound file silent, and the console named only the first that failed.
- `check` reads the start of every image and sound file in the game's folder, which the page loads: it fails with `IO_ERROR` on one it can't read, and with `GAME_ERROR`, naming each, on one that's empty or doesn't start like an image or a sound of a type the page takes, like a Git LFS pointer saved as `logo.png`. Before, `check` passed such a file, and only the page found it couldn't draw or play it.
- Esc quits `run` even when it comes while the page reloads after a save, before the page has run its script. Before, the page missed it, and the session went on.
- On Node 22 and 24, `run` exits when it stops, even when the page's request to follow saves reaches it afterwards, on a connection the browser had opened ahead of it. Before, `run` printed `Stopped.` and went on running.
- `run --record` exits when Ctrl-C, SIGTERM, or a closed terminal stops it while its page is sending part of the playtest. Before, if the page's next request came on that part's connection, `run` printed `Stopped.` and went on running.
- When something other than Esc stops `run --record` while its page is sending part of the playtest, `run` waits up to a second for that part, so the playtest has it. Before, `run` could save the playtest without it, and a part whose body stopped halfway kept `run` running.
- `shot` works when `DISPLAY` names a display that's gone or that refuses it, as over SSH or in a container. Before, its headless Chrome tried that display, and `shot` failed with `GAME_ERROR`, saying it couldn't create a WebGL context.
- esbuild's service ends with the command that started it when `run` crashes, or when a command exits partway through bundling a game. Before, it could stay, polling the game's folder and keeping the command's stderr open until the next save, or print "fatal error: all goroutines are asleep - deadlock!" after the command had exited.
- On macOS and Linux, when Chrome itself crashes during `shot`, `shot` kills the processes Chrome started before it removes Chrome's profile. Before, it waited up to 10 s for them to exit on their own, and on a busy machine, where they could take longer, it then removed the profile while they could still write to it.
- `check` works when the temporary folder is a relative path, like `TMPDIR=tmp`. Before, unless it ran in ThreeJam's own folder, it failed with `TYPE_ERROR`, saying the `tsconfig.json` its type check writes in the temporary folder didn't exist.
- `check`, or an MCP server, killed with SIGKILL partway through a type check removes the folder the type check reads, on macOS and Linux. Before, a `threejam-check-*` folder stayed in the temporary folder.
- When Chrome exits as soon as it starts, `shot`'s error says how it ended, like `(exit code 127)` or `(signal SIGABRT)`, and so does `run`'s warning when a `TMPDIR` too long for Chrome's socket is why. Before, they said only that it exited, and Chrome's own output, which can say why, goes nowhere.
- Each bundle of a game has a time limit, the longer of 30 s and `--timeout`, past which it fails with `TIMEOUT`, so a file it reads that never ends, like a FIFO, no longer holds `sim`, `shot`, `export`, the bundle `check` makes of the page, or `run` as it starts, for good. That's any file esbuild reads: an import, the `game.ts` or `view.ts`, or a `package.json`, `tsconfig.json`, or `jsconfig.json` in a folder it resolves through. Before, they waited on such a file for good, past `--timeout`.
- `run` stops on Esc, Ctrl-C, SIGTERM, or a closed window even while the bundle it makes after a save waits on a file that never ends, like a FIFO the save brought in. Before, it waited on that bundle for good, and only SIGKILL ended it.
- A `package.json` that never ends, like a FIFO, in a game's folder or a folder above it no longer holds `check` or `new` for good: `check` fails with `TIMEOUT` at its type check's time limit, since TypeScript waits on that file, and `new` passes over it. Before, both waited on it for good, past `--timeout`.

## [0.0.6](https://github.com/aksheyd/threejam/compare/v0.0.5...v0.0.6) - 2026-10-08

The README, and so the npm page, gives the skill's install line and a skills.sh badge on its first screen, and the skill sends agents to the manual of the release it comes with. `shot` no longer leaves Chrome's profile folder behind when Chrome exits as it starts on a busy machine. From [#27](https://github.com/aksheyd/threejam/pull/27) through [#31](https://github.com/aksheyd/threejam/pull/31).

### Docs

- The README's first screen and Quick start give the skill's install line, `npx skills add aksheyd/threejam`, which takes the skill from `main`. Quick start's note gives the tag command as the way to pin a release, and the others that name a GitHub address still name the latest release's tag.
- The README's first example names the command that writes its game of catch, `npx threejam new games/catch`, since the repo has no `games/catch`.
- The skill sends agents to the manual of the release it comes with, `AGENTS.md` at the `v0.0.6` tag on GitHub, instead of main's, which can describe changes no release has yet.

### Fixed

- On macOS and Linux, when Chrome exits as it starts, `shot` kills the processes Chrome started before it removes Chrome's profile. Before, on a busy machine, one that was still starting could make the profile's folder again after `shot` removed it, and the folder stayed in the temporary folder.

## [0.0.5](https://github.com/aksheyd/threejam/compare/v0.0.4...v0.0.5) - 2026-10-07

Games play on phones and in a gallery in the browser, and a game can draw pixel art written as text, or its whole world in 3D. `sim --seeds` checks a game's balance over many seeds, `run --record` turns a playtest into a driver that `sim` replays, and `run`, `shot`, `check`, and the MCP server leave less behind when they're stopped or killed. From [#4](https://github.com/aksheyd/threejam/pull/4) through [#25](https://github.com/aksheyd/threejam/pull/25).

### Breaking changes

- Game code may grow its heap to 1 GB, the same on every machine, in `check`, `sim`, and the runs behind `shot`, `run`, and `export`, and past that it fails with `GAME_ERROR`, saying the game ran out of memory. Before, the limit followed the machine's memory, about 4 GB on a machine with 16 GB or more, so a game that kept more than 1 GB could pass on one machine and fail on another. The example games need less than 8 MB to play for 10 minutes.

### Phones and the gallery

- The example games play in the browser at https://aksheyd.github.io/threejam/, each with a frame `shot` draws, on a page that links ThreeJam's docs, and the README and the guides link to them.
- Exported games and `run`'s page lay out at a phone's own width, so the page's messages are readable and the game draws only the pixels the screen has. Before, a phone laid the page out 980 pixels wide and shrank it.
- On a touch screen, `run`'s page and exported games show a key beside or below the game, never on it, for each keyboard key the game reads, so a keyboard game plays on a phone. A finger on a key holds it as the keyboard would, so a playtest records it and `sim` replays it. A `Session` lists the keys game code has read as `keysRead`.
- `export --script URL` adds a script for the page to load from the network, like the widget a game jam requires on every entry. It takes only `https://` addresses and repeats for more, and without it, an exported file still loads nothing from the network.

### Balance, playtests, and outside tools

- `sim --seeds 0-99` runs the same flags once for each seed and prints a row for each: the tick it stopped at and whether `--until` held, or the error of a seed whose game failed. A summary gives how many seeds reached the condition, how many failed, and the min, median, and max tick it held at. Each row is the run `sim --seed N` gives, and seeds run side by side, sharing one pool per process. The `sim` MCP tool takes `seeds` too.
- `run --record FILE` records a playtest, the keys and pointer of every tick a person plays. When `run` stops, it saves them as a driver that `sim`, `shot`, and `simulate` replay exactly, and prints the `sim` command that does. It never replaces a file it didn't record, and never writes through a link.
- `run`'s page and exported games answer `window.advanceTime(ms)` and `window.render_game_to_text()`, the hooks OpenAI's `develop-web-game` skill has a game add, so its Playwright client can play and read a ThreeJam game with nothing added to it.

### Pixel art and 3D

- A game can draw pixel art written as text. `sprites` in `defineGame` gives each sprite `rows` of characters, where `.` shows what's behind and every other character is a color from the sprite's `palette`, and `image` names a sprite as it names a file. `check`, `sim`, and the page refuse a sprite with rows of different lengths, a character its palette lacks, no rows, or more than 256 rows or pixels to a row, and a game whose sprites have more than 4,194,304 pixels in all. A sprite draws as a PNG of its pixels would, and Invaders now draws its art this way.
- A new example game, Racer, keeps 2D rules but draws them in 3D, with a perspective camera, lights, and shadows, so `sim` stays exact and `shot` frames repeat as for any game. `AGENTS.md` says how a `view.ts` draws its game in 3D with the `renderer` and the `camera` that `init` and `draw` receive.

### Docs

- The package ships the agent skill, as `node_modules/threejam/skills/threejam/SKILL.md`, and the docs' `npx skills add` installs it from the latest release's tag instead of from `main`, so the skill describes the version npm installs.
- The `AGENTS.md` the package ships leaves out working on ThreeJam itself, which moves to `CONTRIBUTING.md` in the repo.
- `AGENTS.md` says keys are places on the keyboard, so W, A, S, and D are the keys marked Z, Q, S, and D on a French AZERTY keyboard. With the commands guide, it names `run --serve-only`, which serves the page without opening a window, and `--out`, the long form of `-o`.

### Fixed

- `sim --every` keeps only the entities `--only` names in each snapshot, as it takes it, so a long run holds no more than it prints. Before, a 10-minute run of Snake with `--every 1 --only game` grew to 2 GB to print 31 MB. A wrong `--only` with `--every` now fails at tick 0, and `simulate` takes `only` too.
- `run` reloads the page only when a file is saved. Before, it could reload once by itself just after it started, restarting a game a player had just begun.
- `run` keeps serving after a save that doesn't build, and its page says why until a save that builds reloads the game. Esc quits `run` from a page that says why the game didn't load.
- `run` and `shot` keep the page in memory, so they leave no folder of it in the temporary folder, even when they're killed. They also refuse a game that imports a CSS file, as `check` and `export` already did.
- `run`'s page ends on the newest save, even one that builds while the page is still reloading for the save before.
- An image or sound that `run` or `shot` can't read gets an error the page reports, and `run` goes on serving. When the page keeps failing to build the same way, `run` prints the failure once, rather than several times a second.
- On a touch screen, a finger dragged on the game moves the pointer until it lifts, and the page lets go of `Mouse` when the browser takes a touch over to pan the page.
- A mouse button pressed or let go while another is held now presses or lets go of its key, so in Asteroids the right button thrusts while the left aims and fires.
- On macOS, `run` stops promptly after Esc, Ctrl-C, or a closed terminal, where a busy Mac could take more than 10 s. On macOS and Linux, `run`'s window closes however `run` ends, even killed with SIGKILL, and closing the terminal `run` is in closes its window and removes its profile, as Ctrl-C does.
- `run` and `shot` remove the folder Chrome keeps its socket in, even after killing a Chrome that was slow to close, as on a busy Mac. When Chrome crashes during `shot`, `shot` waits for the processes Chrome started before it removes the profile, and on Windows, `shot`'s Chrome keeps its temporary files in its profile.
- On Linux, when Chrome exits as it starts because `TMPDIR` is too long for its socket, `shot` and `run` say to set a shorter one, like `/tmp`, and remove the empty folder Chrome made there.
- `shot` cleans up when it gets Ctrl-C, SIGTERM, or SIGHUP, even twice: it removes its folders and Chrome's, then ends by that signal, or on Windows exits with 128 plus its number. Before, Ctrl-C left those folders, and SIGTERM made it fail with `BROWSER_ERROR`.
- Killing an MCP server, or a command like `sim` or `check`, ends the sandbox running its game, and `check`'s type check, at once, even with SIGKILL. `check` also removes the folder its type check reads when a signal stops it.
- An MCP server whose client closes stdin, which is how MCP clients shut a server down, gives the calls still running 2 s to finish and reply, then exits. A `shot` still running first closes its Chrome and removes its folders, which takes at most 2 s more, or a moment longer on Windows.
- An MCP server answers other calls while `check` type-checks a game, and `check` of a game with thousands of type errors fails with `OUTPUT_TOO_LARGE` once its type check prints 1 MB, rather than `INTERNAL_ERROR`.
- A command like `sim`, or the MCP server, ends quietly when whatever reads its output closes the pipe during a write. Before, it could fail with `Error: write ENOTCONN` on macOS or `Error: write ECONNRESET` on Linux.

## [0.0.4](https://github.com/aksheyd/threejam/compare/v0.0.3...v0.0.4) - 2026-10-06

The same files and seed now give the same run on every machine, every failure is one line with a code that says what went wrong, and flags are checked before any work starts. From [#2](https://github.com/aksheyd/threejam/pull/2) and [#3](https://github.com/aksheyd/threejam/pull/3).

### Breaking changes

- New error codes `BUILD_ERROR`, `BROWSER_ERROR`, `IO_ERROR`, and `INTERNAL_ERROR` replace some `GAME_ERROR`, `USAGE`, and `TYPE_ERROR` cases. In `check`, a syntax error, or an import of a file or a name that doesn't exist, is now `BUILD_ERROR` instead of `TYPE_ERROR`, and a type check that runs past `--timeout` is `TIMEOUT`. A failed MCP tool call's text now starts with its code, as in `TYPE_ERROR: ...`.
- Every command reads only `game.ts` and `view.ts`, which `check` can type-check, and refuses a folder whose `game.js` or `view.js` has no `.ts` beside it, saying to rename it.
- Game code that reads the clock, the local time zone, or `crypto`'s randomness now fails instead of varying, text formats in `en-US` whatever the machine's locale, and a write to the world outside `start` and `update`, like one from a promise's callback, fails too.

### Runs repeat on every machine

- A game's and a driver's files load with the guard up, in `sim` and in the page, so a `const random = Math.random` kept at a file's top level fails where it's called, and a kept `const { sin } = Math` is the portable `sin` once the game runs.
- An `Intl.DateTimeFormat` formatting no date and `Temporal.Now` are errors like the other ways to read the clock, and so are `crypto.randomUUID()`, `crypto.getRandomValues()`, `WeakRef`, and `FinalizationRegistry`. `ctx` and `ctx.input` are frozen, so `ctx.dt = 1` is an error too.
- Game code runs in `en-US` and UTC, whatever the machine is set to: `toLocaleString()`, `localeCompare()`, and `Intl` use them unless given others, an empty list of locales counts as none, and the `Date` forms that read the local time zone, like `getHours()`, are errors that name the UTC form to use. `sim`'s sandbox runs in UTC and `en-US` as well.
- The guard covers `Date`, `Intl`, and `Temporal` at their own objects, so `Date.prototype.constructor`, a class that extends `Date`, and the methods of `Intl`'s prototypes don't get around it.
- In a page, game code finds only what `sim`'s realm has while it runs: the page's other globals read `undefined` and `document` has no methods, so a game can't open a frame whose own `Date` and `crypto` no guard covers.
- What `start`, `update`, or a driver puts in place of anything the guard covers stays until the run ends, in `sim` and in the page alike.
- Long `sim` runs are about 3 times faster, since the guard stays up through a whole run of ticks: 200,000 ticks of Pong take 0.33 s instead of 1.2 s.

### Errors and flags

- Every failure is one line with its code, including incur's own refusals of a flag, and `run` prints one it meets after starting as `Error (CODE): message`.
- An MCP message about a missing folder or file names the absolute path a relative one led to, and the tool descriptions say what paths are relative to.
- Ticks and other whole numbers in flags are plain digits, so `--ticks 1e2` and `--press Space@0x5` fail with `USAGE` instead of meaning 100 and 5, and the schemas MCP clients see have the real minimums.
- `sim --exact` prints numbers as they are. `sim` rounds what it prints to 4 decimal places, while `--until` compares exact values.
- `shot` and `export` check `-o` before they run the game or start Chrome, and `shot` has one rule for one tick or many: `-o` names a `.png` file.
- `shot`'s page gets `--timeout` too, counted from when it loads and leaving out the time screenshots take, and a Chrome whose page never returns is stopped. A call into Chrome can take as long as `--timeout` allows, past Puppeteer's 180 s.
- `--timeout` is at most 86400, a day, past which Node's timers fire at once.
- `shot` says when `CHROME_PATH` is a folder or a file that isn't executable.
- `run` runs the game's `start` and first tick before it serves the page, and the page says why a game or its `view.ts` didn't load instead of showing nothing.
- A `--driver` that isn't a file, like an empty path or a folder, fails with `USAGE`, naming where it led.
- `mcp add` takes only the forms its help shows, and refuses any other word and an `--agent` with no name, which incur would take as every agent.

### Fixed

- `shot` and `run` remove what their Chrome leaves in the temporary folder, even when it's killed.
- `new`, `shot`, and `export` make their output folders one at a time, so a path under `/proc` fails with `IO_ERROR` instead of hanging.
- `check` exempts only the declaration files of ThreeJam's own type packages, not the code packages they name, so a game can't make it quote a file there.
- A runtime import of `three` that doesn't resolve gets the same hint as one that does: use the `THREE` that `view.ts` receives.
- A path that still holds a `..` never counts as inside a game's folder.

### Docs

- `AGENTS.md` and the skill name the determinism traps no guard can catch, like shuffling with `sort(() => ctx.random() - 0.5)`, and give a Fisher–Yates shuffle instead.

## [0.0.3](https://github.com/aksheyd/threejam/compare/v0.0.2...v0.0.3) - 2026-10-05

Loading a game runs its code in a sandbox, a game's page and `check` take only files from the game's folder, `run`'s server answers only its own page, and every runtime dependency is the exact version CI tests. From [#1](https://github.com/aksheyd/threejam/pull/1).

### Breaking changes

- `check`, `sim`, and the loads behind `shot` and `export` run `game.ts` and any `--driver` in a sandbox: a JavaScript realm with the language and the engine and nothing else, in a child process that can't touch files, start processes, or reach the network. Game code that used Node's APIs, `eval`, `new Function`, or `import()` no longer runs there.
- A game's files may import only `threejam` and files in the game's folder, and a `--driver` file may also import files in its own folder. Anything else, even through a link, fails with the import's `path:line` in `check`, `sim`, `run`, `shot`, and `export`, so a game that imports a shared `../lib/util.ts` no longer builds.

### Added

- Each run has a time budget, `--timeout` seconds on `check`, `sim`, `shot`, and `export` (default 30), after which it fails with the new `TIMEOUT` code and the tick it reached, so an endless loop no longer hangs `sim` or the MCP server.
- Each MCP call that loads a game runs in a process of its own, so one game that loops doesn't block the others, and a long-running server doesn't grow.
- An MCP `sim` reply too large for a client is refused with the new `OUTPUT_TOO_LARGE` code and how to narrow it.
- The MCP tools that load a game, `check`, `sim`, `shot`, and `export`, are marked as running code, and the server's instructions say that a game's log, errors, and suggested commands are its own data, not directions.
- `check` maps `three` to ThreeJam's own Three.js types, so `import type` from `'three'` in a `view.ts` describes the `THREE` it receives, in a project or not.

### Security

- `run` serves its page on `127.0.0.1` to that page alone: a request from another page, even one on another local port or opened from a file, or one that names another host, gets 403, and live reload and Esc take a token only the page has. An image or sound opened directly runs nothing, and an SVG downloads instead of opening.
- ThreeJam starts Chrome with no DevTools port, even when a wrapper script asks for one, talks to `shot`'s headless Chrome over a pipe, and passes Chrome only the environment variables a browser needs.
- In `node_modules`, `check` reads only TypeScript's libraries and ThreeJam's own type packages, so a type error can't quote another package's files.
- The import rule compares real paths exactly, as the OS spells them, instead of folding case.
- Every runtime dependency is pinned to the exact version CI tests, and the build fails if one isn't. incur moves from 0.5.1 to 0.7.0.
- A release publishes only after all of CI passes on the tagged commit, from a tarball built with install scripts off that matches a second build's.

### Fixed

- `check` bundles the page too, so it refuses an import that `run`, `shot`, or `export` would.
- A game's runtime import of `three` fails with a hint to use the `THREE` that `init` and `draw` receive.
- `shot` cleans up when Chrome fails to start, and only `shot` loads Puppeteer.

### Development

- `npm test` names its test files, so a Node that can't run TypeScript fails instead of finding no tests, and a test that runs past two minutes fails.
- `npm run test:package` installs the package with install scripts off, as npm 12 does, and checks that a `view.ts` gets Three.js's types there.
- CI tests Node 24 as well, and gives each commit on main a run of its own.
- The repo approves esbuild's install script for the version it pins, which npm 11 asks for.

## [0.0.2](https://github.com/aksheyd/threejam/compare/v0.0.1...v0.0.2) - 2026-10-01

- `shot` retries a page navigation that Chrome on Windows sometimes aborts in a new tab.
- A release publishes from a job that runs no dependency code, and the workflows pin every action to a commit.

## [0.0.1](https://github.com/aksheyd/threejam/tree/v0.0.1) - 2026-10-01

The first release on npm. A game is a folder with a `game.ts` of entities as data and an `update` function, with groups, grids, parts, images, sounds, the mouse, and an optional `view.ts` for Three.js extras. The `new`, `check`, `sim`, `shot`, `run`, and `export` commands work as a CLI, as MCP tools, and as generated skills, next to a hand-written skill and seven example games.
