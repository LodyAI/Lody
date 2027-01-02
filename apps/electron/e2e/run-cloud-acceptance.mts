import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  collectEnvironmentInfo,
  formatRerunCommand,
  readGitInfo
} from './lib/diagnostics.mts'
import { loadExternalBackendConfig, type ExternalBackendConfig } from './lib/external-backend.mts'
import {
  checkBackendLiveness,
  checkSystemResources,
  diffBuildArtifacts,
  snapshotBuildArtifacts
} from './lib/preflight.mts'
import { caseSlug, deriveCaseSeed, resolveRoundSeed } from './lib/rng.mts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const electronDirDefault = resolve(__dirname, '..')
const repoRoot = resolve(electronDirDefault, '../..')

const { values } = parseArgs({
  options: {
    help: { type: 'boolean', short: 'h', default: false },
    seed: { type: 'string' },
    repeat: { type: 'string', default: '1' },
    backend: { type: 'string', default: 'mock' },
    'backend-url': { type: 'string' },
    'external-config': { type: 'string' },
    'min-free-mem-mb': { type: 'string', default: '2048' },
    'min-free-disk-mb': { type: 'string', default: '2048' },
    spec: { type: 'string', default: 'main-desktop-cloud-recovery.spec.ts' },
    grep: { type: 'string' },
    'app-server-bin': { type: 'string' },
    'rust-cli-bin': { type: 'string' },
    'scripted-acp-bin': { type: 'string' },
    'electron-dir': { type: 'string' },
    commit: { type: 'string' },
    'replay-faults': { type: 'string' },
    'output-dir': { type: 'string' },
    'show-window': { type: 'boolean', default: false }
  },
  strict: true
})

if (values.help) {
  console.log(`Usage: run-cloud-acceptance.mts [options]
  --seed <value>             Round seed (default: lody-acceptance-v1)
  --repeat <N>               Run N independent rounds with retries=0 (default: 1)
  --backend <mock|real|external>  Backend mode (default: mock)
  --backend-url <url>        Real backend URL (when --backend real)
  --external-config <path>   External backend JSON config (when --backend external)
  --min-free-mem-mb <N>      Minimum free RAM before starting (default: 2048)
  --min-free-disk-mb <N>     Minimum free disk before starting (default: 2048)
  --spec <file>              Spec filename under apps/electron/e2e (default: main-desktop-cloud-recovery.spec.ts)
  --grep <pattern>           Playwright --grep pattern
  --app-server-bin <path>    Path to lody-app-server binary
  --rust-cli-bin <path>      Path to lody CLI binary
  --scripted-acp-bin <path>  Path to lody-scripted-acp binary
  --electron-dir <path>      Path to built Electron app directory
  --commit <sha>             Expected git commit SHA
  --replay-faults <path>     Path to fault-sequence.json to replay
  --output-dir <path>        Override round artifact directory
  --show-window              Show Electron windows`)
  process.exit(0)
}

const repeat = Number(values.repeat ?? '1')
if (!Number.isInteger(repeat) || repeat < 1) {
  throw new Error(`--repeat must be a positive integer, got "${values.repeat}"`)
}
if (values.backend !== 'mock' && values.backend !== 'real' && values.backend !== 'external') {
  throw new Error(`--backend must be "mock", "real", or "external", got "${values.backend}"`)
}
const backend: 'mock' | 'real' | 'external' = values.backend
const minFreeMemMb = Number(values['min-free-mem-mb'] ?? '2048')
const minFreeDiskMb = Number(values['min-free-disk-mb'] ?? '2048')
const externalConfigPath = values['external-config']
  ? resolve(values['external-config'])
  : process.env.LODY_ACCEPTANCE_EXTERNAL_CONFIG?.trim()
    ? resolve(process.env.LODY_ACCEPTANCE_EXTERNAL_CONFIG.trim())
    : undefined
let externalConfig: ExternalBackendConfig | undefined
if (backend === 'external') {
  if (!externalConfigPath) {
    throw new Error('--external-config (or LODY_ACCEPTANCE_EXTERNAL_CONFIG) is required when --backend external')
  }
  externalConfig = loadExternalBackendConfig(externalConfigPath)
}
const electronDir = resolve(values['electron-dir'] ?? electronDirDefault)
const defaultBin = (name: string) =>
  join(repoRoot, 'apps/cli-rs/target/main-desktop-cloud/debug', name)
