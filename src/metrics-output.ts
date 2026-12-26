// Internal switch for the CLI: THREEJAM_METRICS names a file that gets the metrics report when the process exits.
import { constants } from 'node:os'
import { resolve } from 'node:path'
import { startMetrics } from './metrics.ts'
import { replaceFile } from './output.ts'

export function collectMetricsFromEnv(): void {
  const file = process.env.THREEJAM_METRICS
  if (file === undefined || file === '') return
  const path = resolve(file)
  const collector = startMetrics({ source: 'node' })
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
  let written = false
  const write = () => {
    if (written) return
    written = true
    for (const signal of signals) process.off(signal, interrupted)
    try {
      replaceFile(path, `${JSON.stringify(collector.stop(), null, 2)}\n`, 0o600)
    } catch (error) {
      process.stderr.write(`IO_ERROR: couldn't write performance metrics to ${path.replaceAll('\\', '/')}: ${error instanceof Error ? error.message : String(error)}\n`)
      if (process.exitCode === undefined || process.exitCode === 0) process.exitCode = 1
    }
  }
  const interrupted = (signal: (typeof signals)[number]) => {
    // run, check, and shot clean up first; they then exit normally or raise the signal again.
    if (process.listeners(signal).some((listener) => listener !== interrupted)) return
    write()
    if (process.platform !== 'win32') process.kill(process.pid, signal)
    else process.exit(128 + constants.signals[signal])
  }
  process.once('exit', write)
  // Listen first, before run's listeners, which remove themselves when they are called.
  for (const signal of signals) process.prependListener(signal, interrupted)
}
