import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { collectEnvironmentInfo, formatRerunCommand, readGitInfo } from './lib/diagnostics.mts'
import { evaluateCriticalPathCoverage, loadCriticalPathManifest } from './lib/critical-paths.mts'
import {
  loadExternalBackendConfig,
  resolveExternalBackendConfigPath,
  type ExternalBackendConfig
} from './lib/external-backend.mts'
import {
  checkBackendLiveness,
  checkStableInteropPrerequisites,
  checkSystemResources,
  classifySkippedCase,
  detectElectronBuildMode,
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
    suite: { type: 'string', default: 'desktop' },
    seed: { type: 'string' },
    repeat: { type: 'string', default: '1' },
    backend: { type: 'string', default: 'mock' },
    'external-config': { type: 'string' },
    'min-free-mem-mb': { type: 'string', default: '2048' },
    'min-free-disk-mb': { type: 'string', default: '2048' },
    spec: { type: 'string', default: 'main-desktop-cloud-recovery.spec.ts' },
    grep: { type: 'string' },
    'app-server-bin': { type: 'string' },
    'rust-cli-bin': { type: 'string' },
    'scripted-acp-bin': { type: 'string' },
    'electron-dir': { type: 'string' },
    'cargo-target-dir': { type: 'string' },
    commit: { type: 'string' },
    'replay-faults': { type: 'string' },
    'output-dir': { type: 'string' },
    'build-mode': { type: 'string' },
    'local-electron-dir': { type: 'string' },
    'allow-skip': { type: 'string', multiple: true, default: [] },
    'include-scale': { type: 'boolean', default: false },
    'show-window': { type: 'boolean', default: false }
  },
  strict: true
})

if (values.help) {
  console.log(`Usage: run-cloud-acceptance.mts [options]
  --suite <all|desktop|rust|checks>  Which suite(s) to run (default: desktop)
  --seed <value>             Round seed (default: lody-acceptance-v1)
  --repeat <N>               Run N independent desktop rounds with retries=0 (default: 1)
  --backend <mock|external>  Backend mode (default: mock)
  --external-config <path>   External backend JSON config (when --backend external)
  --min-free-mem-mb <N>      Minimum free RAM before starting (default: 2048)
  --min-free-disk-mb <N>     Minimum free disk before starting (default: 2048)
  --spec <file|all>          Spec filename under apps/electron/e2e or "all" (default: main-desktop-cloud-recovery.spec.ts)
  --grep <pattern>           Playwright --grep pattern
  --app-server-bin <path>    Path to lody-app-server binary
  --rust-cli-bin <path>      Path to lody CLI binary
  --scripted-acp-bin <path>  Path to lody-scripted-acp binary
  --electron-dir <path>      Path to built Electron app directory
  --cargo-target-dir <path>  Cargo target dir for --suite rust (default: CARGO_TARGET_DIR or apps/cli-rs/target/acceptance)
  --commit <sha>             Expected git commit SHA
  --replay-faults <path>     Path to fault-sequence.json to replay
  --output-dir <path>        Override round artifact directory
  --build-mode <cloud|local> Override detected Electron build mode for preflight check
  --local-electron-dir <path> Optional local-mode Electron app dir for canonical specs
  --allow-skip <spec>        Explicitly allow skipped cases in <spec> (repeatable; recorded verbatim in summary)
  --include-scale            Include scale-lane specs when --spec all (excluded by default and listed as unselected)
  --show-window              Show Electron windows`)
  process.exit(0)
}

const suite = values.suite ?? 'desktop'
if (!['all', 'desktop', 'rust', 'checks'].includes(suite)) {
  throw new Error(`--suite must be "all", "desktop", "rust", or "checks", got "${suite}"`)
}
const runChecks = suite === 'all' || suite === 'checks'
const runRust = suite === 'all' || suite === 'rust'
const runDesktop = suite === 'all' || suite === 'desktop'

