import { defineConfig } from 'electron-vite'
import original from '../electron.vite.config'

// Fast unminified Electron build config for E2E regression runs.
// Supports selective targets via LODY_E2E_ELECTRON_TARGETS (e.g. "main,preload" or "renderer").
// Release builds continue to use electron.vite.config.ts unchanged.
export default defineConfig(async (env) => {
  const config = await (typeof original === 'function' ? original(env) : original)
  const requested = process.env.LODY_E2E_ELECTRON_TARGETS?.trim()
  const enabled = requested
    ? new Set(
        requested
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      )
    : new Set(['main', 'preload', 'renderer'])

  const result: Record<string, unknown> = {}
  for (const name of ['main', 'preload', 'renderer'] as const) {
    if (!enabled.has(name)) continue
    const section = config[name]
    if (!section) continue
    section.build = {
      ...section.build,
      ...(name === 'renderer' ? { target: 'esnext' } : {}),
      minify: false,
      cssMinify: false,
      sourcemap: false,
      reportCompressedSize: false
    }
    result[name] = section
  }
  return result
})
