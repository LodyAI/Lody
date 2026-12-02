import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const PUBLIC_LINE_PREFIXES = ['[selfhost-e2e] ', '[tonbo-e2e] '];
const GATE_SCRIPT_PATHS = new Set([
  '/workspace/bootstrap-selfhost-gate.sh',
  '/workspace/run-selfhost-e2e.sh',
]);

export function filterPublicOutputLines(rawOutput) {
  if (!rawOutput) return [];
  return String(rawOutput)
    .split(/\r?\n/u)
    .map((line) => line.trimEnd())
    .filter((line) => PUBLIC_LINE_PREFIXES.some((prefix) => line.startsWith(prefix)));
}

export function isGateProcess(proc) {
  return (
    proc?.state === 'running' &&
    Array.isArray(proc?.argv_preview) &&
    GATE_SCRIPT_PATHS.has(proc.argv_preview[0])
  );
}

export function getProcessTier(proc) {
  if (!Array.isArray(proc?.argv_preview)) return 'nightly';
  const idx = proc.argv_preview.indexOf('--tier');
  if (idx >= 0 && typeof proc.argv_preview[idx + 1] === 'string') {
    return proc.argv_preview[idx + 1];
  }
  return 'nightly';
}

export function buildProcessRequest({
  candidateSha,
  harnessSha = '',
  mode = 'all',
  tier = 'nightly',
  shardIndex = '',
  shardTotal = '',
  suiteLabel,
  lodyE2eRetry,
  runId,
  serverUrl,
  repository,
  feishuWebhookUrl,
  feishuWebhookSecret,
  timeoutSeconds = 3600,
}) {
  if (!/^[0-9a-f]{40}$/iu.test(candidateSha || '')) {
    throw new Error('CANDIDATE_SHA must be a 40-char git commit SHA');
  }
  if (harnessSha && !/^[0-9a-f]{40}$/iu.test(harnessSha)) {
    throw new Error('HARNESS_SHA must be empty or a 40-char git commit SHA');
  }
  if (mode !== 'all' && mode !== 'e2e' && mode !== 'cloud') {
    throw new Error(`SELFHOST_MODE must be "all", "e2e", or "cloud" (got ${mode})`);
  }
  if (tier !== 'production' && tier !== 'staging' && tier !== 'nightly') {
    throw new Error(`TONBO_TIER must be "production", "staging", or "nightly" (got ${tier})`);
  }
  const env = {
    CANDIDATE_SHA: candidateSha,
    ...(harnessSha ? { HARNESS_SHA: harnessSha } : {}),
    SELFHOST_MODE: mode,
    SELFHOST_SUITE_LABEL:
      suiteLabel ||
      (mode === 'all'
        ? 'selfhost-tonbo-gate'
        : mode === 'cloud'
          ? 'selfhost-cloud'
          : `selfhost-e2e-${shardIndex || '1'}of${shardTotal || '3'}`),
    LODY_LORO_STREAMS_WS_ENABLED: '1',
    ...(shardIndex ? { SHARD_INDEX: String(shardIndex) } : {}),
    ...(shardTotal ? { SHARD_TOTAL: String(shardTotal) } : {}),
    ...(lodyE2eRetry ? { LODY_E2E_RETRY: String(lodyE2eRetry) } : {}),
    ...(runId ? { GITHUB_RUN_ID: String(runId) } : {}),
    ...(serverUrl ? { GITHUB_SERVER_URL: String(serverUrl) } : {}),
    ...(repository ? { GITHUB_REPOSITORY: String(repository) } : {}),
    ...(feishuWebhookUrl ? { FEISHU_ALERT_WEBHOOK_URL: String(feishuWebhookUrl) } : {}),
    ...(feishuWebhookSecret ? { FEISHU_ALERT_WEBHOOK_SECRET: String(feishuWebhookSecret) } : {}),
  };
  return {
    command: ['/workspace/bootstrap-selfhost-gate.sh', '--tier', tier],
    cwd: '/workspace',
    timeout_seconds: timeoutSeconds,
    env,
  };
}

async function safeFetch(fetchImpl, url, init = {}, requestTimeoutMs = 30_000) {
  const signal =
    init.signal ??
    (typeof AbortSignal?.timeout === 'function'
      ? AbortSignal.timeout(requestTimeoutMs)
      : undefined);
  try {
    const res = await fetchImpl(url, signal ? { ...init, signal } : init);
    return { res, error: null };
  } catch (error) {
    return { res: null, error };
  }
}