const repeat = Number(values.repeat ?? '1')
if (!Number.isInteger(repeat) || repeat < 1) {
  throw new Error(`--repeat must be a positive integer, got "${values.repeat}"`)
}
if (values.backend !== 'mock' && values.backend !== 'external') {
  throw new Error(`--backend must be "mock" or "external", got "${values.backend}"`)
}
const backend: 'mock' | 'external' = values.backend
const minFreeMemMb = Number(values['min-free-mem-mb'] ?? '2048')
const minFreeDiskMb = Number(values['min-free-disk-mb'] ?? '2048')
const externalConfigPath = resolveExternalBackendConfigPath(values['external-config'])
let externalConfig: ExternalBackendConfig | undefined
if (backend === 'external') {
  if (!externalConfigPath) {
    throw new Error(
      '--external-config (or LODY_ACCEPTANCE_EXTERNAL_CONFIG / LODY_E2E_CLOUD_BACKEND_FILE) is required when --backend external'
    )
  }
  externalConfig = loadExternalBackendConfig(externalConfigPath)
}
const electronDir = resolve(values['electron-dir'] ?? electronDirDefault)
const defaultBin = (name: string) =>
  join(repoRoot, 'apps/cli-rs/target/main-desktop-cloud/debug', name)
const appServerBin = resolve(values['app-server-bin'] ?? defaultBin('lody-app-server'))
const rustCliBin = resolve(values['rust-cli-bin'] ?? defaultBin('lody'))
const scriptedAcpBin = resolve(
  values['scripted-acp-bin'] ?? join(dirname(appServerBin), 'lody-scripted-acp')
)
const seed = resolveRoundSeed(values.seed)
const git = readGitInfo(repoRoot)

if (
  values.commit &&
  values.commit !== 'unknown' &&
  git.commit !== 'unknown' &&
  values.commit !== git.commit
) {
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
  errorMessage?: string
  skipReasons: string[]
}

interface PlaywrightJsonReport {
  suites?: Array<{
    specs?: Array<{
      title: string
      file?: string
      tests?: Array<{
        annotations?: Array<{ type?: string; description?: string }>
        results?: Array<{
          status: string
          annotations?: Array<{ type?: string; description?: string }>
          error?: { message?: string; stack?: string }
          errors?: Array<{ message?: string; stack?: string }>
        }>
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
      const results = (spec.tests ?? []).flatMap((t) => {
        const testSkipReasons = (t.annotations ?? [])
          .filter((a) => a.type === 'skip' && a.description)
          .map((a) => a.description!)
        return (t.results ?? []).map((r) => {
          const err = r.error ?? r.errors?.[0]
          const errorMessage = err?.stack || err?.message
          const resultSkipReasons = (r.annotations ?? [])
            .filter((a) => a.type === 'skip' && a.description)
            .map((a) => a.description!)
          const skipReasons = [...new Set([...testSkipReasons, ...resultSkipReasons])]
          return {
            ok: r.status === 'passed',
            status: r.status,
            ...(errorMessage ? { errorMessage } : {}),
            skipReasons
          }
        })
      })
      out.push({ title: spec.title, results })
    }
    if (suite.suites) collectSpecs(suite.suites, out)
  }
  return out
}

const allowSkipSpecs = new Set(
  (values['allow-skip'] ?? [])
    .flatMap((v) => v.split(','))
    .map((s) => s.trim())
    .filter(Boolean)
)

const manifestPath = join(__dirname, 'critical-paths.json')
const manifest = loadCriticalPathManifest(manifestPath)
const cargoTargetDir = resolve(
  values['cargo-target-dir'] ??
    process.env.CARGO_TARGET_DIR ??
    join(repoRoot, 'apps/cli-rs/target/acceptance')
)

interface StepResult {
  name: string
  category: 'checks' | 'rust' | 'desktop'
  status: 'passed' | 'failed' | 'env_fault'
  exitCode: number | null
  durationMs: number
  command: string
}

const steps: StepResult[] = []

function runStep(
  category: StepResult['category'],
  name: string,
  command: string,
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv }
): StepResult {
  const started = Date.now()
  console.log(`\n[acceptance][${category}] === ${name} ===`)
  const proc = spawnSync(command, args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    stdio: 'inherit'
  })
  const result: StepResult = {
    name,
    category,
    status: proc.status === 0 ? 'passed' : 'failed',
    exitCode: proc.status,
    durationMs: Date.now() - started,
    command: [command, ...args].join(' ')
  }
  steps.push(result)
  console.log(`[acceptance][${category}] ${name}: ${result.status} (${result.durationMs}ms)`)
  return result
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
    `${JSON.stringify({ schemaVersion: 3, roundId, roundDir, status: 'env_fault', reason: 'preflight_resources', resourceCheck, git }, null, 2)}\n`,
    'utf8'
  )
  process.exit(2)
}