const appServerBin = resolve(values['app-server-bin'] ?? defaultBin('lody-app-server'))
const rustCliBin = resolve(values['rust-cli-bin'] ?? defaultBin('lody'))
const scriptedAcpBin = resolve(values['scripted-acp-bin'] ?? join(dirname(appServerBin), 'lody-scripted-acp'))
const seed = resolveRoundSeed(values.seed)
const git = readGitInfo(repoRoot)

if (values.commit && values.commit !== 'unknown' && git.commit !== 'unknown' && values.commit !== git.commit) {
  console.warn(
    `[acceptance] Warning: requested --commit ${values.commit} differs from current HEAD ${git.commit}`
  )
}

const startedAt = new Date().toISOString()
const roundId = `${startedAt.replace(/[:.]/g, '-')}-seed-${seed.replace(/[^a-zA-Z0-9_-]/g, '_')}`
const roundDir = resolve(
  values['output-dir'] ?? join(electronDir, 'artifacts', 'cloud-acceptance', roundId)
)
mkdirSync(roundDir, { recursive: true })

const playwrightBin = join(repoRoot, 'e2e/node_modules/.bin/playwright')
const specPath = values.spec!
const replayFaultsPath = values['replay-faults'] ? resolve(values['replay-faults']) : undefined

interface PlaywrightSpecResult {
  ok: boolean
  status: string
}

interface PlaywrightJsonReport {
  suites?: Array<{
    specs?: Array<{
      title: string
      file?: string
      tests?: Array<{
        results?: Array<{ status: string }>
      }>
    }>
    suites?: PlaywrightJsonReport['suites']
  }>
}

function collectSpecs(
  suites: PlaywrightJsonReport['suites'],
  out: Array<{ title: string; results: PlaywrightSpecResult[] }> = []
) {
  for (const suite of suites ?? []) {
    for (const spec of suite.specs ?? []) {
      const results = (spec.tests ?? []).flatMap((t) =>
        (t.results ?? []).map((r) => ({ ok: r.status === 'passed', status: r.status }))
      )
      out.push({ title: spec.title, results })
    }
    if (suite.suites) collectSpecs(suite.suites, out)
  }
  return out
}

// Preflight 1: free memory and disk check.
const resourceCheck = checkSystemResources({
  diskPath: roundDir,
  minFreeMemMb,
  minFreeDiskMb
})
if (!resourceCheck.ok) {
  console.error('[acceptance] Preflight resource check failed:')
  for (const issue of resourceCheck.issues) console.error(`  - ${issue}`)
  writeFileSync(
    join(roundDir, 'summary.json'),
    `${JSON.stringify({ schemaVersion: 1, roundId, roundDir, status: 'env_fault', reason: 'preflight_resources', resourceCheck, git }, null, 2)}\n`,
    'utf8'
  )
  process.exit(2)
}

// Preflight 2: build artifact presence & SHA-256 baseline.
const artifactsBefore = await snapshotBuildArtifacts({
  electronDir,
  appServerBin,
  rustCliBin,
  scriptedAcpBin
})
const missingBefore = artifactsBefore.filter((a) => !a.exists)
if (missingBefore.length > 0) {
  console.error('[acceptance] Preflight artifact check failed (missing or empty):')
  for (const m of missingBefore) console.error(`  - ${m.label}: ${m.path}`)
  writeFileSync(
    join(roundDir, 'summary.json'),
    `${JSON.stringify({ schemaVersion: 1, roundId, roundDir, status: 'env_fault', reason: 'preflight_missing_artifacts', artifactsBefore, git }, null, 2)}\n`,
    'utf8'
  )
  process.exit(2)
}

// Preflight 3: external backend liveness check before running Playwright.
const externalEndpoints = externalConfig
  ? [
      { name: 'convex', url: externalConfig.convex },
      { name: 'auth', url: externalConfig.auth },
      { name: 'streams', url: externalConfig.streams },
      { name: 'worker', url: externalConfig.worker }
    ]
  : []
