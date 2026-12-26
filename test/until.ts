// Waits until check holds, for at most ms milliseconds.
export async function until(what: string | (() => string), check: () => boolean, ms = 10_000): Promise<void> {
  for (const deadline = Date.now() + ms; !check(); await new Promise((wait) => setTimeout(wait, 20))) {
    if (Date.now() > deadline) throw new Error(`gave up waiting for ${typeof what === 'string' ? what : what()}`)
  }
}

// run bundles the game for the simulation and again for the page; each bundle may take 30 seconds.
export const RUN_START_MS = 60_000