// Preflight 2: build artifact presence & SHA-256 baseline (desktop suite).
const artifactsBefore = runDesktop
  ? await snapshotBuildArtifacts({
      electronDir,
      appServerBin,
      rustCliBin,
      scriptedAcpBin
    })
  : []
const missingBefore = artifactsBefore.filter((a) => !a.exists)
if (runDesktop && missingBefore.length > 0) {
  console.error('[acceptance] Preflight artifact check failed (missing or empty):')
  for (const m of missingBefore) console.error(`  - ${m.label}: ${m.path}`)
  writeFileSync(
    join(roundDir, 'summary.json'),
    `${JSON.stringify({ schemaVersion: 3, roundId, roundDir, status: 'env_fault', reason: 'preflight_missing_artifacts', artifactsBefore, git }, null, 2)}\n`,
    'utf8'
  )
  process.exit(2)
}

// Preflight 3: external backend liveness check before running desktop suite.
const externalEndpoints =
  runDesktop && externalConfig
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
      `${JSON.stringify({ schemaVersion: 3, roundId, roundDir, status: 'env_fault', reason: 'preflight_backend_unreachable', liveness, git }, null, 2)}\n`,
      'utf8'
    )
    process.exit(2)
  }
}

// Suite 1: checks (typecheck, unit tests, boundary checks) — never stops on first failure.
if (runChecks) {
  runStep(
    'checks',
    'acceptance-lib-unit-tests',
    process.execPath,
    [
      '--no-use-env-proxy',
      '--import',
      './apps/electron/scripts/node-test-ts-resolve.mjs',
      '--test',
      './apps/electron/e2e/lib/acceptance-lib.test.mts'
    ],
    { cwd: repoRoot }
  )
  runStep('checks', 'scripts-tests', 'pnpm', ['test:scripts'], { cwd: repoRoot })
  runStep('checks', 'boundary-checks', 'pnpm', ['check:boundaries'], { cwd: repoRoot })
  runStep('checks', 'lint', 'pnpm', ['lint'], { cwd: repoRoot })
  runStep('checks', 'typecheck', 'pnpm', ['typecheck'], { cwd: repoRoot })
}

// Suite 2: Rust (arch-check, affected crates, tonbo_hold parallel timing tests) — never stops on first failure.
if (runRust) {
  const rustEnv: NodeJS.ProcessEnv = {
    ...process.env,
    CARGO_TARGET_DIR: cargoTargetDir
  }
  const hasFlock = spawnSync('which', ['flock'], { stdio: 'ignore' }).status === 0
  const cargoLock = process.env.LODY_CARGO_LOCK || '/tmp/lody-next-cargo.lock'
  const runCargo = (name: string, cargoArgs: string[]) => {
    if (hasFlock) {
      return runStep('rust', name, 'flock', [cargoLock, 'cargo', ...cargoArgs], {
        cwd: join(repoRoot, 'apps/cli-rs'),
        env: rustEnv
      })
    }
    return runStep('rust', name, 'cargo', cargoArgs, {
      cwd: join(repoRoot, 'apps/cli-rs'),
      env: rustEnv
    })
  }
  runCargo('lody-arch-check', ['test', '--locked', '-p', 'lody-arch-check'])
  runCargo('lody-scripted-acp', ['test', '--locked', '-p', 'lody-scripted-acp'])
  runCargo('lody-agent-lib', ['test', '--locked', '-p', 'lody-agent', '--lib'])
  runCargo('lody-client-lib', [
    'test',
    '--locked',
    '-p',
    'lody-client',
    '--features',
    'sqlite-store',
    '--lib'
  ])
  runCargo('lody-runtime-tonbo-hold', [
    'test',
    '--locked',
    '-p',
    'lody-runtime',
    '--lib',
    'tonbo_hold'
  ])
  runCargo('lody-app-server-check', [
    'check',
    '--locked',
    '-p',
    'lody-app-server',
    '--features',
    'desktop-next,connected,dev-custody'
  ])
}

