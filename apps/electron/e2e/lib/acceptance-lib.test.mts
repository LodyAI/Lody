import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https'
import { createConnection, createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  buildMergedTimeline,
  escapePlaywrightGrep,
  formatRerunCommand,
  readAcpEventsFile,
  renderDiagnosisMarkdown,
  waitForCondition
} from './diagnostics.mts'
import { evaluateCriticalPathCoverage, loadCriticalPathManifest } from './critical-paths.mts'
import { assertMessageSendChannel, evaluateMessageSendChannel } from './channel-assertions.mts'
import {
  createExternalTunnelProxyGroup,
  invokeExternalControlCommand,
  loadExternalBackendConfig,
  provisionExternalAccount,
  resolveExternalBackendConfigPath,
  signInAndResolvePlaintextWorkspace
} from './external-backend.mts'
import { createFaultProxy } from './fault-proxy.mts'
import {
  checkBackendLiveness,
  checkSystemResources,
  diffBuildArtifacts,
  parseDarwinVmStatAvailableMb,
  snapshotBuildArtifacts
} from './preflight.mts'
import { buildIsolatedDaemonEnv } from '../../../cli-rs/parity-e2e/harness.mts'
import { redactText, redactValue, sanitizeRequestPath } from './redact.mts'
import { createSeededRng, deriveCaseSeed, deriveUniqueRunSlug } from './rng.mts'

test('per-case seed is identical whether run alone or in a suite and PRNG is deterministic', () => {
  const s1 = deriveCaseSeed('round-42', 'offline create session')
  const s2 = deriveCaseSeed('round-42', 'offline create session')
  const s3 = deriveCaseSeed('round-42', 'other case')
  assert.equal(s1, s2)
  assert.notEqual(s1, s3)

  const a = createSeededRng(s1)
  const b = createSeededRng(s1)
  assert.equal(a.uuid(), b.uuid())
  assert.equal(a.token('offline'), b.token('offline'))
  assert.deepEqual(a.shuffle([1, 2, 3, 4, 5]), b.shuffle([1, 2, 3, 4, 5]))
})

test('redaction strips tokens, passwords, cookies, query secrets, and emails', () => {
  const raw =
    'Authorization: Bearer abcdefghij123456 token=lody_cli_0123456789abcdef email=alice@example.com {"password":"secret-value","nested":{"apiKey":"k-123"}}'
  const out = redactText(raw)
  assert.ok(!out.includes('abcdefghij123456'))
  assert.ok(!out.includes('lody_cli_0123456789abcdef'))
  assert.ok(!out.includes('alice@example.com'))
  assert.ok(!out.includes('secret-value'))
  assert.ok(out.includes('[REDACTED_EMAIL]'))

  assert.equal(
    sanitizeRequestPath('/api/stream?cursor=12&token=supersecret&foo=bar'),
    '/api/stream?cursor=12&token=[REDACTED_TOKEN]&foo=bar'
  )

  const redacted = redactValue({
    email: 'bob@example.org',
    password: 'pw',
    nested: { cliToken: 'lody_cli_zzzzzzzz', ok: true }
  }) as Record<string, unknown>
  assert.equal(redacted.email, '[REDACTED_EMAIL]')
  assert.equal(redacted.password, '[REDACTED_PASSWORD]')
  assert.deepEqual(redacted.nested, { cliToken: '[REDACTED_TOKEN]', ok: true })
})

test('FaultProxy uses kernel-assigned port, logs requests without secrets, and triggers/replays by event count', async () => {
  const hits: string[] = []
  const upstream = createHttpServer((req, res) => {
    hits.push(req.url ?? '/')
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
  })
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const addr = upstream.address()
  assert.ok(addr && typeof addr !== 'string')

  const proxy = await createFaultProxy(() => addr.port, {
    initialRules: [
      {
        id: 'drop-2nd-submit',
        match: { method: 'POST', pathPrefix: '/api/mutation' },
        afterCount: 2,
        count: 1,
        action: 'http_503'
      }
    ]
  })
  try {
    assert.ok(proxy.port > 0)
    const r1 = await fetch(`${proxy.url}/api/mutation?token=secret123`, { method: 'POST' })
    const r2 = await fetch(`${proxy.url}/api/mutation?token=secret123`, { method: 'POST' })
    const r3 = await fetch(`${proxy.url}/api/mutation?token=secret123`, { method: 'POST' })
    assert.equal(r1.status, 200)
    assert.equal(r2.status, 503)
    assert.equal(r3.status, 200)
    assert.equal(hits.length, 2)

    const reqLog = proxy.getRequestLog()
    assert.equal(reqLog.length, 3)
    assert.ok(reqLog.every((entry) => !entry.path.includes('secret123')))
    assert.equal(reqLog[1]!.faultAction, 'rule:drop-2nd-submit:http_503')

    const recorded = proxy.getFaultLog()
    assert.equal(recorded.length, 1)
    assert.equal(recorded[0]!.matchCount, 2)

    // Replay on a fresh proxy should fail the 2nd matching POST identically.
    const replayProxy = await createFaultProxy(() => addr.port)
    try {
      replayProxy.loadReplay(recorded)
      assert.equal((await fetch(`${replayProxy.url}/api/mutation`, { method: 'POST' })).status, 200)
      assert.equal((await fetch(`${replayProxy.url}/api/mutation`, { method: 'POST' })).status, 503)
      assert.equal((await fetch(`${replayProxy.url}/api/mutation`, { method: 'POST' })).status, 200)
    } finally {
      await replayProxy.close()
    }
  } finally {
    await proxy.close()
    await new Promise<void>((resolve) => upstream.close(() => resolve()))
  }
})

test('merged timeline identifies session-new stall when input/submit succeeded and prompt-start never arrived', () => {
  const base = 1_700_000_000_000
  const { events, diagnosis } = buildMergedTimeline({
    referenceTsMs: base + 42_000,
    uiEvents: [
      {
        tsMs: base,
        tsIso: new Date(base).toISOString(),
        source: 'ui',
        stage: 'ui_send_click',
        sessionId: 'sess-1',
        marker: 'new-offline'
      }
    ],
    daemonLines: [
      JSON.stringify({
        timestamp: new Date(base + 200).toISOString(),
        target: 'lody_diagnostics::pipeline',
        fields: {
          stage: 'input_submit',
          session_id: 'sess-1',
          input_id: 'inp-1',
          receipt: 'Accepted'
        }
      })
    ],
    acpEvents: [{ ts_ms: base + 1_000, pid: 100, event: 'session-new', session_id: 'acp-sess-1' }]
  })

  assert.equal(events.length, 3)
  assert.ok(diagnosis.summary.includes('session-new'))
  assert.ok(diagnosis.summary.includes('41.0s'))
  assert.ok(diagnosis.primaryStall?.missingStages.includes('prompt-start'))
})

