import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  extractPrivateFailureDetails,
  formatPublicStatusLine,
  readLogTail,
  readNativeStartupLogTail,
  readRetryableMobileIosSetupPhase,
} from './selfhost-e2e-report.mjs';

await test('public status line exposes only suite statuses and never private paths or reasons', () => {
  const report = {
    status: 'failed',
    suites: {
      cloud: {
        status: 'failed',
        reason: '/private/loro-dev/lody/convex/internalSecret.ts exploded',
        journeys: [{ id: 'TURN-001', name: 'Send turn', status: 'failed' }],
      },
      e2e: { status: 'passed', shards: [] },
    },
  };
  const publicLine = formatPublicStatusLine(report, 1);
  assert.equal(
    publicLine,
    '[selfhost-e2e] status=failed exitCode=1 suites=cloud:failed,e2e:passed'
  );
  assert.doesNotMatch(publicLine, /convex|internalSecret|loro-dev/u);
});

await test('iOS failure reporter exposes only the last recognized phase from the private log', () => {
  const dir = mkdtempSync(join(tmpdir(), 'selfhost-report-'));
  try {
    const logPath = join(dir, 'private.log');
    writeFileSync(
      logPath,
      [
        '[mobile-ios-auth-smoke] Ensuring selfhost stack (instance=internal-name)...',
        '[mobile-ios-auth-smoke] Preparing mobile iOS test-build for https://private.example...',
        '[mobile-ios-auth-smoke] Launching ai.lody.mobile on simulator...',
        '[mobile-ios-auth-smoke] Diagnostics saved to /private/diag.json:',
        JSON.stringify(
          {
            authRequests: [
              {
                pathname: '/api/auth/get-session',
                status: 0,
                hasBearer: true,
                networkError:
                  'TimeoutError: Session request timed out after 8000ms for secret-user',
              },
            ],
            convexWs: { openCount: 0, queryUpdatedCount: 0 },
          },
          null,
          2
        ),
        '[mobile-ios-auth-smoke] FAIL: Error: Timed out after 90000ms waiting for ios authenticated startup (route=/private-slug)',
        'unrelated output [mobile-ios-auth-smoke] PASS (should be ignored)',
      ].join('\n'),
      'utf8'
    );
    const reporterPath = fileURLToPath(new URL('./selfhost-e2e-report.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [reporterPath, dir, '1', logPath], {
      encoding: 'utf8',
      env: {
        ...process.env,
        FEISHU_ALERT_WEBHOOK_URL: '',
        SELFHOST_SUITE_LABEL: 'selfhost-mobile-ios-smoke',
      },
    });
    assert.equal(result.status, 1);
    assert.deepEqual(result.stdout.trim().split('\n'), [
      '[selfhost-e2e] status=failed exitCode=1 suites=unavailable',
      '[selfhost-e2e] mobile-ios-phase=verify-auth',
      '[selfhost-e2e] mobile-ios-reason=startup-timeout',
      '[selfhost-e2e] mobile-ios-auth=reqs=1 statuses=0 bearer=1 err=TimeoutError ws=0/0',
    ]);
    assert.doesNotMatch(result.stdout, /private-slug|secret-user|diag\.json/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test('private failure details retain journey and shard breakdown for internal Feishu alerts', () => {
  const details = extractPrivateFailureDetails({
    status: 'failed',
    suites: {
      cloud: {
        status: 'failed',
        journeys: [{ id: 'TURN-001', name: 'Send turn', status: 'failed' }],
      },
      e2e: {
        status: 'failed',
        shards: [{ id: 'recovery', status: 'failed' }],
      },
    },
  });
  const text = details.join('\n');
  assert.match(text, /TURN-001/u);
  assert.match(text, /recovery/u);
});

await test('readLogTail extracts ANSI-stripped trailing lines for private Feishu failure cards', () => {
  const dir = mkdtempSync(join(tmpdir(), 'selfhost-report-'));
  try {
    const logPath = join(dir, 'selfhost.log');
    writeFileSync(
      logPath,
      ['line 1', '\u001B[31mError: spawn mkcert ENOENT\u001B[0m', '', 'stack line 3'].join('\n'),
      'utf8'
    );
    const tail = readLogTail(logPath, { maxLines: 2, maxChars: 200 });
    assert.equal(tail, 'Error: spawn mkcert ENOENT\nstack line 3');

    const harnessLog = join(dir, 'harness.log');
    writeFileSync(harnessLog, 'attachment-worker exit code=1\n', 'utf8');
    const startupTail = readNativeStartupLogTail(
      `[local-stack] Native startup failed; see ${harnessLog}`
    );
    assert.equal(startupTail, 'attachment-worker exit code=1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test('only iOS failures before the app launches are retryable fixture setup failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'selfhost-report-'));
  try {
    const logPath = join(dir, 'private.log');
    const write = (...lines) => writeFileSync(logPath, lines.join('\n'), 'utf8');
    // A dependency download failing before the harness logs anything.
    write('ERR_PNPM_FETCH_618 https://release-assets.example/private.tgz');
    assert.equal(readRetryableMobileIosSetupPhase(logPath), 'prepare-run');
    write(
      '[mobile-ios-auth-smoke] Ensuring selfhost stack (instance=internal)...',
      '[mobile-ios-auth-smoke] Booting simulator 1234 and installing run CA...',
      '[mobile-ios-auth-smoke] FAIL: Error: simctl boot exited with code 149'
    );
    assert.equal(readRetryableMobileIosSetupPhase(logPath), 'prepare-simulator');
    write(
      '[mobile-ios-auth-smoke] Launching ai.lody.mobile on simulator...',
      '[mobile-ios-auth-smoke] FAIL: Error: Seeded authenticated session was not accepted'
    );
    assert.equal(readRetryableMobileIosSetupPhase(logPath), null);
    assert.equal(readRetryableMobileIosSetupPhase(join(dir, 'missing.log')), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test('a suite that passes after a fixture retry says so publicly without private detail', () => {
  const dir = mkdtempSync(join(tmpdir(), 'selfhost-report-'));
  try {
    const summaryDir = join(dir, 'local-stack', '.state', 'verify-release', 'run-2');
    mkdirSync(summaryDir, { recursive: true });
    writeFileSync(
      join(summaryDir, 'summary.json'),
      JSON.stringify({ status: 'passed', suites: { 'mobile-ios-smoke': { status: 'passed' } } })
    );
    const reporterPath = fileURLToPath(new URL('./selfhost-e2e-report.mjs', import.meta.url));
    const run = (phase) =>
      spawnSync(process.execPath, [reporterPath, dir, '0', join(dir, 'second.log')], {
        encoding: 'utf8',
        env: {
          ...process.env,
          FEISHU_ALERT_WEBHOOK_URL: '',
          SELFHOST_SUITE_LABEL: 'selfhost-mobile-ios-smoke',
          SELFHOST_FIXTURE_RETRY_PHASE: phase,
        },
      });
    const retried = run('start-selfhost');
    assert.equal(retried.status, 0);
    assert.deepEqual(retried.stdout.trim().split('\n'), [
      '[selfhost-e2e] status=passed exitCode=0 suites=mobile-ios-smoke:passed',
      '[selfhost-e2e] fixture-retry phase=start-selfhost outcome=passed',
    ]);
    // The phase is echoed publicly, so only known phase names are accepted.
    assert.doesNotMatch(run('/private/path').stdout, /fixture-retry|private/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