// Suite 3: Desktop E2E.
const perCase = new Map<
  string,
  {
    specFile: string
    title: string
    caseSeed: string
    passed: number
    failed: number
    skipped: number
    allowedSkip: number
    notApplicable: number
    envFault: number
    total: number
    skipReasons: string[]
    artifactDirs: string[]
    rerunCommand?: string
  }
>()

const runResults: Array<{
  specFile: string
  repeatIndex: number
  exitCode: number | null
  reportPath: string
}> = []
let envFaultReason: string | null = null

const includeScale = Boolean(values['include-scale'])
const desktopSpecs =
  specPath === 'all'
    ? manifest.specs.filter((s) => includeScale || s.lane !== 'scale').map((s) => s.file)
    : [specPath]
const unselectedSpecs =
  runDesktop && specPath === 'all' && !values.grep
    ? manifest.specs
        .filter((s) => !desktopSpecs.includes(s.file))
        .map((s) => ({
          file: s.file,
          lane: s.lane,
          expectedCases: s.expectedCases,
          ...(s.dataKind ? { dataKind: s.dataKind } : {}),
          reason:
            s.lane === 'scale'
              ? 'scale lane excluded by default under --spec all (pass --include-scale to run)'
              : 'not selected',
          ...(s.note ? { note: s.note } : {})
        }))
    : []

// Preflight 2b: verify Electron build mode matches every selected spec (fail as env_fault, not product failure).
const explicitBuildMode = values['build-mode']?.trim()
if (explicitBuildMode && explicitBuildMode !== 'cloud' && explicitBuildMode !== 'local') {
  throw new Error(`--build-mode must be "cloud" or "local", got "${explicitBuildMode}"`)
}
const detectedBuildMode = runDesktop
  ? ((explicitBuildMode as 'cloud' | 'local' | undefined) ??
    (await detectElectronBuildMode(electronDir)))
  : 'unknown'
const localElectronDir = values['local-electron-dir'] ? resolve(values['local-electron-dir']) : null
const detectedLocalBuildMode =
  runDesktop && localElectronDir ? await detectElectronBuildMode(localElectronDir) : 'unknown'
if (runDesktop && detectedBuildMode !== 'unknown') {
  const modeMismatches = desktopSpecs
    .map((file) => {
      const entry = manifest.specs.find((s) => s.file === file)
      const required = entry?.buildMode ?? 'cloud'
      return {
        file,
        required,
        actual:
          required === 'local' && localElectronDir ? detectedLocalBuildMode : detectedBuildMode
      }
    })
    .filter((m) => m.required !== m.actual)
  if (modeMismatches.length > 0) {
    console.error(
      '[acceptance] Preflight build-mode check failed (refusing to misreport mode mismatch as product failure):',
      JSON.stringify(modeMismatches)
    )
    writeFileSync(
      join(roundDir, 'summary.json'),
      `${JSON.stringify({ schemaVersion: 3, roundId, roundDir, status: 'env_fault', reason: 'preflight_build_mode_mismatch', detectedBuildMode, modeMismatches, allowedSkips: Array.from(allowSkipSpecs), git }, null, 2)}\n`,
      'utf8'
    )
    process.exit(2)
  }
}

