import { defineConfig } from 'electron-vite'
import { resolve } from 'node:path'
import original from '../electron.vite.config'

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
    if (name === 'renderer' && process.env.LODY_DEMO_AGENT_ICONS === '1') {
      const aliases = section.resolve?.alias
      if (!Array.isArray(aliases)) throw new Error('Missing renderer aliases for pnpm demo')
      aliases.unshift({
        find: '@/components/icons/agent-icon',
        replacement: resolve(__dirname, '../src/renderer/src/demo-agent-icon.tsx')
      })
    }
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