async function waitForIdleMachineSlot({
  baseUrl,
  authHeaders,
  tier,
  slotWaitMs,
  slotPollIntervalMs,
  jitterMs,
  requestTimeoutMs,
  fetchImpl,
  sleepImpl,
  log,
}) {
  const slotDeadline = Date.now() + slotWaitMs;
  const preemptedIds = new Set();
  let announced = false;

  while (Date.now() < slotDeadline) {
    const { res: listRes, error: listErr } = await safeFetch(
      fetchImpl,
      `${baseUrl}/processes`,
      { headers: authHeaders },
      requestTimeoutMs
    );
    if (listErr) {
      log('[tonbo-e2e] transient_network_error op=list');
      await sleepImpl(slotPollIntervalMs);
      continue;
    }
    if (!listRes.ok) return;
    let payload;
    try {
      payload = await listRes.json();
    } catch {
      await sleepImpl(slotPollIntervalMs);
      continue;
    }
    const rows = Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload)
        ? payload
        : [];
    const activeGates = rows.filter(isGateProcess);
    if (activeGates.length === 0) return;

    if (tier === 'production') {
      for (const proc of activeGates) {
        const procId = proc?.process;
        if (procId && getProcessTier(proc) !== 'production' && !preemptedIds.has(procId)) {
          const { res: killRes } = await safeFetch(
            fetchImpl,
            `${baseUrl}/processes/${encodeURIComponent(procId)}`,
            { method: 'DELETE', headers: authHeaders },
            requestTimeoutMs
          );
          if (killRes && (killRes.ok || killRes.status === 404)) {
            preemptedIds.add(procId);
            log(`[tonbo-e2e] preempted_process process=${procId} for_tier=production`);
          }
        }
      }
    }

    if (!announced) {
      log(`[tonbo-e2e] waiting_for_idle_slot tier=${tier}`);
      announced = true;
    }
    const jitter = jitterMs > 0 ? Math.floor(Math.random() * jitterMs) : 0;
    await sleepImpl(slotPollIntervalMs + jitter);
  }

  throw new Error(`Timed out after ${Math.round(slotWaitMs / 1000)}s waiting for idle slot`);
}