// Preflight 2c: fail fast before running if stable-interop prerequisites are missing (unless explicitly allowed).
if (
  runDesktop &&
  desktopSpecs.includes('main-desktop-cloud-stable-interop.spec.ts') &&
  !allowSkipSpecs.has('main-desktop-cloud-stable-interop.spec.ts')
) {
  const stableCheck = checkStableInteropPrerequisites(process.env)
  if (!stableCheck.ok) {
    console.error(
      '[acceptance] Preflight stable-interop check failed (refusing to silently skip 8/12 cases). Missing:',
      JSON.stringify(stableCheck.missing)
    )
    console.error(
      `[acceptance] Build stable artifacts under LODY_STABLE_WORKTREE_DIR=${stableCheck.stableRoot} or pass --allow-skip main-desktop-cloud-stable-interop.spec.ts`
    )
    writeFileSync(
      join(roundDir, 'summary.json'),
      `${JSON.stringify({ schemaVersion: 3, roundId, roundDir, status: 'env_fault', reason: 'preflight_stable_interop_missing', stableCheck, allowedSkips: Array.from(allowSkipSpecs), git }, null, 2)}\n`,
      'utf8'
    )
    process.exit(2)
  }
}

if (runDesktop) {
  outer: for (let i = 1; i <= repeat; i += 1) {
    for (const currentSpec of desktopSpecs) {
      const reportPath = join(
        roundDir,
        `playwright-${currentSpec.replace(/[^a-z0-9]/gi, '_')}-repeat-${i}.json`
      )
      const args = [
        'test',
        join('e2e', currentSpec),
        '--workers=1',
        '--retries=0', // Retries are fixed at 0: flaky failures must surface as failures.
        '--output',
        join(roundDir, `pw-results-${currentSpec.replace(/[^a-z0-9]/gi, '_')}-r${i}`),
        '--reporter=line,json',
        ...(values.grep ? ['--grep', values.grep] : [])
      ]
      const specEntry = manifest.specs.find((s) => s.file === currentSpec)
      const specElectronDir =
        specEntry?.buildMode === 'local' && localElectronDir ? localElectronDir : electronDir
      const useXvfb = process.platform === 'linux' && !process.env.DISPLAY
      // Default to hidden ('0') on macOS (avoids stealing focus) and headed desktops;
      // default to shown ('1') under headless Linux Xvfb because Chromium throttles
      // hidden-window compositor/wheel frames (verified: two desktops (loro) 0/5 -> 5/5).
      const defaultShowWindow = useXvfb ? '1' : '0'
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        LODY_ACCEPTANCE_SEED: seed,
        LODY_ACCEPTANCE_BACKEND: backend,
        ...(externalConfigPath
          ? {
              LODY_ACCEPTANCE_EXTERNAL_CONFIG: externalConfigPath,
              LODY_E2E_CLOUD_BACKEND_FILE: externalConfigPath
            }
          : {}),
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
        LODY_E2E_APP_DIR: specElectronDir,
        PLAYWRIGHT_JSON_OUTPUT_FILE: reportPath,
        ...(replayFaultsPath ? { LODY_ACCEPTANCE_REPLAY_FAULTS: replayFaultsPath } : {}),
        LODY_E2E_SHOW_WINDOW: values['show-window']
          ? '1'
          : process.env.LODY_E2E_SHOW_WINDOW?.trim() || defaultShowWindow
      }

      const cmd = useXvfb ? 'xvfb-run' : playwrightBin
      const cmdArgs = useXvfb ? ['-a', playwrightBin, ...args] : args

      console.log(
        `\n[acceptance][desktop] ${currentSpec} round ${i}/${repeat} (seed=${seed}, backend=${backend}, retries=0)`
      )
      const proc = runStep('desktop', `${currentSpec}#r${i}`, cmd, cmdArgs, {
        cwd: electronDir,
        env
      })
      runResults.push({
        specFile: currentSpec,
        repeatIndex: i,
        exitCode: proc.exitCode,
        reportPath
      })

      let sawCaseEnvFault = false
      try {
        const report = JSON.parse(readFileSync(reportPath, 'utf8')) as PlaywrightJsonReport
        for (const spec of collectSpecs(report.suites)) {
          const mapKey = `${currentSpec}::${spec.title}`
          const entry = perCase.get(mapKey) ?? {
            specFile: currentSpec,
            title: spec.title,
            caseSeed: deriveCaseSeed(seed, spec.title),
            passed: 0,
            failed: 0,
            skipped: 0,
            allowedSkip: 0,
            notApplicable: 0,
            envFault: 0,
            total: 0,
            skipReasons: [],
            artifactDirs: []
          }
          entry.total += 1
          const specEntry = manifest.specs.find((s) => s.file === currentSpec)
          const specElectronDir =
            specEntry?.buildMode === 'local' && localElectronDir ? localElectronDir : electronDir
          const caseDir = join(roundDir, `${caseSlug(spec.title)}-r${i}`)
          const caseEnvFault = existsSync(join(caseDir, 'env-fault.json'))
          const caseNotApplicable = existsSync(join(caseDir, 'not-applicable.json'))
          let diagnosisEnvFault: string | null = null
          const diagnosisJsonPath = join(caseDir, 'diagnosis.json')
          if (existsSync(diagnosisJsonPath)) {
            try {
              const diag = JSON.parse(readFileSync(diagnosisJsonPath, 'utf8')) as {
                envFaultReason?: string | null
              }
              if (diag.envFaultReason) diagnosisEnvFault = diag.envFaultReason
            } catch {
              // Ignore unreadable diagnosis.json.
            }
          }
          const allOk = spec.results.length > 0 && spec.results.every((r) => r.ok)
          const allSkipped =
            spec.results.length > 0 && spec.results.every((r) => r.status === 'skipped')
          const caseSkipReasons = [...new Set(spec.results.flatMap((r) => r.skipReasons ?? []))]
          for (const reason of caseSkipReasons) {
            if (!entry.skipReasons.includes(reason)) entry.skipReasons.push(reason)
          }
          const skipClass = classifySkippedCase({
            specFile: currentSpec,
            hasNotApplicableMarker: caseNotApplicable,
            allSkipped,
            allowSkipSpecs
          })
          if (caseEnvFault || diagnosisEnvFault) {
            entry.envFault += 1
            entry.artifactDirs.push(caseDir)
            sawCaseEnvFault = true
            proc.status = 'env_fault'
            envFaultReason ??= diagnosisEnvFault ?? `backend_env_fault_in_case:${spec.title}`
          } else if (skipClass === 'not_applicable') {
            entry.notApplicable += 1
            entry.artifactDirs.push(caseDir)
          } else if (skipClass === 'allowed_skip') {
            entry.allowedSkip += 1
          } else if (skipClass === 'skipped') {
            entry.skipped += 1
          } else if (allOk) {
            entry.passed += 1
          } else {
            entry.failed += 1
            entry.artifactDirs.push(caseDir)
            entry.rerunCommand ??= formatRerunCommand({
              seed,
              backend,
              externalConfigPath,
              spec: currentSpec,
              grep: spec.title,
              appServerBin,
              rustCliBin,
              scriptedAcpBin,
              electronDir: specElectronDir,
              commit: git.commit,
              replayFaultsPath: existsSync(join(caseDir, 'fault-sequence.json'))
                ? join(caseDir, 'fault-sequence.json')
                : undefined
            })
            // Guarantee non-empty failure artifacts even if Playwright killed the worker before catch/finally ran.
            mkdirSync(caseDir, { recursive: true })
            if (!existsSync(join(caseDir, 'repro.txt'))) {
              writeFileSync(join(caseDir, 'repro.txt'), `${entry.rerunCommand}\n`, 'utf8')
            }
            if (!existsSync(join(caseDir, 'environment.json'))) {
              writeFileSync(
                join(caseDir, 'environment.json'),
                `${JSON.stringify(collectEnvironmentInfo({ seed, backend, spec: currentSpec, caseTitle: spec.title, git }), null, 2)}\n`,
                'utf8'
              )
            }
            if (!existsSync(join(caseDir, 'diagnosis.md'))) {
              const statuses = spec.results.map((r) => r.status).join(', ')
              const errorText = spec.results
                .map((r) => r.errorMessage)
                .filter((m): m is string => Boolean(m))
                .join('\n\n')
              const errorSection = errorText
                ? `\n## Failure Error\n\n\`\`\`text\n${errorText}\n\`\`\`\n`
                : ''
              writeFileSync(
                join(caseDir, 'diagnosis.md'),
                `# Failure Diagnosis (Runner Fallback)\n\n- Case: ${spec.title}\n- Playwright statuses: ${statuses || 'unknown'}\n- Note: Test body did not complete in-process archiving (e.g. hard timeout, worker termination, or unmigrated spec).\n${errorSection}\n## Repro Command\n\n\`\`\`bash\n${entry.rerunCommand}\n\`\`\`\n`,
                'utf8'
              )
            }
          }
          perCase.set(mapKey, entry)
        }
      } catch {
        // Report may be missing if Playwright aborted before writing JSON.
      }

      if (externalEndpoints.length > 0) {
        const afterLiveness = await checkBackendLiveness(externalEndpoints)
        if (!afterLiveness.ok) {
          envFaultReason ??= 'external_backend_died_after_spec'
          console.error('[acceptance] External backend died; stopping desktop suite immediately.')
          sawCaseEnvFault = true
        }
      }
      if (sawCaseEnvFault) break outer
    }
  }
}

