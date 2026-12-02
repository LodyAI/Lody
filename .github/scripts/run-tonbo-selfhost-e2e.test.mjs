import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildProcessRequest,
  filterPublicOutputLines,
  runTonboSelfhostE2e,
} from './run-tonbo-selfhost-e2e.mjs';

test('filterPublicOutputLines keeps only sanitized selfhost/tonbo status lines', () => {
  const lines = filterPublicOutputLines(
    [
      'private stack trace /workspace/lody/secret.ts:12',
      '[selfhost-e2e] status=passed exitCode=0 suites=e2e:passed',
      'Authorization: Bearer topsecret',
      '[tonbo-e2e] stage=selfhost-e2e status=passed duration_s=120',
    ].join('\n')
  );
  assert.deepEqual(lines, [
    '[selfhost-e2e] status=passed exitCode=0 suites=e2e:passed',
    '[tonbo-e2e] stage=selfhost-e2e status=passed duration_s=120',
  ]);
});

test('buildProcessRequest validates SHA, mode, and tier and targets bootstrapper', () => {
  assert.throws(() => buildProcessRequest({ candidateSha: 'not-a-sha' }), /40-char/);
  assert.throws(
    () => buildProcessRequest({ candidateSha: 'a'.repeat(40), mode: 'invalid' }),
    /SELFHOST_MODE/
  );
  assert.throws(
    () => buildProcessRequest({ candidateSha: 'a'.repeat(40), tier: 'invalid' }),
    /TONBO_TIER/
  );

  const body = buildProcessRequest({
    candidateSha: 'a'.repeat(40),
    mode: 'all',
    tier: 'production',
    lodyE2eRetry: '1',
    timeoutSeconds: 3600,
  });
  assert.deepEqual(body.command, ['/workspace/bootstrap-selfhost-gate.sh', '--tier', 'production']);
  assert.equal(body.cwd, '/workspace');
  assert.equal(body.timeout_seconds, 3600);
  assert.equal(body.env.SELFHOST_MODE, 'all');
  assert.equal(body.env.LODY_E2E_RETRY, '1');
  assert.equal('HARNESS_SHA' in body.env, false);

  // The machine checks out exactly the harness commit the rest of the run uses.
  const pinned = buildProcessRequest({ candidateSha: 'a'.repeat(40), harnessSha: 'b'.repeat(40) });
  assert.equal(pinned.env.HARNESS_SHA, 'b'.repeat(40));
  assert.throws(
    () => buildProcessRequest({ candidateSha: 'a'.repeat(40), harnessSha: 'main; rm -rf /' }),
    /HARNESS_SHA/
  );
});