test('merged timeline keeps distinct ui_send_click messages on the same session separate and prefers ui_send_click stalls over bare session-new', () => {
  const base = 1_700_000_000_000
  const { diagnosis } = buildMergedTimeline({
    referenceTsMs: base + 30_000,
    uiEvents: [
      {
        tsMs: base,
        tsIso: new Date(base).toISOString(),
        source: 'ui',
        stage: 'ui_send_click',
        sessionId: 'sess-1',
        marker: 'msg-1'
      },
      {
        tsMs: base + 2_000,
        tsIso: new Date(base + 2_000).toISOString(),
        source: 'ui',
        stage: 'ui_reply_visible',
        sessionId: 'sess-1',
        marker: 'msg-1'
      },
      {
        tsMs: base + 5_000,
        tsIso: new Date(base + 5_000).toISOString(),
        source: 'ui',
        stage: 'ui_send_click',
        sessionId: 'sess-1',
        marker: 'msg-2'
      }
    ],
    daemonLines: [
      JSON.stringify({
        timestamp: new Date(base + 100).toISOString(),
        target: 'lody_diagnostics::pipeline',
        fields: { stage: 'acp_prompt_send', session_id: 'sess-1', input_id: 'inp-1' }
      })
    ],
    acpEvents: [
      { ts_ms: base + 50, pid: 100, event: 'session-new', session_id: 'title-sess-1' },
      {
        ts_ms: base + 200,
        pid: 100,
        event: 'prompt-start',
        session_id: 'acp-sess-1',
        marker: 'msg-1'
      },
      {
        ts_ms: base + 400,
        pid: 100,
        event: 'prompt-end',
        session_id: 'acp-sess-1',
        marker: 'msg-1'
      }
    ]
  })
  assert.equal(diagnosis.primaryStall?.correlationKey, 'msg-2')
  assert.equal(diagnosis.primaryStall?.lastStage, 'ui_send_click')
  assert.ok(diagnosis.primaryStall?.missingStages.includes('prompt-start'))
})

test('waitForCondition timeout reports what was waited for and actual state snapshot', async () => {
  await assert.rejects(
    () =>
      waitForCondition('ACP prompt-start for marker=m1', () => false, {
        timeoutMs: 30,
        pollMs: 10,
        getState: () => ({ lastAcpEvent: 'session-new', offline: false })
      }),
    (err: Error) => {
      assert.ok(err.message.includes('ACP prompt-start for marker=m1'))
      assert.ok(err.message.includes('session-new'))
      assert.ok(err.message.includes('budget 30ms'))
      return true
    }
  )
})

test('formatRerunCommand contains seed, backend, spec, grep, binaries, commit, and replay path', () => {
  const cmd = formatRerunCommand({
    seed: 'seed-123',
    backend: 'mock',
    spec: 'main-desktop-cloud-recovery.spec.ts',
    grep: 'a new conversation started before a disconnect is delivered exactly once',
    appServerBin: '/bins/lody-app-server',
    rustCliBin: '/bins/lody',
    scriptedAcpBin: '/bins/lody-scripted-acp',
    electronDir: '/app/electron',
    commit: '5dec082a7f',
    replayFaultsPath: '/artifacts/fault-sequence.json'
  })
  for (const part of [
    '--seed',
    'seed-123',
    '--backend',
    'mock',
    '--spec',
    'main-desktop-cloud-recovery.spec.ts',
    '--grep',
    '--app-server-bin',
    '--rust-cli-bin',
    '--scripted-acp-bin',
    '--electron-dir',
    '--commit',
    '5dec082a7f',
    '--replay-faults',
    '/artifacts/fault-sequence.json'
  ]) {
    assert.ok(cmd.includes(part), `missing ${part} in ${cmd}`)
  }
})

test('external config loader validates required fields and provisions fresh account via accountCommand', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-ext-cfg-'))
  try {
    const caFile = join(dir, 'ca.pem')
    writeFileSync(caFile, 'DUMMY-CA', 'utf8')
    const cfgPath = join(dir, 'external.json')
    writeFileSync(
      cfgPath,
      JSON.stringify({
        web: 'https://127.0.0.1:4100',
        convex: 'https://127.0.0.1:4101',
        auth: 'https://127.0.0.1:4102',
        streams: 'https://127.0.0.1:4103',
        worker: 'https://127.0.0.1:4104',
        caFile,
        accountCommand: [
          process.execPath,
          '-e',
          'console.log(JSON.stringify({email:"fresh@lody.test",password:"pw-1"}))'
        ]
      }),
      'utf8'
    )
    const cfg = loadExternalBackendConfig(cfgPath)
    assert.equal(cfg.convex, 'https://127.0.0.1:4101')
    const acc = await provisionExternalAccount(cfg)
    assert.equal(acc.source, 'command')
    assert.equal(acc.email, 'fresh@lody.test')
    assert.equal(acc.password, 'pw-1')

    const cmd = formatRerunCommand({
      seed: 's1',
      backend: 'external',
      externalConfigPath: cfgPath,
      spec: 'main-desktop-cloud.spec.ts',
      grep: 'case',
      appServerBin: '/a',
      rustCliBin: '/b',
      scriptedAcpBin: '/c',
      electronDir: '/d',
      commit: 'abc'
    })
    assert.ok(cmd.includes('--external-config'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('external 4-port TCP passthrough proxy drops all 4 endpoints together and supports offline switch', async () => {
  const servers: ReturnType<typeof createNetServer>[] = []
  const ports: number[] = []
  for (let i = 0; i < 4; i += 1) {
    const s = createNetServer((sock) => {
      sock.on('data', (chunk) => sock.write(chunk))
    })
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve))
    const addr = s.address()
    assert.ok(addr && typeof addr !== 'string')
    servers.push(s)
    ports.push(addr.port)
  }

  const tunnel = await createExternalTunnelProxyGroup({
    convex: `https://127.0.0.1:${ports[0]}`,
    auth: `https://127.0.0.1:${ports[1]}`,
    streams: `https://127.0.0.1:${ports[2]}`,
    worker: `https://127.0.0.1:${ports[3]}`
  })
  try {
    assert.equal(new Set(Object.values(tunnel.ports)).size, 4)
    // Verify live check sees all 4 upstream endpoints alive.
    const live = await checkBackendLiveness([
      { name: 'convex', url: tunnel.urls.convex },
      { name: 'auth', url: tunnel.urls.auth },
      { name: 'streams', url: tunnel.urls.streams },
      { name: 'worker', url: tunnel.urls.worker }
    ])
    assert.equal(live.ok, true)

    tunnel.setOffline(true, 'simultaneous-cut')
    assert.equal(tunnel.isOffline(), true)
    const { createConnection } = await import('node:net')
    for (const key of ['convex', 'auth', 'streams', 'worker'] as const) {
      await new Promise<void>((resolve) => {
        const sock = createConnection({ host: '127.0.0.1', port: tunnel.ports[key] })
        sock.once('close', () => resolve())
        sock.once('error', () => resolve())
      })
    }
    assert.ok(tunnel.getDroppedOrRejected() >= 4)
    assert.equal(tunnel.getFaultLog().length, 1)
  } finally {
    await tunnel.close()
    await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))))
  }
})