// Post-run build artifact integrity check.
const artifactsAfter = runDesktop
  ? await snapshotBuildArtifacts({
      electronDir,
      appServerBin,
      rustCliBin,
      scriptedAcpBin
    })
  : []
const artifactDiff = runDesktop
  ? diffBuildArtifacts(artifactsBefore, artifactsAfter)
  : { missingBefore: [], missingAfter: [], changed: [] }
if (artifactDiff.missingAfter.length > 0 || artifactDiff.changed.length > 0) {
  envFaultReason ??= 'build_artifacts_changed_or_missing_mid_run'
  console.error(
    '[acceptance] Build artifacts changed or went missing during the run:',
    JSON.stringify(artifactDiff)
  )
}

const cases = Array.from(perCase.values()).map((c) => ({
  ...c,
  status: (c.envFault > 0
    ? 'env_fault'
    : c.failed > 0
      ? 'failed'
      : c.skipped > 0
        ? 'skipped'
        : c.allowedSkip > 0 && c.passed === 0
          ? 'allowed_skip'
          : c.notApplicable > 0 && c.passed === 0
            ? 'not_applicable'
            : c.passed === c.total
              ? 'passed'
              : 'failed') as
    | 'passed'
    | 'failed'
    | 'env_fault'
    | 'not_applicable'
    | 'skipped'
    | 'allowed_skip'
}))

