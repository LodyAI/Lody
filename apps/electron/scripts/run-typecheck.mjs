#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolvePnpmInvocation } from '../../../scripts/pnpm-runner.mjs'

export async function runTypechecks({ run = runConfig } = {}) {
  const results = await Promise.all(['tsconfig.node.json', 'tsconfig.web.json'].map(run))
  return results.every(Boolean)
}
function runConfig(config) {
  const pnpm = resolvePnpmInvocation()
  return new Promise((resolve) => {
    const child = spawn(
      pnpm.command,
      [...pnpm.args, 'exec', 'tsrs', '--noEmit', '--fast', '-p', config, '--composite', 'false'],
      {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        stdio: 'inherit',
        shell: pnpm.shell
      }
    )
    child.on('error', (error) => {
      console.error(error)
      resolve(false)
    })
    child.on('close', (code, signal) => resolve(code === 0 && signal === null))
  })
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = (await runTypechecks()) ? 0 : 1
}