test('runTonboSelfhostE2e starts process, streams sanitized output, and returns exit status', async () => {
  const logs = [];
  let pollCount = 0;
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith('/processes') && (!init.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }
    if (url.endsWith('/processes') && init.method === 'POST') {
      return new Response(JSON.stringify({ data: { process: 'proc-1' } }), { status: 201 });
    }
    if (url.endsWith('/processes/proc-1')) {
      pollCount++;
      const body =
        pollCount < 2
          ? { data: { state: 'running' } }
          : { data: { state: 'ended', end: { reason: 'exited', exit_code: 0 } } };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    if (url.includes('/processes/proc-1/output?offset=0')) {
      return new Response(
        'internal line\n[selfhost-e2e] status=passed exitCode=0 suites=e2e:passed\n',
        { status: 200, headers: { 'tonbo-output-next-offset': '71' } }
      );
    }
    if (url.includes('/processes/proc-1/output?offset=71')) {
      return new Response('', { status: 200, headers: { 'tonbo-output-next-offset': '71' } });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const result = await runTonboSelfhostE2e({
    apiOrigin: 'https://api.us-east-1.tonbo.sh',
    machine: 'lody-cicd',
    apiKey: 'tb_test',
    idempotencyKey: 'key-1',
    tier: 'nightly',
    requestBody: buildProcessRequest({ candidateSha: 'b'.repeat(40), tier: 'nightly' }),
    pollIntervalMs: 1,
    sleepImpl: async () => {},
    fetchImpl,
    log: (line) => logs.push(line),
  });

  assert.equal(result.ok, true);
  assert.deepEqual(logs, [
    '[tonbo-e2e] started machine=lody-cicd tier=nightly process=proc-1',
    '[selfhost-e2e] status=passed exitCode=0 suites=e2e:passed',
    '[tonbo-e2e] ended process=proc-1 reason=exited exitCode=0',
  ]);
});

test('runTonboSelfhostE2e waits for busy slot and retries never_started with new idempotency key', async () => {
  const logs = [];
  const postKeys = [];
  let listCalls = 0;
  let postCalls = 0;
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith('/processes') && (!init.method || init.method === 'GET')) {
      listCalls++;
      const rows =
        listCalls === 1
          ? [
              {
                process: 'proc-old',
                state: 'running',
                argv_preview: ['/workspace/bootstrap-selfhost-gate.sh', '--tier', 'nightly'],
              },
            ]
          : [];
      return new Response(JSON.stringify({ data: rows }), { status: 200 });
    }
    if (url.endsWith('/processes') && init.method === 'POST') {
      postCalls++;
      postKeys.push(init.headers['Idempotency-Key']);
      return new Response(JSON.stringify({ data: { process: `proc-${postCalls}` } }), {
        status: 201,
      });
    }
    if (url.endsWith('/processes/proc-1')) {
      return new Response(
        JSON.stringify({
          data: { state: 'ended', end: { reason: 'never_started', exit_code: null } },
        }),
        { status: 200 }
      );
    }
    if (url.endsWith('/processes/proc-2')) {
      return new Response(
        JSON.stringify({ data: { state: 'ended', end: { reason: 'exited', exit_code: 0 } } }),
        { status: 200 }
      );
    }
    if (url.includes('/processes/proc-2/output?offset=0')) {
      return new Response('[selfhost-e2e] status=passed exitCode=0 suites=e2e:passed\n', {
        status: 200,
        headers: { 'tonbo-output-next-offset': '57' },
      });
    }
    if (url.includes('/processes/proc-2/output?offset=57')) {
      return new Response('', { status: 200, headers: { 'tonbo-output-next-offset': '57' } });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const result = await runTonboSelfhostE2e({
    apiOrigin: 'https://api.us-east-1.tonbo.sh',
    machine: 'lody-cicd',
    apiKey: 'tb_test',
    idempotencyKey: 'key-1',
    tier: 'nightly',
    requestBody: buildProcessRequest({ candidateSha: 'c'.repeat(40), tier: 'nightly' }),
    pollIntervalMs: 1,
    slotPollIntervalMs: 1,
    slotJitterMs: 0,
    retryBaseDelayMs: 1,
    sleepImpl: async () => {},
    fetchImpl,
    log: (line) => logs.push(line),
  });

  assert.equal(result.ok, true);
  assert.deepEqual(postKeys, ['key-1', 'key-1-r1']);
  assert.deepEqual(logs, [
    '[tonbo-e2e] waiting_for_idle_slot tier=nightly',
    '[tonbo-e2e] started machine=lody-cicd tier=nightly process=proc-1',
    '[tonbo-e2e] retry_start reason=never_started process=proc-1 attempt=1',
    '[tonbo-e2e] started machine=lody-cicd tier=nightly process=proc-2',
    '[selfhost-e2e] status=passed exitCode=0 suites=e2e:passed',
    '[tonbo-e2e] ended process=proc-2 reason=exited exitCode=0',
  ]);
});

test('production tier preempts a running nightly process instead of waiting behind it', async () => {
  const logs = [];
  const deleted = [];
  let nightlyRunning = true;
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith('/processes') && (!init.method || init.method === 'GET')) {
      const rows = nightlyRunning
        ? [
            {
              process: 'proc-nightly',
              state: 'running',
              argv_preview: ['/workspace/bootstrap-selfhost-gate.sh', '--tier', 'nightly'],
            },
          ]
        : [];
      return new Response(JSON.stringify({ data: rows }), { status: 200 });
    }
    if (url.endsWith('/processes/proc-nightly') && init.method === 'DELETE') {
      deleted.push('proc-nightly');
      nightlyRunning = false;
      return new Response(null, { status: 204 });
    }
    if (url.endsWith('/processes') && init.method === 'POST') {
      return new Response(JSON.stringify({ data: { process: 'proc-stable' } }), { status: 201 });
    }
    if (url.endsWith('/processes/proc-stable')) {
      return new Response(
        JSON.stringify({ data: { state: 'ended', end: { reason: 'exited', exit_code: 0 } } }),
        { status: 200 }
      );
    }
    if (url.includes('/processes/proc-stable/output?offset=0')) {
      return new Response('[selfhost-e2e] status=passed exitCode=0 suites=e2e:passed\n', {
        status: 200,
        headers: { 'tonbo-output-next-offset': '57' },
      });
    }
    if (url.includes('/processes/proc-stable/output?offset=57')) {
      return new Response('', { status: 200, headers: { 'tonbo-output-next-offset': '57' } });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const result = await runTonboSelfhostE2e({
    apiOrigin: 'https://api.us-east-1.tonbo.sh',
    machine: 'lody-cicd',
    apiKey: 'tb_test',
    idempotencyKey: 'stable-1',
    tier: 'production',
    requestBody: buildProcessRequest({ candidateSha: 'd'.repeat(40), tier: 'production' }),
    pollIntervalMs: 1,
    slotPollIntervalMs: 1,
    slotJitterMs: 0,
    sleepImpl: async () => {},
    fetchImpl,
    log: (line) => logs.push(line),
  });

  assert.equal(result.ok, true);
  assert.deepEqual(deleted, ['proc-nightly']);
  assert.deepEqual(logs, [
    '[tonbo-e2e] preempted_process process=proc-nightly for_tier=production',
    '[tonbo-e2e] waiting_for_idle_slot tier=production',
    '[tonbo-e2e] started machine=lody-cicd tier=production process=proc-stable',
    '[selfhost-e2e] status=passed exitCode=0 suites=e2e:passed',
    '[tonbo-e2e] ended process=proc-stable reason=exited exitCode=0',
  ]);
});

test('preempted nightly reports preempted=true without failing, while killed production fails closed', async () => {
  const makeFetch =
    (procId, output) =>
    async (url, init = {}) => {
      if (url.endsWith('/processes') && (!init.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (url.endsWith('/processes') && init.method === 'POST') {
        return new Response(JSON.stringify({ data: { process: procId } }), { status: 201 });
      }
      if (url.endsWith(`/processes/${procId}`)) {
        return new Response(
          JSON.stringify({ data: { state: 'ended', end: { reason: 'killed', exit_code: null } } }),
          { status: 200 }
        );
      }
      if (url.includes(`/processes/${procId}/output?offset=0`)) {
        return new Response(output, {
          status: 200,
          headers: { 'tonbo-output-next-offset': String(output.length) },
        });
      }
      if (url.includes(`/processes/${procId}/output`)) {
        return new Response('', {
          status: 200,
          headers: { 'tonbo-output-next-offset': String(output.length) },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

  const nightlyLogs = [];
  const nightlyRes = await runTonboSelfhostE2e({
    apiOrigin: 'https://api.us-east-1.tonbo.sh',
    machine: 'lody-cicd',
    apiKey: 'tb_test',
    idempotencyKey: 'nightly-preempted',
    tier: 'nightly',
    requestBody: buildProcessRequest({ candidateSha: 'e'.repeat(40), tier: 'nightly' }),
    pollIntervalMs: 1,
    sleepImpl: async () => {},
    fetchImpl: makeFetch(
      'proc-n',
      '[tonbo-e2e] status=preempted reason=preempted_by_higher_tier tier=nightly\n'
    ),
    log: (line) => nightlyLogs.push(line),
  });
  assert.equal(nightlyRes.ok, true);
  assert.equal(nightlyRes.preempted, true);
  assert.deepEqual(nightlyLogs, [
    '[tonbo-e2e] started machine=lody-cicd tier=nightly process=proc-n',
    '[tonbo-e2e] status=preempted reason=preempted_by_higher_tier tier=nightly',
    '[tonbo-e2e] ended process=proc-n reason=killed preempted=true',
  ]);

  const prodLogs = [];
  const prodRes = await runTonboSelfhostE2e({
    apiOrigin: 'https://api.us-east-1.tonbo.sh',
    machine: 'lody-cicd',
    apiKey: 'tb_test',
    idempotencyKey: 'prod-killed',
    tier: 'production',
    requestBody: buildProcessRequest({ candidateSha: 'f'.repeat(40), tier: 'production' }),
    pollIntervalMs: 1,
    sleepImpl: async () => {},
    fetchImpl: makeFetch('proc-p', ''),
    log: (line) => prodLogs.push(line),
  });
  assert.equal(prodRes.ok, false);
  assert.equal(prodRes.preempted, false);
});

test('runTonboSelfhostE2e survives transient fetch failures during start, poll, and output streaming', async () => {
  const logs = [];
  const postKeys = [];
  let postCalls = 0;
  let pollCalls = 0;
  let outCalls = 0;
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith('/processes') && (!init.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }
    if (url.endsWith('/processes') && init.method === 'POST') {
      postCalls++;
      postKeys.push(init.headers['Idempotency-Key']);
      if (postCalls === 1) throw new TypeError('fetch failed');
      return new Response(JSON.stringify({ data: { process: 'proc-net' } }), { status: 200 });
    }
    if (url.endsWith('/processes/proc-net')) {
      pollCalls++;
      if (pollCalls === 1) throw new TypeError('fetch failed');
      if (pollCalls === 2) {
        return new Response(JSON.stringify({ data: { state: 'running' } }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ data: { state: 'ended', end: { reason: 'exited', exit_code: 0 } } }),
        { status: 200 }
      );
    }
    if (url.includes('/processes/proc-net/output')) {
      outCalls++;
      if (outCalls === 1) throw new TypeError('fetch failed');
      if (url.includes('offset=0')) {
        return new Response('[selfhost-e2e] status=passed exitCode=0 suites=e2e:passed\n', {
          status: 200,
          headers: { 'tonbo-output-next-offset': '57' },
        });
      }
      return new Response('', { status: 200, headers: { 'tonbo-output-next-offset': '57' } });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const result = await runTonboSelfhostE2e({
    apiOrigin: 'https://api.us-east-1.tonbo.sh',
    machine: 'lody-cicd',
    apiKey: 'tb_test',
    idempotencyKey: 'net-key',
    tier: 'nightly',
    requestBody: buildProcessRequest({ candidateSha: 'a'.repeat(40), tier: 'nightly' }),
    pollIntervalMs: 1,
    retryBaseDelayMs: 1,
    sleepImpl: async () => {},
    fetchImpl,
    log: (line) => logs.push(line),
  });

  assert.equal(result.ok, true);
  assert.deepEqual(postKeys, ['net-key', 'net-key']);
  assert.ok(logs.includes('[tonbo-e2e] transient_network_error op=start try=1'));
  assert.ok(logs.includes('[tonbo-e2e] transient_network_error op=poll count=1'));
  assert.ok(logs.includes('[selfhost-e2e] status=passed exitCode=0 suites=e2e:passed'));
});
