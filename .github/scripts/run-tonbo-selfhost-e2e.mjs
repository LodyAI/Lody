import { pathToFileURL } from 'node:url';

const PUBLIC_LINE_PREFIXES = ['[selfhost-e2e] ', '[tonbo-e2e] '];

export function filterPublicOutputLines(rawOutput) {
  if (!rawOutput) return [];
  return String(rawOutput)
    .split(/\r?\n/u)
    .map((line) => line.trimEnd())
    .filter((line) => PUBLIC_LINE_PREFIXES.some((prefix) => line.startsWith(prefix)));
}

export function buildProcessRequest({
  candidateSha,
  mode = 'e2e',
  shardIndex = '1',
  shardTotal = '3',
  suiteLabel,
  selfhostE2eEnabled,
  checkElectronChangelog,
  lodyE2eRetry,
  lodyAuthUrl,
  lodyAuthSiteUrl,
  lodyServerUrl,
  siteUrl,
  electronUpdateUrl,
  runId,
  serverUrl,
  repository,
  feishuWebhookUrl,
  feishuWebhookSecret,
  timeoutSeconds,
}) {
  if (!/^[0-9a-f]{40}$/iu.test(candidateSha || '')) {
    throw new Error('CANDIDATE_SHA must be a 40-char git commit SHA');
  }
  if (mode !== 'e2e' && mode !== 'cloud' && mode !== 'full-gate') {
    throw new Error(`SELFHOST_MODE must be "e2e", "cloud", or "full-gate" (got ${mode})`);
  }
  const isFullGate = mode === 'full-gate';
  const effectiveTimeout = timeoutSeconds ?? (isFullGate ? 5100 : 3300);
  const env = {
    CANDIDATE_SHA: candidateSha,
    SELFHOST_MODE: mode,
    SHARD_INDEX: String(shardIndex),
    SHARD_TOTAL: String(shardTotal),
    SELFHOST_SUITE_LABEL:
      suiteLabel ||
      (isFullGate
        ? 'linux-gate'
        : mode === 'cloud'
          ? 'selfhost-cloud'
          : `selfhost-e2e-${shardIndex}of${shardTotal}`),
    LODY_LORO_STREAMS_WS_ENABLED: '1',
    ...(selfhostE2eEnabled !== undefined
      ? { SELFHOST_E2E_ENABLED: String(selfhostE2eEnabled) }
      : {}),
    ...(checkElectronChangelog !== undefined
      ? { CHECK_ELECTRON_CHANGELOG: String(checkElectronChangelog) }
      : {}),
    ...(lodyE2eRetry ? { LODY_E2E_RETRY: String(lodyE2eRetry) } : {}),
    ...(lodyAuthUrl ? { LODY_AUTH_URL: String(lodyAuthUrl) } : {}),
    ...(lodyAuthSiteUrl ? { LODY_AUTH_SITE_URL: String(lodyAuthSiteUrl) } : {}),
    ...(lodyServerUrl ? { LODY_SERVER_URL: String(lodyServerUrl) } : {}),
    ...(siteUrl ? { SITE_URL: String(siteUrl) } : {}),
    ...(electronUpdateUrl ? { ELECTRON_UPDATE_URL: String(electronUpdateUrl) } : {}),
    ...(runId ? { GITHUB_RUN_ID: String(runId) } : {}),
    ...(serverUrl ? { GITHUB_SERVER_URL: String(serverUrl) } : {}),
    ...(repository ? { GITHUB_REPOSITORY: String(repository) } : {}),
    ...(feishuWebhookUrl ? { FEISHU_ALERT_WEBHOOK_URL: String(feishuWebhookUrl) } : {}),
    ...(feishuWebhookSecret ? { FEISHU_ALERT_WEBHOOK_SECRET: String(feishuWebhookSecret) } : {}),
  };
  return {
    command: [isFullGate ? '/workspace/run-linux-gate.sh' : '/workspace/run-selfhost-e2e.sh'],
    cwd: '/workspace',
    timeout_seconds: effectiveTimeout,
    env,
  };
}

async function waitForIdleMachineSlot({
  baseUrl,
  authHeaders,
  commandPath,
  deadline,
  slotPollIntervalMs,
  jitterMs,
  fetchImpl,
  sleepImpl,
  log,
}) {
  let announced = false;
  while (Date.now() < deadline) {
    const listRes = await fetchImpl(`${baseUrl}/processes`, { headers: authHeaders });
    if (!listRes.ok) return;
    const payload = await listRes.json();
    const rows = Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload)
        ? payload
        : [];
    const busy = rows.some(
      (proc) =>
        proc?.state === 'running' &&
        Array.isArray(proc?.argv_preview) &&
        (proc.argv_preview[0] === commandPath ||
          proc.argv_preview[0] === '/workspace/run-selfhost-e2e.sh' ||
          proc.argv_preview[0] === '/workspace/run-linux-gate.sh')
    );
    if (!busy) return;
    if (!announced) {
      log('[tonbo-e2e] waiting_for_idle_slot');
      announced = true;
    }
    const jitter = jitterMs > 0 ? Math.floor(Math.random() * jitterMs) : 0;
    await sleepImpl(slotPollIntervalMs + jitter);
  }
}