const untested = cases
  .filter((c) => c.skipped > 0 || c.allowedSkip > 0 || c.notApplicable > 0)
  .map((c) => ({
    specFile: c.specFile,
    title: c.title,
    status: c.status,
    count: c.skipped + c.allowedSkip + c.notApplicable,
    allowed: c.skipped === 0 && (c.allowedSkip > 0 || c.notApplicable > 0),
    reason:
      c.skipReasons.length > 0
        ? c.skipReasons.join('; ')
        : c.status === 'not_applicable'
          ? 'marked not-applicable.json'
          : 'skipped without explicit reason'
  }))
const untestedTotalCount = untested.reduce((sum, u) => sum + u.count, 0)

// Evaluate critical-path coverage and spec case-count integrity (when not filtered by --grep).
const executedSpecs = new Map<
  string,
  Array<{
    title: string
    status: 'passed' | 'failed' | 'env_fault' | 'not_applicable' | 'skipped' | 'allowed_skip'
  }>
>()
for (const c of cases) {
  const list = executedSpecs.get(c.specFile) ?? []
  list.push({ title: c.title, status: c.status })
  executedSpecs.set(c.specFile, list)
}
const coverage = runDesktop
  ? evaluateCriticalPathCoverage({
      manifest,
      executedSpecs,
      activeBackend: backend,
      allowSkipSpecs
    })
  : null
const countMismatches = runDesktop && !values.grep ? (coverage?.specCountMismatches ?? []) : []
if (countMismatches.length > 0) {
  console.error(
    '[acceptance] Executed case count mismatch vs critical-paths.json:',
    JSON.stringify(countMismatches)
  )
}

