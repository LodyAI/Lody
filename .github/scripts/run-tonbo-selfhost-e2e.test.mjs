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
      '[tonbo-e2e] sync=2s',
    ].join('\n')
  );
  assert.deepEqual(lines, [
    '[selfhost-e2e] status=passed exitCode=0 suites=e2e:passed',
    '[tonbo-e2e] sync=2s',
  ]);
});

test('buildProcessRequest validates 40-char SHA and sets deterministic command', () => {
  assert.throws(
    () => buildProcessRequest({ candidateSha: 'not-a-sha', shardIndex: 1, shardTotal: 3 }),
    /40-char/
  );
  const body = buildProcessRequest({
    candidateSha: 'a'.repeat(40),
    shardIndex: 2,
    shardTotal: 3,
    runId: '12345',
  });
  assert.deepEqual(body.command, ['/workspace/run-selfhost-e2e.sh']);
  assert.equal(body.cwd, '/workspace');
  assert.equal(body.env.SELFHOST_MODE, 'e2e');
  assert.equal(body.env.SHARD_INDEX, '2');
  assert.equal(body.env.SHARD_TOTAL, '3');

  const cloudBody = buildProcessRequest({
    candidateSha: 'a'.repeat(40),
    mode: 'cloud',
    lodyE2eRetry: '1',
  });
  assert.equal(cloudBody.env.SELFHOST_MODE, 'cloud');
  assert.equal(cloudBody.env.SELFHOST_SUITE_LABEL, 'selfhost-cloud');
  assert.equal(cloudBody.env.LODY_E2E_RETRY, '1');

  const fullGateBody = buildProcessRequest({
    candidateSha: 'a'.repeat(40),
    mode: 'full-gate',
    selfhostE2eEnabled: 'true',
    checkElectronChangelog: 'true',
  });
  assert.deepEqual(fullGateBody.command, ['/workspace/run-linux-gate.sh']);
  assert.equal(fullGateBody.timeout_seconds, 5100);
  assert.equal(fullGateBody.env.SELFHOST_MODE, 'full-gate');
  assert.equal(fullGateBody.env.SELFHOST_E2E_ENABLED, 'true');
  assert.equal(fullGateBody.env.CHECK_ELECTRON_CHANGELOG, 'true');

  assert.throws(
    () => buildProcessRequest({ candidateSha: 'a'.repeat(40), mode: 'invalid' }),
    /SELFHOST_MODE/
  );
});

test('runTonboSelfhostE2e starts process, polls until ended, and filters public logs', async () => {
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
    requestBody: buildProcessRequest({
      candidateSha: 'b'.repeat(40),
      shardIndex: 1,
      shardTotal: 3,
    }),
    pollIntervalMs: 1,
    sleepImpl: async () => {},
    fetchImpl,
    log: (line) => logs.push(line),
  });

  assert.equal(result.ok, true);
  assert.deepEqual(logs, [
    '[tonbo-e2e] started machine=lody-cicd process=proc-1',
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
          ? [{ state: 'running', argv_preview: ['/workspace/run-selfhost-e2e.sh'] }]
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
    requestBody: buildProcessRequest({
      candidateSha: 'c'.repeat(40),
      shardIndex: 1,
      shardTotal: 3,
    }),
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
    '[tonbo-e2e] waiting_for_idle_slot',
    '[tonbo-e2e] started machine=lody-cicd process=proc-1',
    '[tonbo-e2e] retry_start reason=never_started process=proc-1 attempt=1',
    '[tonbo-e2e] started machine=lody-cicd process=proc-2',
    '[selfhost-e2e] status=passed exitCode=0 suites=e2e:passed',
    '[tonbo-e2e] ended process=proc-2 reason=exited exitCode=0',
  ]);
});