export async function runTonboSelfhostE2e({
  apiOrigin,
  machine,
  apiKey,
  idempotencyKey,
  requestBody,
  tier = 'nightly',
  pollIntervalMs = 5000,
  slotWaitMs = 1_800_000,
  slotPollIntervalMs = 10_000,
  slotJitterMs = 5000,
  maxStartAttempts = 5,
  retryBaseDelayMs = 10_000,
  requestTimeoutMs = 30_000,
  maxConsecutivePollErrors = 12,
  execMaxWaitMs,
  fetchImpl = fetch,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = console.log,
}) {
  const baseUrl = `${apiOrigin.replace(/\/+$/u, '')}/v1/machines/${encodeURIComponent(machine)}`;
  const authHeaders = { Authorization: `Bearer ${apiKey}` };
  const effectiveExecMaxWaitMs =
    execMaxWaitMs ?? ((requestBody?.timeout_seconds ?? 3600) + 180) * 1000;

  let processId = null;
  let record = null;
  let outputOffset = 0;
  let pendingLine = '';
  let sawPreemptedLine = false;

  const emitFilteredLines = (text) => {
    for (const line of filterPublicOutputLines(text)) {
      if (line.startsWith('[tonbo-e2e] status=preempted')) {
        sawPreemptedLine = true;
      }
      log(line);
    }
  };

  const drainOutput = async (maxPages) => {
    for (let page = 0; page < maxPages; page++) {
      const { res: outRes, error: outErr } = await safeFetch(
        fetchImpl,
        `${baseUrl}/processes/${encodeURIComponent(processId)}/output?offset=${outputOffset}`,
        { headers: authHeaders },
        requestTimeoutMs
      );
      if (outErr || !outRes?.ok) break;
      let chunk;
      try {
        chunk = await outRes.text();
      } catch {
        break;
      }
      if (chunk.length > 0) {
        const combined = pendingLine + chunk;
        const parts = combined.split(/\r?\n/u);
        pendingLine = parts.pop() ?? '';
        emitFilteredLines(parts.join('\n'));
      }
      const nextOffset = Number(outRes.headers.get('tonbo-output-next-offset') ?? NaN);
      if (!Number.isFinite(nextOffset) || nextOffset <= outputOffset || chunk.length === 0) break;
      outputOffset = nextOffset;
    }
  };

  for (let attempt = 0; attempt < maxStartAttempts; attempt++) {
    await waitForIdleMachineSlot({
      baseUrl,
      authHeaders,
      tier,
      slotWaitMs,
      slotPollIntervalMs,
      jitterMs: slotJitterMs,
      requestTimeoutMs,
      fetchImpl,
      sleepImpl,
      log,
    });

    const attemptKey = attempt === 0 ? idempotencyKey : `${idempotencyKey}-r${attempt}`;
    let startRes = null;
    for (let netTry = 0; netTry < 3; netTry++) {
      const { res, error } = await safeFetch(
        fetchImpl,
        `${baseUrl}/processes`,
        {
          method: 'POST',
          headers: {
            ...authHeaders,
            'Content-Type': 'application/json',
            'Idempotency-Key': attemptKey,
          },
          body: JSON.stringify(requestBody),
        },
        requestTimeoutMs
      );
      if (!error) {
        startRes = res;
        break;
      }
      log(`[tonbo-e2e] transient_network_error op=start try=${netTry + 1}`);
      if (netTry + 1 < 3) {
        await sleepImpl(Math.min(retryBaseDelayMs * (netTry + 1), 30_000));
      }
    }

    if (!startRes) {
      if (attempt + 1 < maxStartAttempts) {
        const delayMs = Math.min(retryBaseDelayMs * 2 ** attempt, 60_000);
        log(`[tonbo-e2e] retry_start reason=network_error attempt=${attempt + 1}`);
        await sleepImpl(delayMs);
        continue;
      }
      throw new Error('Tonbo process start failed due to repeated network errors');
    }

    if (!startRes.ok) {
      if (startRes.status >= 500 && attempt + 1 < maxStartAttempts) {
        const delayMs = Math.min(retryBaseDelayMs * 2 ** attempt, 60_000);
        log(`[tonbo-e2e] retry_start reason=http_${startRes.status} attempt=${attempt + 1}`);
        await sleepImpl(delayMs);
        continue;
      }
      throw new Error(`Tonbo process start failed with HTTP ${startRes.status}`);
    }

    const startPayload = await startRes.json();
    processId = startPayload?.data?.process ?? startPayload?.process;
    if (!processId || typeof processId !== 'string') {
      throw new Error('Tonbo process start returned no process id');
    }
    outputOffset = 0;
    pendingLine = '';
    log(`[tonbo-e2e] started machine=${machine} tier=${tier} process=${processId}`);

    const execDeadline = Date.now() + effectiveExecMaxWaitMs;
    let consecutivePollErrors = 0;
    record = null;
    while (Date.now() < execDeadline) {
      const { res: pollRes, error: pollErr } = await safeFetch(
        fetchImpl,
        `${baseUrl}/processes/${encodeURIComponent(processId)}`,
        { headers: authHeaders },
        requestTimeoutMs
      );
      if (pollErr) {
        consecutivePollErrors++;
        if (consecutivePollErrors === 1 || consecutivePollErrors % 4 === 0) {
          log(`[tonbo-e2e] transient_network_error op=poll count=${consecutivePollErrors}`);
        }
        if (consecutivePollErrors >= maxConsecutivePollErrors) {
          throw new Error(
            `Tonbo status polling failed ${consecutivePollErrors} consecutive times: ${pollErr instanceof Error ? pollErr.message : String(pollErr)}`
          );
        }
        await sleepImpl(pollIntervalMs);
        continue;
      }
      if (pollRes.ok) {
        try {
          const payload = await pollRes.json();
          consecutivePollErrors = 0;
          record = payload?.data ?? payload;
          if (record?.state === 'ended') break;
        } catch {
          consecutivePollErrors++;
        }
      }
      await drainOutput(4);
      await sleepImpl(pollIntervalMs);
    }

    if (!record || record.state !== 'ended') {
      throw new Error(
        `Tonbo process ${processId} did not finish within ${Math.round(effectiveExecMaxWaitMs / 1000)}s`
      );
    }

    const endReason = record?.end?.reason ?? 'unknown';
    if (endReason === 'never_started' && attempt + 1 < maxStartAttempts) {
      const delayMs = Math.min(retryBaseDelayMs * 2 ** attempt, 60_000);
      log(
        `[tonbo-e2e] retry_start reason=never_started process=${processId} attempt=${attempt + 1}`
      );
      await sleepImpl(delayMs);
      continue;
    }
    break;
  }

  await drainOutput(16);
  if (pendingLine) {
    emitFilteredLines(pendingLine);
  }

  const reason = record?.end?.reason ?? 'unknown';
  const exitCode = record?.end?.exit_code ?? 1;
  const preempted = tier !== 'production' && (reason === 'killed' || sawPreemptedLine);

  if (preempted) {
    if (!sawPreemptedLine) {
      log(`[tonbo-e2e] status=preempted reason=preempted_by_higher_tier tier=${tier}`);
    }
    log(`[tonbo-e2e] ended process=${processId} reason=${reason} preempted=true`);
    return { ok: true, preempted: true, processId, reason, exitCode };
  }

  log(`[tonbo-e2e] ended process=${processId} reason=${reason} exitCode=${exitCode}`);

  if (reason !== 'exited' || exitCode !== 0) {
    return { ok: false, preempted: false, processId, reason, exitCode };
  }
  return { ok: true, preempted: false, processId, reason, exitCode: 0 };
}