const anyUnregisteredSkip = cases.some((c) => c.status === 'skipped')
const anyStepFailed = steps.some((s) => s.status === 'failed')
const anyFailed =
  cases.some((c) => c.status === 'failed') ||
  anyUnregisteredSkip ||
  countMismatches.length > 0 ||
  anyStepFailed ||
  (!envFaultReason && runResults.some((r) => r.exitCode !== 0))
const overallStatus = envFaultReason ? 'env_fault' : anyFailed ? 'failed' : 'passed'

const summary = {
  schemaVersion: 3,
  suite,
  roundId,
  roundDir,
  startedAt,
  completedAt: new Date().toISOString(),
  seed,
  backend,
  retries: 0,
  repeat,
  spec: specPath,
  includeScale,
  grep: values.grep ?? null,
  allowedSkips: Array.from(allowSkipSpecs),
  unselectedSpecs,
  git,
  binaries: { appServerBin, rustCliBin, scriptedAcpBin, electronDir },
  cargoTargetDir,
  replayFaultsPath: replayFaultsPath ?? null,
  resourceCheck,
  artifactsBefore,
  artifactsAfter,
  artifactDiff,
  envFaultReason,
  steps,
  coverage,
  countMismatches,
  untested,
  untestedTotalCount,
  environment: collectEnvironmentInfo({ seed, backend, suite }),
  status: overallStatus,
  cases,
  runs: runResults
}

writeFileSync(join(roundDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8')

console.log('\n[acceptance] Steps:')
console.table(
  steps.map((s) => ({ category: s.category, name: s.name, status: s.status, ms: s.durationMs }))
)
if (cases.length > 0) {
  console.log('\n[acceptance] Desktop Cases:')
  console.table(
    cases.map((c) => ({
      spec: c.specFile,
      case: c.title,
      seed: c.caseSeed,
      passed: `${c.passed}/${c.total}`,
      skipped: c.skipped,
      allowedSkip: c.allowedSkip,
      notApplicable: c.notApplicable,
      envFault: c.envFault,
      status: c.status
    }))
  )
}
if (untested.length > 0) {
  console.log(`\n[acceptance] Untested / Skipped (${untestedTotalCount} total):`)
  console.table(untested)
}
if (unselectedSpecs.length > 0) {
  console.log(`\n[acceptance] Unselected specs (not run, ${unselectedSpecs.length}):`)
  console.table(unselectedSpecs)
}
if (coverage) {
  console.log(
    `\n[acceptance] Critical-path coverage: ${coverage.coveredCells}/${coverage.applicableCells} applicable covered (${coverage.notApplicableCells} not_applicable, ${coverage.mappedCells} mapped, ${coverage.gaps.length} gaps)`
  )
}
for (const c of cases) {
  if (c.status === 'failed' && c.rerunCommand) {
    console.error(`[acceptance] FAILED: ${c.specFile} :: ${c.title}`)
    console.error(`[acceptance]   Rerun: ${c.rerunCommand}`)
  } else if (c.status === 'skipped') {
    console.error(
      `[acceptance] UNTESTED (FAIL): ${c.specFile} :: ${c.title} (${c.skipReasons.join('; ') || 'unregistered skip'})`
    )
  } else if (c.status === 'allowed_skip') {
    console.error(
      `[acceptance] ALLOWED_SKIP: ${c.specFile} :: ${c.title} (${c.skipReasons.join('; ') || 'allowed by --allow-skip'})`
    )
  } else if (c.status === 'not_applicable') {
    console.error(
      `[acceptance] NOT_APPLICABLE: ${c.specFile} :: ${c.title} (not counted as pass or failure)`
    )
  } else if (c.status === 'env_fault') {
    console.error(
      `[acceptance] ENV_FAULT: ${c.specFile} :: ${c.title} (not counted as product failure or pass)`
    )
  }
}
if (envFaultReason) {
  console.error(`[acceptance] Stopped due to environment fault: ${envFaultReason}`)
}
console.log(`[acceptance] Summary written to ${join(roundDir, 'summary.json')}`)
process.exit(envFaultReason ? 2 : anyFailed ? 1 : 0)