if (externalEndpoints.length > 0) {
  const liveness = await checkBackendLiveness(externalEndpoints)
  if (!liveness.ok) {
    console.error('[acceptance] Preflight external backend liveness check failed:')
    for (const ep of liveness.endpoints) {
      if (!ep.alive) console.error(`  - ${ep.name} (${ep.url}): ${ep.error}`)
    }
    writeFileSync(
      join(roundDir, 'summary.json'),
      `${JSON.stringify({ schemaVersion: 1, roundId, roundDir, status: 'env_fault', reason: 'preflight_backend_unreachable', liveness, git }, null, 2)}\n`,
      'utf8'
    )
    process.exit(2)
  }
}

const perCase = new Map<
  string,
  {
    title: string
    caseSeed: string
    passed: number
    failed: number
    envFault: number
    total: number
    artifactDirs: string[]
    rerunCommand?: string
  }
>()

const runResults: Array<{ repeatIndex: number; exitCode: number | null; reportPath: string }> = []
let envFaultReason: string | null = null

for (let i = 1; i <= repeat; i += 1) {
  const reportPath = join(roundDir, `playwright-repeat-${i}.json`)
  const args = [
    'test',
    join('e2e', specPath),
    '--workers=1',
    '--retries=0', // Retries are fixed at 0: flaky failures must surface as failures.
    '--reporter=line,json',
    ...(values.grep ? ['--grep', values.grep] : [])
  ]
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LODY_ACCEPTANCE_SEED: seed,
    LODY_ACCEPTANCE_BACKEND: backend,
    ...(values['backend-url'] ? { LODY_ACCEPTANCE_BACKEND_URL: values['backend-url'] } : {}),
    ...(externalConfigPath ? { LODY_ACCEPTANCE_EXTERNAL_CONFIG: externalConfigPath } : {}),
    ...(externalConfig
      ? {
          // Playwright process itself must trust the external CA before launch.
          NODE_EXTRA_CA_CERTS: externalConfig.caFile,
          SSL_CERT_FILE: externalConfig.caFile,
          LODY_E2E_CA_CERT: externalConfig.caFile
        }
      : {}),
    LODY_ACCEPTANCE_ROUND_DIR: roundDir,
    LODY_ACCEPTANCE_REPEAT_INDEX: String(i),
    LODY_APP_SERVER_BIN: appServerBin,
    LODY_RUST_CLI_BIN: rustCliBin,
    LODY_PARITY_RUST_BIN: rustCliBin,
    LODY_SCRIPTED_ACP_BIN: scriptedAcpBin,
    LODY_E2E_APP_DIR: electronDir,
    PLAYWRIGHT_JSON_OUTPUT_FILE: reportPath,
    ...(replayFaultsPath ? { LODY_ACCEPTANCE_REPLAY_FAULTS: replayFaultsPath } : {}),
    ...(values['show-window'] ? { LODY_E2E_SHOW_WINDOW: '1' } : {})
  }

  const useXvfb = process.platform === 'linux' && !process.env.DISPLAY
  const cmd = useXvfb ? 'xvfb-run' : playwrightBin
  const cmdArgs = useXvfb ? ['-a', playwrightBin, ...args] : args

  console.log(`\n[acceptance] Round ${i}/${repeat} (seed=${seed}, backend=${backend}, retries=0)`)
  const proc = spawnSync(cmd, cmdArgs, {
    cwd: electronDir,
    env,
    stdio: 'inherit'
  })
  runResults.push({ repeatIndex: i, exitCode: proc.status, reportPath })

  let sawCaseEnvFault = false
  try {
    const report = JSON.parse(readFileSync(reportPath, 'utf8')) as PlaywrightJsonReport
    for (const spec of collectSpecs(report.suites)) {
      const entry = perCase.get(spec.title) ?? {
        title: spec.title,
        caseSeed: deriveCaseSeed(seed, spec.title),
        passed: 0,
        failed: 0,
        envFault: 0,
        total: 0,
        artifactDirs: []
      }
      entry.total += 1
      const caseDir = join(roundDir, `${caseSlug(spec.title)}-r${i}`)
      const caseEnvFault = existsSync(join(caseDir, 'env-fault.json'))
      const allOk = spec.results.length > 0 && spec.results.every((r) => r.ok)
      if (caseEnvFault) {
        entry.envFault += 1
        entry.artifactDirs.push(caseDir)
        sawCaseEnvFault = true
        envFaultReason ??= `backend_env_fault_in_case:${spec.title}`
      } else if (allOk) {
        entry.passed += 1
      } else {
        entry.failed += 1
        entry.artifactDirs.push(caseDir)
        entry.rerunCommand ??= formatRerunCommand({
          seed,
          backend,
          backendUrl: values['backend-url'],
          externalConfigPath,
          spec: specPath,
          grep: spec.title,
          appServerBin,
          rustCliBin,
          scriptedAcpBin,
          electronDir,
          commit: git.commit,
          replayFaultsPath: join(caseDir, 'fault-sequence.json')
        })
      }
      perCase.set(spec.title, entry)
    }
  } catch {
    // Report may be missing if Playwright aborted before writing JSON.
  }

  if (externalEndpoints.length > 0) {
    const afterLiveness = await checkBackendLiveness(externalEndpoints)
    if (!afterLiveness.ok) {
      envFaultReason ??= 'external_backend_died_after_round'
      console.error('[acceptance] External backend died after round; stopping immediately.')
      sawCaseEnvFault = true
    }
  }
  if (sawCaseEnvFault) break
}

