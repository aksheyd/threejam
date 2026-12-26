import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ROOT } from '../src/package.ts'
import { CLI } from './children.ts'

test('metrics refuse to replace game files or the output of the same command', () => {
  const dir = mkdtempSync(join(tmpdir(), 'threejam-metrics-conflicts-'))
  try {
    const game = join(dir, 'game')
    mkdirSync(game)
    const source = "import { defineGame } from 'threejam'\nexport default defineGame({ entities: {}, update() {} })\n"
    writeFileSync(join(game, 'game.ts'), source)
    const driver = join(dir, 'driver.ts')
    writeFileSync(driver, 'export default () => []\n')
    const exported = join(dir, 'out.html')
    writeFileSync(exported, 'earlier export')
    const shot = join(dir, 'frame-002.png')
    writeFileSync(shot, 'earlier screenshot')
    const benchmark = join(dir, 'benchmark.json')
    writeFileSync(benchmark, 'earlier benchmark')
    const alias = join(dir, 'alias')
    symlinkSync(game, alias, 'junction')
    const env: NodeJS.ProcessEnv = { ...process.env }
    delete env.COMPLETE
    const run = (args: string[], metrics: string) => spawnSync(process.execPath, [CLI, ...args, '--format', 'json'], { cwd: ROOT, encoding: 'utf8', env: { ...env, THREEJAM_METRICS: metrics } })
    mkdirSync(join(game, 'sub'))
    const helper = join(game, 'sub', 'helper.ts')
    writeFileSync(helper, 'export const value = 1\n')
    const driverHelper = join(dir, 'helper.ts')
    writeFileSync(driverHelper, 'export const value = 2\n')
    const cases: [string[], string][] = [
      [['sim', game, '--ticks', '1'], helper],
      [['sim', game, '--ticks', '1', '--driver', driver], driverHelper],
      [['sim', game, '--ticks', 'bad'], join(game, 'game.ts')],
      [['shot', game, '--at', 'bad'], join(game, 'game.ts')],
      [['export', game, '--out', 'bad.txt'], join(game, 'game.ts')],
      [['sim', game, '--ticks', '1'], join(game, 'game.ts')],
      [['check', game], join(alias, 'game.ts')],
      [['sim', game, '--ticks', '1', '--driver', driver], driver],
      [['export', game, '--out', exported], exported],
      [['shot', game, '--at', '1,2', '--out', join(dir, 'frame.png')], shot],
      [['run', game, '--serve-only', '--record', join(dir, 'play.ts')], join(dir, 'play.ts')],
      [['new', join(dir, 'new')], join(dir, 'new', 'game.ts')],
      [['benchmark', '--ticks', '1', '--parallel', '1', '--skip-shot', '--out', benchmark], benchmark],
    ]
    for (const [args, metrics] of cases) {
      let before: string | undefined
      try {
        before = readFileSync(metrics, 'utf8')
      } catch {
        before = undefined
      }
      const result = run(args, metrics)
      assert.equal(result.status, 1, `${args.join(' ')}: ${result.stdout}${result.stderr}`)
      assert.equal((JSON.parse(result.stdout) as { code: string }).code, 'USAGE')
      let after: string | undefined
      try {
        after = readFileSync(metrics, 'utf8')
      } catch {
        after = undefined
      }
      assert.equal(after, before, args.join(' '))
    }
    const metrics = join(game, 'metrics.json')
    for (let i = 0; i < 2; i++) {
      const result = run(['sim', game, '--ticks', '1'], metrics)
      assert.equal(result.status, 0, result.stdout + result.stderr)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
