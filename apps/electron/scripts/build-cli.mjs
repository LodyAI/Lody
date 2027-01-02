import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveElectronReleaseProfile } from '../release-profile.mjs'
import { resolveCloudElectronUpdateConfig } from '../sparkle-packaging.mjs'
import { NEXT_TEST_CHANNEL } from '../next-test-identity.mjs'

const electronDir = fileURLToPath(new URL('../', import.meta.url))

// Fail fast before spending ~90s building CLI bundles if Cloud Electron packaging env vars are incomplete.
if (process.env.VITE_LODY_PLATFORM === 'cloud') {
  const environment = process.env.LODY_ENV?.trim()
  if (!['production', 'staging'].includes(environment ?? '')) {
    throw new Error('Cloud Electron requires LODY_ENV=production or LODY_ENV=staging')
  }
  for (const key of [
    'VITE_CONVEX_DEPLOY_URL',
    'VITE_CONVEX_SITE_URL',
    'VITE_SERVER_URL',
    'VITE_SITE_URL'
  ]) {
    if (!process.env[key]?.trim()) {
      throw new Error(`Cloud Electron requires ${key}`)
    }
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(electronDir, 'package.json'), 'utf8'))
  const releaseProfile = resolveElectronReleaseProfile({
    environment,
    baseVersion: pkg.version,
    env: process.env
  })
  if (releaseProfile.channel !== NEXT_TEST_CHANNEL) {
    resolveCloudElectronUpdateConfig({
      environment,
      releaseChannel: releaseProfile.channel,
      updateBaseUrl: process.env.VITE_ELECTRON_UPDATE_URL,
      configuredChannel: process.env.VITE_ELECTRON_UPDATE_CHANNEL
    })
  }
}

const childEnv = {
  ...process.env,
  LODY_PLATFORM: process.env.VITE_LODY_PLATFORM === 'cloud' ? 'cloud' : 'local',
  LODY_CLI_INLINE_DEPLOY_ENV: '0'
}

function getRunner() {
  const npmExecPath = process.env.npm_execpath
  if (npmExecPath && /\.(?:cjs|mjs|js)$/i.test(npmExecPath)) {
    return {
      command: process.execPath,
      args: [npmExecPath, '--dir', '../cli', 'run', 'build'],
      shell: false
    }
  }

  const userAgent = process.env.npm_config_user_agent ?? ''
  if (
    userAgent.startsWith('bun/') ||
    (npmExecPath && /(?:^|[\\/])bun(?:\.exe)?$/i.test(npmExecPath))
  ) {
    return {
      command: 'bun',
      args: ['--cwd=../cli', 'run', 'build'],
      shell: process.platform === 'win32'
    }
  }

  return {
    command: 'pnpm',
    args: ['--dir', '../cli', 'run', 'build'],
    shell: process.platform === 'win32'
  }
}

const runner = getRunner()
let child

try {
  child = spawn(runner.command, runner.args, {
    cwd: electronDir,
    env: childEnv,
    shell: runner.shell,
    stdio: 'inherit'
  })
} catch (error) {
  console.error(error)
  process.exit(1)
}

child.on('exit', (code) => {
  process.exit(code ?? 1)
})

child.on('error', (error) => {
  console.error(error)
  process.exit(1)
})
