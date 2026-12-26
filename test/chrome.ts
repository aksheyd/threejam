import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Browser, Page } from 'puppeteer-core'
import { buildPage, serve } from '../src/serve.ts'
import { findChrome, removeProfile } from '../src/chrome.ts'
import { launchChrome, openPage } from '../src/shot.ts'

export const CHROME = findChrome()

export interface TestChrome {
  readonly browser: Browser
  // Closes Chrome, then removes its folder.
  close(): Promise<void>
}

// Chrome for a test, with its profile and temporary files in a folder of its own, so the test leaves nothing in the system's temporary folder; a page call that hangs fails within a minute, well inside CI's job timeout.
export async function testChrome(executable = CHROME ?? 'no Chrome'): Promise<TestChrome> {
  const temp = mkdtempSync(join(tmpdir(), 'threejam-test-'))
  const profile = join(temp, 'profile')
  let browser: Browser
  try {
    // Compositing in software halves the CPU Chrome spends while a page loads and draws; the tests read a page's pixels from its canvas, which WebGL draws the same either way.
    browser = await launchChrome(executable, { protocolTimeout: 60_000, profile, temp, switches: ['--disable-gpu-compositing'] })
  } catch (error) {
    remove(temp, profile)
    throw error
  }
  return {
    browser,
    async close() {
      await browser.close()
      remove(temp, profile)
    },
  }
}

function remove(temp: string, profile: string): void {
  removeProfile(profile)
  try {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5 })
  } catch (error) {
    // On Windows, Chrome's helpers can hold a file a moment after Chrome exits, and the OS removes it later.
    if (process.platform !== 'win32') throw error
  }
}

// Opens a game's page in Chrome for one test, and closes Chrome, the server, and the page however the test ends.
export async function withGamePage<T>(dir: string, use: (tab: Page) => Promise<T>): Promise<T> {
  const page = await buildPage({ dir, config: { mode: 'shot' } })
  let server: Awaited<ReturnType<typeof serve>> | undefined
  let chrome: TestChrome | undefined
  try {
    server = await serve({ page })
    chrome = await testChrome()
    const tab = await chrome.browser.newPage()
    await openPage(tab, server.url)
    await tab.waitForFunction('window.engine !== undefined', { timeout: 10_000 })
    return await use(tab)
  } finally {
    try {
      await chrome?.close()
    } finally {
      try {
        await server?.close()
      } finally {
        await page.dispose()
      }
    }
  }
}