export async function runTonboSelfhostE2e({
  apiOrigin,
  machine,
  apiKey,
  idempotencyKey,
  requestBody,
  pollIntervalMs = 5000,
  slotPollIntervalMs = 10_000,
  slotJitterMs = 5000,
  maxStartAttempts = 5,
  retryBaseDelayMs = 10_000,
  maxWaitMs = 3_420_000,
  fetchImpl = fetch,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = console.log,
}) {
  const baseUrl = `${apiOrigin.replace(/\/+$/u, '')}/v1/machines/${encodeURIComponent(machine)}`;
  const authHeaders = { Authorization: `Bearer ${apiKey}` };
  const deadline = Date.now() + maxWaitMs;
  const commandPath = requestBody?.command?.[0] ?? '/workspace/run-selfhost-e2e.sh';

  let processId = null;
  let record = null;
  let outputOffset = 0;
  let pendingLine = '';

  const drainOutput = async (maxPages) => {
    for (let page = 0; page < maxPages; page++) {
      const outRes = await fetchImpl(
        `${baseUrl}/processes/${encodeURIComponent(processId)}/output?offset=${outputOffset}`,
        { headers: authHeaders }
      );
      if (!outRes.ok) break;
      const chunk = await outRes.text();
      if (chunk.length > 0) {
        const combined = pendingLine + chunk;
        const parts = combined.split(/\r?\n/u);
        pendingLine = parts.pop() ?? '';
        for (const line of filterPublicOutputLines(parts.join('\n'))) {
          log(line);
        }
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
      commandPath,
      deadline,
      slotPollIntervalMs,
      jitterMs: slotJitterMs,
      fetchImpl,
      sleepImpl,
      log,
    });
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for idle slot on ${machine}`);
    }

    const attemptKey = attempt === 0 ? idempotencyKey : `${idempotencyKey}-r${attempt}`;
    const startRes = await fetchImpl(`${baseUrl}/processes`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
        'Idempotency-Key': attemptKey,
      },
      body: JSON.stringify(requestBody),
    });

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
    log(`[tonbo-e2e] started machine=${machine} process=${processId}`);

    record = null;
    while (Date.now() < deadline) {
      const pollRes = await fetchImpl(`${baseUrl}/processes/${encodeURIComponent(processId)}`, {
        headers: authHeaders,
      });
      if (pollRes.ok) {
        const payload = await pollRes.json();
        record = payload?.data ?? payload;
        if (record?.state === 'ended') break;
      }
      await drainOutput(4);
      await sleepImpl(pollIntervalMs);
    }

    if (!record || record.state !== 'ended') {
      throw new Error(
        `Tonbo process ${processId} did not finish within ${Math.round(maxWaitMs / 1000)}s`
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
    for (const line of filterPublicOutputLines(pendingLine)) {
      log(line);
    }
  }

  const reason = record?.end?.reason ?? 'unknown';
  const exitCode = record?.end?.exit_code ?? 1;
  log(`[tonbo-e2e] ended process=${processId} reason=${reason} exitCode=${exitCode}`);

  if (reason !== 'exited' || exitCode !== 0) {
    return { ok: false, processId, reason, exitCode };
  }
  return { ok: true, processId, reason, exitCode: 0 };
}

async function main() {
  const apiKey = process.env.TONBO_API_KEY?.trim();
  if (!apiKey) {
    console.error('[tonbo-e2e] missing TONBO_API_KEY');
    process.exit(1);
  }
  const machine = process.env.TONBO_MACHINE?.trim() || 'lody-cicd';
  const apiOrigin = process.env.TONBO_API_ORIGIN?.trim() || 'https://api.us-east-1.tonbo.sh';
  const mode = process.env.SELFHOST_MODE?.trim() || 'e2e';
  const candidateSha = process.env.CANDIDATE_SHA?.trim() || '';
  const shardIndex = process.env.SHARD_INDEX?.trim() || '1';
  const shardTotal = process.env.SHARD_TOTAL?.trim() || '3';
  const runId = process.env.GITHUB_RUN_ID?.trim() || `local-${Date.now()}`;
  const attempt = process.env.GITHUB_RUN_ATTEMPT?.trim() || '1';
  const idempotencyKey =
    mode === 'full-gate'
      ? `lody-linux-gate-${runId}-${attempt}`
      : mode === 'cloud'
        ? `lody-cloud-${runId}-${attempt}`
        : `lody-e2e-${runId}-${attempt}-s${shardIndex}of${shardTotal}`;

  const requestBody = buildProcessRequest({
    candidateSha,
    mode,
    shardIndex,
    shardTotal,
    suiteLabel: process.env.SELFHOST_SUITE_LABEL?.trim(),
    selfhostE2eEnabled: process.env.SELFHOST_E2E_ENABLED?.trim(),
    checkElectronChangelog: process.env.CHECK_ELECTRON_CHANGELOG?.trim(),
    lodyE2eRetry: process.env.LODY_E2E_RETRY?.trim(),
    lodyAuthUrl: process.env.LODY_AUTH_URL?.trim(),
    lodyAuthSiteUrl: process.env.LODY_AUTH_SITE_URL?.trim(),
    lodyServerUrl: process.env.LODY_SERVER_URL?.trim(),
    siteUrl: process.env.SITE_URL?.trim(),
    electronUpdateUrl: process.env.ELECTRON_UPDATE_URL?.trim(),
    runId: process.env.GITHUB_RUN_ID,
    serverUrl: process.env.GITHUB_SERVER_URL,
    repository: process.env.GITHUB_REPOSITORY,
    feishuWebhookUrl: process.env.FEISHU_ALERT_WEBHOOK_URL,
    feishuWebhookSecret: process.env.FEISHU_ALERT_WEBHOOK_SECRET,
  });

  const result = await runTonboSelfhostE2e({
    apiOrigin,
    machine,
    apiKey,
    idempotencyKey,
    requestBody,
    maxWaitMs: (requestBody.timeout_seconds + 180) * 1000,
  });
  if (!result.ok) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`[tonbo-e2e] error=${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