test('external sign-in resolves default plaintext workspace and rejects non-plaintext', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-ext-auth-'))
  let mode = 'plaintext'
  let seenOrigin = ''
  const authServer = createHttpServer((req, res) => {
    seenOrigin = String(req.headers.origin ?? '')
    if (req.url === '/api/auth/sign-in/email' && req.method === 'POST') {
      res
        .writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': 'better-auth.session_token=tok123; Path=/; HttpOnly'
        })
        .end(JSON.stringify({ user: { id: 'user-1' } }))
      return
    }
    if (req.url === '/api/auth/organization/list' && req.method === 'GET') {
      assert.ok(String(req.headers.cookie ?? '').includes('better-auth.session_token=tok123'))
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify([{ id: 'org-1', slug: 'ws-one', contentMode: mode }]))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => authServer.listen(0, '127.0.0.1', resolve))
  const addr = authServer.address()
  assert.ok(addr && typeof addr !== 'string')
  const caFile = join(dir, 'ca.pem')
  writeFileSync(caFile, 'DUMMY-CA', 'utf8')
  try {
    const ws = await signInAndResolvePlaintextWorkspace({
      authUrl: `http://127.0.0.1:${addr.port}`,
      webOrigin: 'https://127.0.0.1:4100',
      caFile,
      email: 'u@lody.test',
      password: 'pw'
    })
    assert.equal(seenOrigin, 'https://127.0.0.1:4100')
    assert.deepEqual(ws, {
      workspaceId: 'org-1',
      workspaceSlug: 'ws-one',
      contentMode: 'plaintext',
      userId: 'user-1'
    })

    mode = 'encrypted'
    await assert.rejects(
      () =>
        signInAndResolvePlaintextWorkspace({
          authUrl: `http://127.0.0.1:${addr.port}`,
          webOrigin: 'https://127.0.0.1:4100',
          caFile,
          email: 'u@lody.test',
          password: 'pw'
        }),
      /plaintext/
    )
  } finally {
    await new Promise<void>((resolve) => authServer.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('preflight artifact hash snapshot detects missing or modified build outputs and resource thresholds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-preflight-'))
  try {
    const electronDir = join(dir, 'electron')
    mkdirSync(join(electronDir, 'out/main'), { recursive: true })
    mkdirSync(join(electronDir, 'out/preload'), { recursive: true })
    mkdirSync(join(electronDir, 'out/renderer'), { recursive: true })
    mkdirSync(join(electronDir, 'src/renderer/src/generated/lody-next-wasm'), { recursive: true })
    writeFileSync(join(electronDir, 'out/main/index.js'), 'main-v1')
    writeFileSync(join(electronDir, 'out/preload/index.js'), 'preload-v1')
    writeFileSync(join(electronDir, 'out/renderer/index.html'), '<html></html>')
    writeFileSync(
      join(electronDir, 'src/renderer/src/generated/lody-next-wasm/lody_next_wasm_bg.wasm'),
      'wasm'
    )
    const binA = join(dir, 'lody-app-server')
    const binB = join(dir, 'lody')
    const binC = join(dir, 'lody-scripted-acp')
    writeFileSync(binA, 'a')
    writeFileSync(binB, 'b')
    writeFileSync(binC, 'c')

    const before = await snapshotBuildArtifacts({
      electronDir,
      appServerBin: binA,
      rustCliBin: binB,
      scriptedAcpBin: binC
    })
    assert.equal(
      before.every((x) => x.exists),
      true
    )

    // Mutate one file and delete another mid-run.
    writeFileSync(join(electronDir, 'out/main/index.js'), 'main-v2')
    rmSync(binC)
    const after = await snapshotBuildArtifacts({
      electronDir,
      appServerBin: binA,
      rustCliBin: binB,
      scriptedAcpBin: binC
    })
    const diff = diffBuildArtifacts(before, after)
    assert.equal(diff.missingBefore.length, 0)
    assert.equal(diff.missingAfter.length, 1)
    assert.equal(diff.changed.length, 2)

    const lowMem = checkSystemResources({
      diskPath: dir,
      minFreeMemMb: 999_999_999,
      minFreeDiskMb: 1
    })
    assert.equal(lowMem.ok, false)
    assert.ok(lowMem.issues.some((i) => i.includes('memory')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('critical-path manifest reports coverage gaps and spec count mismatches', () => {
  const manifest = loadCriticalPathManifest(join(import.meta.dirname, '..', 'critical-paths.json'))
  assert.ok(manifest.specs.length >= 17)
  assert.ok(manifest.paths.length >= 10)

  const executedSpecs = new Map<
    string,
    Array<{ title: string; status: 'passed' | 'failed' | 'env_fault' }>
  >([
    [
      'main-desktop-cloud-recovery.spec.ts',
      [
        { title: 'cloud disconnect and fault recovery: roost session', status: 'passed' },
        { title: 'cloud disconnect and fault recovery: legacy loro session', status: 'passed' }
      ]
    ]
  ])
  const report = evaluateCriticalPathCoverage({
    manifest,
    executedSpecs,
    activeBackend: 'mock'
  })
  assert.ok(report.coveredCells >= 2)
  assert.ok(report.gaps.length > 0)
  // Expected 9 cases in recovery spec, only 2 executed -> must report mismatch.
  assert.deepEqual(report.specCountMismatches, [
    { file: 'main-desktop-cloud-recovery.spec.ts', expected: 9, actual: 2, executed: 2 }
  ])
})

test('critical-path manifest excludes not_applicable cells from denominator and keeps external mapped cells not_run on mock', () => {
  const manifest = loadCriticalPathManifest(join(import.meta.dirname, '..', 'critical-paths.json'))
  const report = evaluateCriticalPathCoverage({
    manifest,
    executedSpecs: new Map([
      [
        'main-desktop-cloud-recovery.spec.ts',
        [
          {
            title:
              'approvals in a legacy loro conversation survive a disconnect and reach the agent',
            status: 'passed'
          },
          {
            title:
              'a new legacy loro conversation started before a disconnect is delivered exactly once',
            status: 'passed'
          }
        ]
      ]
    ]),
    activeBackend: 'mock'
  })

  // daily_pages_and_parity/loro is marked notApplicable on both mock and external.
  assert.equal(report.notApplicableCells, 2)
  assert.equal(report.applicableCells, report.totalCells - 2)
  assert.equal(
    report.gaps.some((g) => g.pathId === 'daily_pages_and_parity' && g.format === 'loro'),
    false
  )

  // offline_new_conversation/loro & approvals_across_disconnect/loro are covered on mock.
  assert.equal(
    report.gaps.some(
      (g) => g.pathId === 'offline_new_conversation' && g.format === 'loro' && g.backend === 'mock'
    ),
    false
  )
  assert.equal(
    report.gaps.some(
      (g) =>
        g.pathId === 'approvals_across_disconnect' && g.format === 'loro' && g.backend === 'mock'
    ),
    false
  )

  // External mapped cells must remain not_run when running mock.
  const extRecoveryGap = report.gaps.find(
    (g) => g.pathId === 'disconnect_recovery' && g.format === 'roost' && g.backend === 'external'
  )
  assert.equal(extRecoveryGap?.reason, 'not_run')

  // fork_and_errors/external is now mapped (remains not_run on mock).
  const extForkGap = report.gaps.find(
    (g) => g.pathId === 'fork_and_errors' && g.format === 'roost' && g.backend === 'external'
  )
  assert.equal(extForkGap?.reason, 'not_run')

  // Unmapped external cells must explain which interface is missing.
  const extStableGap = report.gaps.find(
    (g) => g.pathId === 'stable_interop' && g.format === 'roost' && g.backend === 'external'
  )
  assert.equal(extStableGap?.reason, 'unmapped')
  assert.ok(extStableGap?.detail?.includes('LODY_STABLE_WORKTREE_DIR'))

  // daily_gaps expectedCases matches roost + loro tests (2), and large-real is marked synthetic_scale.
  assert.equal(
    manifest.specs.find((s) => s.file === 'main-desktop-cloud-daily-gaps.spec.ts')?.expectedCases,
    2
  )
  assert.equal(
    manifest.specs.find((s) => s.file === 'main-desktop-cloud-large-real.spec.ts')?.dataKind,
    'synthetic_scale'
  )
})

test('preflight checks stable-interop artifacts and classifies unregistered skips as failures', async () => {
  const { checkStableInteropPrerequisites, classifySkippedCase } = await import('./preflight.mts')
  const tmp = mkdtempSync(join(tmpdir(), 'lody-stable-prereq-'))
  try {
    const missingBoth = checkStableInteropPrerequisites({ LODY_STABLE_WORKTREE_DIR: tmp })
    assert.equal(missingBoth.ok, false)
    assert.equal(missingBoth.missing.length, 2)

    mkdirSync(join(tmp, 'apps/cli/dist-dev'), { recursive: true })
    writeFileSync(join(tmp, 'apps/cli/dist-dev/index.js'), 'cli')
    const missingElectron = checkStableInteropPrerequisites({ LODY_STABLE_WORKTREE_DIR: tmp })
    assert.equal(missingElectron.ok, false)
    assert.equal(missingElectron.missing.length, 1)
    assert.equal(missingElectron.missing[0]!.label, 'stable-electron-main')

    mkdirSync(join(tmp, 'apps/electron/out/main'), { recursive: true })
    writeFileSync(join(tmp, 'apps/electron/out/main/index.js'), 'main')
    const ok = checkStableInteropPrerequisites({ LODY_STABLE_WORKTREE_DIR: tmp })
    assert.equal(ok.ok, true)
    assert.equal(ok.missing.length, 0)

    const spec = 'main-desktop-cloud-stable-interop.spec.ts'
    assert.equal(
      classifySkippedCase({
        specFile: spec,
        hasNotApplicableMarker: false,
        allSkipped: true,
        allowSkipSpecs: new Set()
      }),
      'skipped'
    )
    assert.equal(
      classifySkippedCase({
        specFile: spec,
        hasNotApplicableMarker: false,
        allSkipped: true,
        allowSkipSpecs: new Set([spec])
      }),
      'allowed_skip'
    )
    assert.equal(
      classifySkippedCase({
        specFile: spec,
        hasNotApplicableMarker: true,
        allSkipped: true,
        allowSkipSpecs: new Set()
      }),
      'not_applicable'
    )
    assert.equal(
      classifySkippedCase({
        specFile: spec,
        hasNotApplicableMarker: false,
        allSkipped: false,
        allowSkipSpecs: new Set()
      }),
      null
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('critical-path coverage fails specCountMismatches when skipped cases reduce executed count', () => {
  const manifest = loadCriticalPathManifest(join(import.meta.dirname, '..', 'critical-paths.json'))
  const specFile = 'main-desktop-cloud-stable-interop.spec.ts'
  const results: Array<{
    title: string
    status: 'passed' | 'skipped' | 'allowed_skip'
  }> = [
    ...Array.from({ length: 4 }, (_, i) => ({
      title: `case-${i}`,
      status: 'passed' as const
    })),
    ...Array.from({ length: 8 }, (_, i) => ({
      title: `skip-${i}`,
      status: 'skipped' as const
    }))
  ]
  const report = evaluateCriticalPathCoverage({
    manifest,
    executedSpecs: new Map([[specFile, results]]),
    activeBackend: 'mock'
  })
  const mismatch = report.specCountMismatches.find((m) => m.file === specFile)
  assert.ok(mismatch)
  assert.equal(mismatch.expected, 12)
  assert.equal(mismatch.actual, 12)
  assert.equal(mismatch.executed, 4)

  const allowedReport = evaluateCriticalPathCoverage({
    manifest,
    executedSpecs: new Map([
      [
        specFile,
        results.map((r) => (r.status === 'skipped' ? { ...r, status: 'allowed_skip' as const } : r))
      ]
    ]),
    activeBackend: 'mock',
    allowSkipSpecs: new Set([specFile])
  })
  assert.equal(
    allowedReport.specCountMismatches.some((m) => m.file === specFile),
    false
  )
})

test('resolveExternalBackendConfigPath honors explicit flag, LODY_ACCEPTANCE_EXTERNAL_CONFIG, and LODY_E2E_CLOUD_BACKEND_FILE', () => {
  assert.equal(resolveExternalBackendConfigPath('/explicit.json', {}), '/explicit.json')
  assert.equal(
    resolveExternalBackendConfigPath(undefined, { LODY_ACCEPTANCE_EXTERNAL_CONFIG: '/acc.json' }),
    '/acc.json'
  )
  assert.equal(
    resolveExternalBackendConfigPath(undefined, { LODY_E2E_CLOUD_BACKEND_FILE: '/real.json' }),
    '/real.json'
  )
  assert.equal(resolveExternalBackendConfigPath(undefined, {}), undefined)
})

test('message send channel assertion rejects silent legacy fallbacks on plain text and tags allowed rich fallbacks', () => {
  const rpcLine = (method: string, op = '', sessionId = 's1') =>
    JSON.stringify({
      target: 'lody_app_server::router_dispatch',
      message: 'rpc completed',
      method,
      session_id: sessionId,
      fields: op ? { op } : {}
    })

  // Plain-text send using input/submit passes even alongside unrelated metadata desktopWorkspace.commit.
  const ok = assertMessageSendChannel({
    daemonLines: [
      rpcLine('client/execute', 'desktopWorkspace.commit', ''),
      rpcLine('input/submit', '', 's1')
    ],
    sessionId: 's1',
    kind: 'plain',
    label: 'plain-ok'
  })
  assert.equal(ok.status, 'ok')
  assert.equal(ok.usedInputSubmit, true)

  // Plain-text send that skips input/submit and commits via desktopWorkspace.commit must fail.
  assert.throws(
    () =>
      assertMessageSendChannel({
        daemonLines: [rpcLine('client/execute', 'desktopWorkspace.commit', 's1')],
        sessionId: 's1',
        kind: 'plain',
        label: 'no-role-regression'
      }),
    /no-role-regression.*desktopWorkspace\.commit/
  )

  // Plain-text send calling roostAcceptUserTurn must fail even if input/submit also appeared.
  assert.throws(
    () =>
      assertMessageSendChannel({
        daemonLines: [
          rpcLine('input/submit', '', 's1'),
          rpcLine('client/execute', 'desktopWorkspace.roostAcceptUserTurn', 's1')
        ],
        sessionId: 's1',
        kind: 'plain',
        label: 'legacy-roost-accept'
      }),
    /roostAcceptUserTurn/
  )

  // Rich message with quote/annotation/mention is allowed to fall back, and MUST carry a report tag.
  const rich = evaluateMessageSendChannel({
    daemonLines: [rpcLine('client/execute', 'desktopWorkspace.commit', 's1')],
    sessionId: 's1',
    kind: 'rich',
    richReason: 'quote',
    label: 'quoted-msg'
  })
  assert.equal(rich.status, 'allowed_legacy_rich')
  assert.ok(rich.reportTag?.includes('[LEGACY_CHANNEL_ALLOWED:quote]'))

  // Legacy loro session MUST stay on the legacy channel and MUST NOT emit input/submit.
  const loroOk = assertMessageSendChannel({
    daemonLines: [rpcLine('client/execute', 'desktopWorkspace.commit', '')],
    sessionId: 'loro-s1',
    sessionFormat: 'loro',
    kind: 'plain',
    label: 'loro-init'
  })
  assert.equal(loroOk.status, 'ok_legacy_loro')

  assert.throws(
    () =>
      assertMessageSendChannel({
        daemonLines: [rpcLine('input/submit', '', 'loro-s1')],
        sessionId: 'loro-s1',
        sessionFormat: 'loro',
        kind: 'plain',
        label: 'loro-wrong-channel'
      }),
    /loro-wrong-channel.*input\/submit/
  )

  assert.throws(
    () =>
      assertMessageSendChannel({
        daemonLines: [],
        sessionId: 'loro-s1',
        sessionFormat: 'loro',
        kind: 'plain',
        label: 'loro-no-commit'
      }),
    /loro-no-commit/
  )
})

test('merged timeline parses turn_dispatch_step and classifies memory_pressure_blocked as env_fault', () => {
  const base = 1_700_000_000_000
  const { diagnosis: okDiag } = buildMergedTimeline({
    referenceTsMs: base + 10_000,
    daemonLines: [
      JSON.stringify({
        timestamp: new Date(base + 100).toISOString(),
        target: 'lody_runtime::kernel_action_exec',
        message: 'turn_dispatch_step',
        fields: { step: 'send_prompt_blocks_done', session_id: 's1', turn_id: 't1' }
      })
    ]
  })
  assert.equal(okDiag.envFaultReason, null)
  assert.ok(okDiag.correlations.some((c) => c.stagesSeen.includes('acp_prompt_send')))

  const { diagnosis: memDiag } = buildMergedTimeline({
    referenceTsMs: base + 10_000,
    daemonLines: [
      JSON.stringify({
        timestamp: new Date(base + 500).toISOString(),
        target: 'lody_runtime::loro_session_runner',
        message: 'turn_dispatch_step',
        fields: { step: 'memory_pressure_blocked', session_id: 's1', turn_id: 't1' }
      })
    ]
  })
  assert.equal(memDiag.envFaultReason, 'memory_pressure_blocked')
  assert.ok(memDiag.summary.includes('ENV_FAULT: memory_pressure_blocked'))
})

test('formatRerunCommand escapes Playwright regex metacharacters so literal titles match', () => {
  const titles = [
    'remote daemon (roost): send, stream, stop, queue, attachment, and offline-to-online single delivery',
    'main desktop cloud: interrupt-and-send (no-steer agent) cancels active turn and delivers new message to ACP',
    'main desktop cloud queue drain: 20+ rounds of stop-then-queue and paused queue UI/resume across roost & loro'
  ]
  for (const title of titles) {
    const escaped = escapePlaywrightGrep(title)
    assert.ok(new RegExp(escaped).test(title), `escaped pattern must match literal title: ${title}`)
    const cmd = formatRerunCommand({
      seed: 'seed-mac',
      backend: 'mock',
      spec: 'main-desktop-cloud-multi.spec.ts',
      grep: title,
      appServerBin: '/bins/lody-app-server',
      rustCliBin: '/bins/lody',
      scriptedAcpBin: '/bins/lody-scripted-acp',
      electronDir: '/app/electron',
      commit: 'deadbeef'
    })
    const match = /'--grep' '([^']+)'/.exec(cmd)
    assert.ok(match, `expected --grep arg in ${cmd}`)
    assert.ok(
      new RegExp(match[1]!).test(title),
      `repro --grep pattern "${match[1]}" failed to match title "${title}"`
    )
  }
})

test('parseDarwinVmStatAvailableMb sums free, inactive, speculative, and purgeable pages', () => {
  const sample = [
    'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
    'Pages free:                                  100000.',
    'Pages active:                                500000.',
    'Pages inactive:                              200000.',
    'Pages speculative:                             5000.',
    'Pages purgeable:                              15000.',
    'Pages wired down:                            300000.'
  ].join('\n')
  // (100000 + 200000 + 5000 + 15000) * 16384 / (1024 * 1024) = 5000 MB
  assert.equal(parseDarwinVmStatAvailableMb(sample), 5000)
  assert.equal(parseDarwinVmStatAvailableMb('not vm_stat output'), null)
})

test('merged timeline records failureError and does not falsely stall a turn after ui_reply_visible on the same session', () => {
  const base = 1_700_000_000_000
  const { diagnosis } = buildMergedTimeline({
    referenceTsMs: base + 15_000,
    failureError: 'Error: expect(paletteInput).toBeVisible() failed at session-ops.spec.ts:258',
    uiEvents: [
      {
        tsMs: base + 100,
        tsIso: new Date(base + 100).toISOString(),
        source: 'ui',
        stage: 'ui_send_click',
        sessionId: 's-1',
        marker: 'm-1'
      },
      {
        tsMs: base + 600,
        tsIso: new Date(base + 600).toISOString(),
        source: 'ui',
        stage: 'ui_reply_visible',
        sessionId: 's-1',
        marker: 'm-1'
      }
    ],
    daemonLines: [
      JSON.stringify({
        timestamp: new Date(base + 250).toISOString(),
        target: 'lody_runtime::kernel_action_exec',
        message: 'turn_dispatch_step',
        fields: { step: 'send_prompt_blocks_done', session_id: 's-1', turn_id: 'turn-1' }
      })
    ],
    acpEvents: [
      { ts_ms: base + 300, event: 'prompt-start', marker: 'm-1', session_id: 'acp-1' },
      { ts_ms: base + 500, event: 'prompt-end', marker: 'm-1', session_id: 'acp-1' }
    ]
  })
  assert.ok(diagnosis.failureError?.includes('session-ops.spec.ts:258'))
  assert.ok(diagnosis.summary.includes('session-ops.spec.ts:258'))
  assert.ok(!diagnosis.summary.includes('Last reached stage: "acp_prompt_send"'))
  const md = renderDiagnosisMarkdown(diagnosis)
  assert.ok(md.includes('## Failure Error'))
  assert.ok(md.includes('session-ops.spec.ts:258'))
})

test('buildIsolatedDaemonEnv strips host AI provider keys and disables shell env capture', () => {
  const env = buildIsolatedDaemonEnv({
    baseEnv: {
      PATH: '/usr/bin:/bin',
      DEEPSEEK_API_KEY: 'sk-host-secret',
      OPENAI_API_KEY: 'sk-openai-secret',
      DSH_HOME: '/Users/dev/.dsh',
      CODEX_HOME: '/Users/dev/.codex',
      XDG_DATA_HOME: '/Users/dev/.local/share',
      HTTP_PROXY: 'http://127.0.0.1:8888',
      LODY_DATA_DIR: '/Users/dev/.lody',
      LODY_ACP_DIST_DIR: '/repo/dist'
    },
    homeDir: '/tmp/le2-test/h',
    dataDir: '/tmp/le2-test/d',
    platform: 'cloud',
    hostPort: 45123,
    extraEnv: { LODY_AUTH_URL: 'http://127.0.0.1:18443' }
  })
  assert.equal(env.DEEPSEEK_API_KEY, undefined)
  assert.equal(env.OPENAI_API_KEY, undefined)
  assert.equal(env.DSH_HOME, undefined)
  assert.equal(env.CODEX_HOME, undefined)
  assert.equal(env.HTTP_PROXY, undefined)
  assert.equal(env.LODY_DISABLE_SHELL_ENV, '1')
  assert.equal(env.HOME, '/tmp/le2-test/h')
  assert.equal(env.LODY_DATA_DIR, '/tmp/le2-test/d')
  assert.equal(env.XDG_DATA_HOME, '/tmp/le2-test/h/.local/share')
  assert.equal(env.LODY_ACP_DIST_DIR, '/repo/dist')
  assert.equal(env.LODY_AUTH_URL, 'http://127.0.0.1:18443')
})

test('external tunnel records TCP open immediately while keep-alive socket stays open and tracks traffic bytes', async () => {
  const echo = createNetServer((sock) => {
    sock.on('data', (chunk) => sock.write(chunk))
  })
  await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve))
  const port = (echo.address() as { port: number }).port
  const baseUrl = `http://127.0.0.1:${port}`
  const group = await createExternalTunnelProxyGroup({
    convex: baseUrl,
    auth: baseUrl,
    streams: baseUrl,
    worker: baseUrl
  })
  try {
    const client = createConnection({ host: '127.0.0.1', port: group.ports.convex })
    await new Promise<void>((resolve, reject) => {
      client.once('connect', resolve)
      client.once('error', reject)
    })
    await waitForCondition(
      'open event recorded while keep-alive socket is still connected',
      () => group.getConnectionLog().some((c) => c.endpoint === 'convex' && c.phase === 'open'),
      { timeoutMs: 2000 }
    )
    assert.equal(
      group.getConnectionLog().filter((c) => c.phase === 'close').length,
      0,
      'close must not be recorded before socket closes'
    )
    client.write('ping')
    await waitForCondition('echoed bytes tracked live', () => group.getTrafficBytes() >= 8, {
      timeoutMs: 2000
    })
    client.destroy()
    await waitForCondition(
      'close event recorded after socket closes',
      () => group.getConnectionLog().some((c) => c.endpoint === 'convex' && c.phase === 'close'),
      { timeoutMs: 2000 }
    )
  } finally {
    await group.close()
    await new Promise<void>((resolve) => echo.close(() => resolve()))
  }
})

test('external TLS-terminating convex proxy injects 503 for visibility /api/query and forwards normal requests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-tls-proxy-test-'))
  const keyFile = join(dir, 'key.pem')
  const certFile = join(dir, 'cert.pem')
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyFile,
        '-out',
        certFile,
        '-days',
        '1',
        '-subj',
        '/CN=127.0.0.1',
        '-addext',
        'subjectAltName=IP:127.0.0.1'
      ],
      { stdio: 'ignore' }
    )
    const ca = readFileSync(certFile)
    const key = readFileSync(keyFile)
    const upstream = createHttpsServer({ key, cert: ca }, (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, path: req.url }))
    })
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const upstreamUrl = `https://127.0.0.1:${(upstream.address() as { port: number }).port}`
    const group = await createExternalTunnelProxyGroup(
      {
        convex: upstreamUrl,
        auth: upstreamUrl,
        streams: upstreamUrl,
        worker: upstreamUrl,
        caFile: certFile,
        tlsProxyCertFile: certFile,
        tlsProxyKeyFile: keyFile,
        tlsProxyCaFile: certFile
      },
      { terminateTlsConvex: true }
    )
    const post = (path: string, body: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpsRequest(
          {
            hostname: '127.0.0.1',
            port: group.ports.convex,
            path,
            method: 'POST',
            ca,
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body)
            }
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () =>
              resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
            )
          }
        )
        req.on('error', reject)
        req.end(body)
      })
    try {
      assert.equal(group.terminatesTlsConvex, true)
      group.setBlockVisibility(true)
      const blocked = await post(
        '/api/query',
        JSON.stringify({ path: 'machines:listVisibleMachines' })
      )
      assert.equal(blocked.status, 503)
      assert.equal(group.getBlockedVisibilityHits(), 1)
      const allowed = await post('/api/query', JSON.stringify({ path: 'other:query' }))
      assert.equal(allowed.status, 200)
      group.setBlockVisibility(false)
      const recovered = await post(
        '/api/query',
        JSON.stringify({ path: 'machines:listVisibleMachines' })
      )
      assert.equal(recovered.status, 200)
    } finally {
      await group.close()
      await new Promise<void>((resolve) => upstream.close(() => resolve()))
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('external controlCommands parse, invoke with JSON stdin, and fail loudly when unconfigured', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-ext-ctrl-'))
  try {
    const cfgPath = join(dir, 'backend.json')
    writeFileSync(
      cfgPath,
      JSON.stringify({
        web: 'https://127.0.0.1:4000',
        convex: 'https://127.0.0.1:4001',
        auth: 'https://127.0.0.1:4002',
        streams: 'https://127.0.0.1:4003',
        worker: 'https://127.0.0.1:4004',
        caFile: 'ca.pem',
        controlCommands: {
          setMemberRole: [
            process.execPath,
            '-e',
            'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{const p=JSON.parse(d);console.log(JSON.stringify({appliedRole:p.role,workspaceId:p.workspaceId}));});'
          ]
        }
      }),
      'utf8'
    )
    const cfg = loadExternalBackendConfig(cfgPath)
    const result = (await invokeExternalControlCommand(cfg, 'setMemberRole', {
      workspaceId: 'ws-1',
      userId: 'u-1',
      role: 'guest'
    })) as { appliedRole: string; workspaceId: string }
    assert.deepEqual(result, { appliedRole: 'guest', workspaceId: 'ws-1' })
    await assert.rejects(
      () => invokeExternalControlCommand(cfg, 'setBillingEntitlement', { workspaceId: 'ws-1' }),
      /does not configure controlCommands\.setBillingEntitlement/
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildMergedTimeline excludes mode="probe" empty ACP sessions from stall detection', () => {
  const base = 1_700_000_000_000
  const { diagnosis } = buildMergedTimeline({
    referenceTsMs: base + 60_000,
    acpEvents: [
      { ts_ms: base + 1000, pid: 100, event: 'session-new', session_id: 'probe-1', mode: 'probe' }
    ]
  })
  assert.equal(diagnosis.primaryStall, null)
  assert.equal(diagnosis.lastAcpEvent, null)
  assert.ok(!diagnosis.summary.includes('session-new'))
})

test('channel assertion treats metadata commit before slow input/submit as non-definitive and passes once input/submit completes', () => {
  const rpcLine = (
    method: string,
    op: string,
    sessionId: string,
    extraFields: Record<string, unknown> = {}
  ) =>
    JSON.stringify({
      target: 'lody_app_server::router_dispatch',
      message: 'rpc completed',
      method,
      session_id: sessionId,
      fields: { ...(op ? { op } : {}), ...extraFields }
    })

  // Metadata desktopWorkspace.commit arriving before slow input/submit completes must NOT
  // trigger a premature legacy-fallback verdict.
  const metadataOnlyEarly = evaluateMessageSendChannel({
    daemonLines: [
      rpcLine('client/execute', 'desktopWorkspace.commit', 's-roleless', {
        commit_kind: 'metadata'
      })
    ],
    sessionId: 's-roleless',
    kind: 'plain',
    label: 'followup-during-roleless-meta'
  })
  assert.equal(metadataOnlyEarly.hasDefinitiveOutcome, false)
  assert.equal(metadataOnlyEarly.metadataCommitOps.length, 1)
  assert.equal(metadataOnlyEarly.commitOps.length, 0)
  assert.equal(metadataOnlyEarly.status, 'missing_input_submit')

  // Untagged desktopWorkspace.commit arriving before slow input/submit is also not yet definitive,
  // and passes as canonical 'ok' once input/submit finishes.
  const untaggedBeforeSubmit = evaluateMessageSendChannel({
    daemonLines: [rpcLine('client/execute', 'desktopWorkspace.commit', 's-roleless')],
    sessionId: 's-roleless',
    kind: 'plain',
    label: 'followup-during-roleless-untagged'
  })
  assert.equal(untaggedBeforeSubmit.hasDefinitiveOutcome, false)

  const afterSubmitCompletes = assertMessageSendChannel({
    daemonLines: [
      rpcLine('client/execute', 'desktopWorkspace.commit', 's-roleless'),
      rpcLine('input/submit', '', 's-roleless')
    ],
    sessionId: 's-roleless',
    kind: 'plain',
    label: 'followup-during-roleless-resolved'
  })
  assert.equal(afterSubmitCompletes.hasDefinitiveOutcome, true)
  assert.equal(afterSubmitCompletes.status, 'ok')
})

test('channel assertion immediately rejects real legacy message send without waiting for input/submit', () => {
  const rpcLine = (
    method: string,
    op: string,
    sessionId: string,
    extraFields: Record<string, unknown> = {}
  ) =>
    JSON.stringify({
      target: 'lody_app_server::router_dispatch',
      message: 'rpc completed',
      method,
      session_id: sessionId,
      fields: { ...(op ? { op } : {}), ...extraFields }
    })

  // Real legacy message send via commit_kind='turn' or roostAcceptUserTurn is definitive immediately.
  const realLegacyCommit = evaluateMessageSendChannel({
    daemonLines: [
      rpcLine('client/execute', 'desktopWorkspace.commit', 's-roleless', { commit_kind: 'turn' })
    ],
    sessionId: 's-roleless',
    kind: 'plain',
    label: 'real-legacy-turn-commit'
  })
  assert.equal(realLegacyCommit.hasDefinitiveOutcome, true)
  assert.equal(realLegacyCommit.status, 'forbidden_legacy_fallback')
  assert.throws(
    () =>
      assertMessageSendChannel({
        daemonLines: [
          rpcLine('client/execute', 'desktopWorkspace.commit', 's-roleless', {
            commit_kind: 'turn'
          })
        ],
        sessionId: 's-roleless',
        kind: 'plain',
        label: 'real-legacy-turn-commit'
      }),
    /real-legacy-turn-commit.*desktopWorkspace\.commit/
  )

  const realLegacyRoostAccept = evaluateMessageSendChannel({
    daemonLines: [rpcLine('client/execute', 'desktopWorkspace.roostAcceptUserTurn', 's-roleless')],
    sessionId: 's-roleless',
    kind: 'plain',
    label: 'real-legacy-roost-accept'
  })
  assert.equal(realLegacyRoostAccept.hasDefinitiveOutcome, true)
  assert.equal(realLegacyRoostAccept.status, 'forbidden_legacy_fallback')

  // Untagged desktopWorkspace.commit when input/submit never arrives still fails strictly.
  assert.throws(
    () =>
      assertMessageSendChannel({
        daemonLines: [rpcLine('client/execute', 'desktopWorkspace.commit', 's-roleless')],
        sessionId: 's-roleless',
        kind: 'plain',
        label: 'untagged-commit-no-submit'
      }),
    /untagged-commit-no-submit.*desktopWorkspace\.commit/
  )
})

test('external streams TLS proxy injects 403 space_read_only, tracks/clears rejections, and rewrites gatewayBaseUrl', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-ext-streams-tls-'))
  try {
    const keyPath = join(dir, 'key.pem')
    const certPath = join(dir, 'cert.pem')
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '1',
        '-subj',
        '/CN=127.0.0.1',
        '-addext',
        'subjectAltName=IP:127.0.0.1'
      ],
      { stdio: 'pipe' }
    )
    const cert = readFileSync(certPath)
    const key = readFileSync(keyPath)

    const streamsUpstream = createHttpsServer({ key, cert }, (req, res) => {
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ ok: true, path: req.url }))
    })
    await new Promise<void>((r) => streamsUpstream.listen(0, '127.0.0.1', r))
    const streamsAddr = streamsUpstream.address()
    assert.ok(streamsAddr && typeof streamsAddr !== 'string')
    const upstreamStreamsUrl = `https://127.0.0.1:${streamsAddr.port}`

    const convexUpstream = createHttpsServer({ key, cert }, (_req, res) => {
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ value: { gatewayBaseUrl: upstreamStreamsUrl, ok: true } }))
    })
    await new Promise<void>((r) => convexUpstream.listen(0, '127.0.0.1', r))
    const convexAddr = convexUpstream.address()
    assert.ok(convexAddr && typeof convexAddr !== 'string')

    const tunnel = await createExternalTunnelProxyGroup(
      {
        convex: `https://127.0.0.1:${convexAddr.port}`,
        auth: 'https://127.0.0.1:1',
        streams: upstreamStreamsUrl,
        worker: 'https://127.0.0.1:1',
        caFile: certPath,
        tlsProxyCertFile: certPath,
        tlsProxyKeyFile: keyPath
      },
      { terminateTlsConvex: true, terminateTlsStreams: true }
    )
    const httpsReq = (
      url: string,
      method: string
    ): Promise<{
      status: number
      headers: Record<string, string | string[] | undefined>
      body: string
    }> =>
      new Promise((resolveReq, reject) => {
        const parsed = new URL(url)
        const req = httpsRequest(
          {
            hostname: parsed.hostname,
            port: parsed.port,
            path: `${parsed.pathname}${parsed.search}`,
            method,
            ca: cert
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () =>
              resolveReq({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks).toString('utf8')
              })
            )
          }
        )
        req.on('error', reject)
        req.end()
      })

    try {
      assert.equal(tunnel.terminatesTlsConvex, true)
      assert.equal(tunnel.terminatesTlsStreams, true)

      // Convex response gatewayBaseUrl must be rewritten to the local streams TLS proxy.
      const convexRes = await httpsReq(`${tunnel.urls.convex}/api/action`, 'POST')
      assert.equal(convexRes.status, 200)
      const convexJson = JSON.parse(convexRes.body) as { value: { gatewayBaseUrl: string } }
      assert.equal(convexJson.value.gatewayBaseUrl, tunnel.urls.streams)

      // Normal streams write passes through when read-only injection is off.
      const okRes = await httpsReq(`${tunnel.urls.streams}/ds/lody/ws-1%3As%3As1`, 'POST')
      assert.equal(okRes.status, 200)
      assert.equal(tunnel.getStreamsReadOnlyRejections().length, 0)

      // Armed read-only injection returns 403 + Stream-Error-Code: space_read_only and records hit.
      tunnel.setStreamsReadOnly(true)
      const roRes = await httpsReq(`${tunnel.urls.streams}/ds/lody/ws-1%3As%3As1`, 'POST')
      assert.equal(roRes.status, 403)
      assert.equal(roRes.headers['stream-error-code'], 'space_read_only')
      const rejections = tunnel.getStreamsReadOnlyRejections()
      assert.equal(rejections.length, 1)
      assert.equal(rejections[0]!.workspaceId, 'ws-1')
      assert.equal(rejections[0]!.method, 'POST')

      tunnel.clearStreamsReadOnlyRejections()
      assert.equal(tunnel.getStreamsReadOnlyRejections().length, 0)
    } finally {
      await tunnel.close()
      await new Promise<void>((r) => streamsUpstream.close(() => r()))
      await new Promise<void>((r) => convexUpstream.close(() => r()))
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('external controlCommands accept read-only inspectRiverrunState and readSessionDocJson', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-ext-ro-ctrl-'))
  try {
    const caFile = join(dir, 'ca.pem')
    writeFileSync(caFile, 'DUMMY-CA', 'utf8')
    const cfgPath = join(dir, 'external.json')
    writeFileSync(
      cfgPath,
      JSON.stringify({
        web: 'https://127.0.0.1:4100',
        convex: 'https://127.0.0.1:4101',
        auth: 'https://127.0.0.1:4102',
        streams: 'https://127.0.0.1:4103',
        worker: 'https://127.0.0.1:4104',
        caFile,
        controlCommands: {
          inspectRiverrunState: [
            process.execPath,
            '-e',
            'console.log(JSON.stringify({metaOnline:true,sessions:[]}))'
          ],
          readSessionDocJson: [
            process.execPath,
            '-e',
            'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{const p=JSON.parse(d);console.log(JSON.stringify({sessionId:p.sessionId,history:[]}))})'
          ]
        }
      }),
      'utf8'
    )
    const cfg = loadExternalBackendConfig(cfgPath)
    const state = (await invokeExternalControlCommand(cfg, 'inspectRiverrunState', {
      workspaceId: 'ws-1'
    })) as { metaOnline: boolean; sessions: unknown[] }
    assert.equal(state.metaOnline, true)
    assert.deepEqual(state.sessions, [])

    const doc = (await invokeExternalControlCommand(cfg, 'readSessionDocJson', {
      workspaceId: 'ws-1',
      sessionId: 'sess-9'
    })) as { sessionId: string; history: unknown[] }
    assert.equal(doc.sessionId, 'sess-9')
    assert.deepEqual(doc.history, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readAcpEventsFile rejects empty path and missing file instead of returning empty array', async () => {
  await assert.rejects(() => readAcpEventsFile(''), /empty/i)
  await assert.rejects(() => readAcpEventsFile('   '), /empty/i)

  const dir = mkdtempSync(join(tmpdir(), 'lody-acp-events-'))
  try {
    const missing = join(dir, 'does-not-exist.jsonl')
    await assert.rejects(() => readAcpEventsFile(missing), /does not exist/i)

    const existing = join(dir, 'acp-events.jsonl')
    writeFileSync(existing, '', 'utf8')
    assert.deepEqual(await readAcpEventsFile(existing), [])

    writeFileSync(
      existing,
      `${JSON.stringify({ event: 'prompt-start', marker: 'm1' })}\nnot-json\n${JSON.stringify({ event: 'prompt-end', marker: 'm1' })}\n`,
      'utf8'
    )
    const events = await readAcpEventsFile<{ event: string; marker: string }>(existing)
    assert.equal(events.length, 2)
    assert.equal(events[0]!.event, 'prompt-start')
    assert.equal(events[1]!.event, 'prompt-end')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('deriveUniqueRunSlug prevents slug collisions across runs with the same fixed seed', () => {
  const fixedSeed = deriveCaseSeed('lody-acceptance-v1', 'workspace switch')
  const a = deriveUniqueRunSlug('ws-second', createSeededRng(fixedSeed))
  const b = deriveUniqueRunSlug('ws-second', createSeededRng(fixedSeed))
  assert.equal(a.seededPart, b.seededPart)
  assert.ok(a.slug.startsWith(`ws-second-${a.seededPart}-`))
  assert.ok(b.slug.startsWith(`ws-second-${b.seededPart}-`))
  assert.notEqual(a.slug, b.slug)

  const r1 = deriveUniqueRunSlug('ws-second', createSeededRng(fixedSeed), 'run-20270102-aa11bb')
  const r2 = deriveUniqueRunSlug('ws-second', createSeededRng(fixedSeed), 'run-20270102-aa11bb')
  assert.equal(r1.slug, r2.slug)
  assert.ok(r1.slug.endsWith('-aa11bb'))
})