function recordActionsPreempted(processId, tier) {
  console.log(
    `::notice::[tonbo-e2e] status=preempted — this ${tier} self-host gate was preempted by a higher-priority Stable release on Tonbo (not a test failure; publish skipped).`
  );
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, 'preempted=true\n', 'utf8');
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### Preempted by Stable release\n\nThis \`${tier}\` self-host E2E gate (\`${processId}\`) was preempted by a higher-priority \`production\` (Stable) release on \`lody-cicd\`. **This is not a test failure**; downstream publish jobs are skipped automatically.\n`,
      'utf8'
    );
  }
}

async function main() {
  const apiKey = process.env.TONBO_API_KEY?.trim();
  if (!apiKey) {
    console.error('[tonbo-e2e] missing TONBO_API_KEY');
    process.exit(1);
  }
  const machine = process.env.TONBO_MACHINE?.trim() || 'lody-cicd';
  const apiOrigin = process.env.TONBO_API_ORIGIN?.trim() || 'https://api.us-east-1.tonbo.sh';
  const mode = process.env.SELFHOST_MODE?.trim() || 'all';
  const tier = process.env.TONBO_TIER?.trim() || 'nightly';
  const candidateSha = process.env.CANDIDATE_SHA?.trim() || '';
  const shardIndex = process.env.SHARD_INDEX?.trim() || '';
  const shardTotal = process.env.SHARD_TOTAL?.trim() || '';
  const slotWaitSeconds = Number(process.env.TONBO_SLOT_WAIT_SECONDS || '1800');
  const execTimeoutSeconds = Number(process.env.TONBO_EXEC_TIMEOUT_SECONDS || '3600');
  const runId = process.env.GITHUB_RUN_ID?.trim() || `local-${Date.now()}`;
  const attempt = process.env.GITHUB_RUN_ATTEMPT?.trim() || '1';
  const shardSuffix = shardIndex && shardTotal ? `-s${shardIndex}of${shardTotal}` : '';
  const idempotencyKey = `lody-${tier}-${mode}-${runId}-${attempt}${shardSuffix}`;

  const requestBody = buildProcessRequest({
    candidateSha,
    harnessSha: process.env.HARNESS_SHA?.trim() || '',
    mode,
    tier,
    shardIndex,
    shardTotal,
    suiteLabel: process.env.SELFHOST_SUITE_LABEL?.trim(),
    lodyE2eRetry: process.env.LODY_E2E_RETRY?.trim(),
    runId: process.env.GITHUB_RUN_ID,
    serverUrl: process.env.GITHUB_SERVER_URL,
    repository: process.env.GITHUB_REPOSITORY,
    feishuWebhookUrl: process.env.FEISHU_ALERT_WEBHOOK_URL,
    feishuWebhookSecret: process.env.FEISHU_ALERT_WEBHOOK_SECRET,
    timeoutSeconds:
      Number.isFinite(execTimeoutSeconds) && execTimeoutSeconds > 0 ? execTimeoutSeconds : 3600,
  });

  const result = await runTonboSelfhostE2e({
    apiOrigin,
    machine,
    apiKey,
    idempotencyKey,
    requestBody,
    tier,
    slotWaitMs:
      (Number.isFinite(slotWaitSeconds) && slotWaitSeconds > 0 ? slotWaitSeconds : 1800) * 1000,
  });
  if (result.preempted) {
    recordActionsPreempted(result.processId, tier);
    return;
  }
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, 'preempted=false\n', 'utf8');
  }
  if (!result.ok) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`[tonbo-e2e] error=${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