// Post-run build artifact integrity check.
const artifactsAfter = await snapshotBuildArtifacts({
  electronDir,
  appServerBin,
  rustCliBin,
  scriptedAcpBin
})
const artifactDiff = diffBuildArtifacts(artifactsBefore, artifactsAfter)
if (artifactDiff.missingAfter.length > 0 || artifactDiff.changed.length > 0) {
  envFaultReason ??= 'build_artifacts_changed_or_missing_mid_run'
  console.error('[acceptance] Build artifacts changed or went missing during the run:', JSON.stringify(artifactDiff))
}

const cases = Array.from(perCase.values()).map((c) => ({
  ...c,
  status: c.envFault > 0 ? 'env_fault' : c.failed === 0 && c.passed === c.total ? 'passed' : 'failed'
}))
const anyFailed = cases.some((c) => c.status === 'failed') || (!envFaultReason && runResults.some((r) => r.exitCode !== 0))
const overallStatus = envFaultReason ? 'env_fault' : anyFailed ? 'failed' : 'passed'

const summary = {
  schemaVersion: 2,
  roundId,
  roundDir,
  startedAt,
  completedAt: new Date().toISOString(),
  seed,
  backend,
  retries: 0,
  repeat,
  spec: specPath,
  grep: values.grep ?? null,
  git,
  binaries: { appServerBin, rustCliBin, scriptedAcpBin, electronDir },
  replayFaultsPath: replayFaultsPath ?? null,
  resourceCheck,
  artifactsBefore,
  artifactsAfter,
  artifactDiff,
  envFaultReason,
  environment: collectEnvironmentInfo({ seed, backend }),
  status: overallStatus,
  cases,
  runs: runResults
}

writeFileSync(join(roundDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8')

console.log('\n[acceptance] Summary:')
console.table(
  cases.map((c) => ({
    case: c.title,
    seed: c.caseSeed,
    passed: `${c.passed}/${c.total}`,
    envFault: c.envFault,
    status: c.status
  }))
)
for (const c of cases) {
  if (c.status === 'failed' && c.rerunCommand) {
    console.error(`[acceptance] FAILED: ${c.title}`)
    console.error(`[acceptance]   Rerun: ${c.rerunCommand}`)
  } else if (c.status === 'env_fault') {
    console.error(`[acceptance] ENV_FAULT: ${c.title} (not counted as product failure or pass)`)
  }
}
if (envFaultReason) {
  console.error(`[acceptance] Stopped due to environment fault: ${envFaultReason}`)
}
console.log(`[acceptance] Summary written to ${join(roundDir, 'summary.json')}`)
process.exit(envFaultReason ? 2 : anyFailed ? 1 : 0)
