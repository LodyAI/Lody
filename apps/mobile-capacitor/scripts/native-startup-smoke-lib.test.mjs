import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { parseCapSyncIosArgs, syncCapacitorIos } from './cap-sync-ios.mjs';
import {
  SMOKE_PRESERVED_COOKIE_KEY,
  SMOKE_REVOKED_SESSION_TOKEN,
  buildAndroidSharedPrefsXml,
  buildRevokedSessionSeed,
  buildSmokeProbeScript,
  collectRedirectOrigins,
  evaluateAuthRequest,
  injectSmokeProbeHtml,
  isTransientCocoaPodsError,
  parseSmokeCliArgs,
  runWithTransientRetry,
  selectIosSimulatorTarget,
  startSmokeStubServer,
  stopProcessGroup,
} from './native-startup-smoke-lib.mjs';

test('injectSmokeProbeHtml inserts probe before </head>', () => {
  const html =
    '<!doctype html><html><head><title>Lody</title></head><body><div id="root"></div></body></html>';
  const injected = injectSmokeProbeHtml(html, 'window.__probe=1;');
  assert.ok(
    injected.includes('<script data-lody-smoke-probe="1">window.__probe=1;</script>\n</head>')
  );
});

test('selectIosSimulatorTarget selects newest compatible standard iPhone and iOS runtime', () => {
  const target = selectIosSimulatorTarget({
    runtimes: [
      {
        identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5',
        name: 'iOS 26.5',
        version: '26.5',
        isAvailable: true,
        supportedDeviceTypes: [
          { name: 'iPhone 16', identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16' },
        ],
      },
      {
        identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-27-0',
        name: 'iOS 27.0',
        version: '27.0',
        isAvailable: true,
        supportedDeviceTypes: [
          { name: 'iPhone Duo', identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-Duo' },
          { name: 'iPhone 17', identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17' },
          {
            name: 'iPhone 17 Pro',
            identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro',
          },
        ],
      },
    ],
  });
  assert.equal(target.runtimeId, 'com.apple.CoreSimulator.SimRuntime.iOS-27-0');
  assert.equal(target.deviceTypeId, 'com.apple.CoreSimulator.SimDeviceType.iPhone-17');
});

test('selectIosSimulatorTarget prefers a standard iPhone runtime over a newer Duo-only runtime', () => {
  const target = selectIosSimulatorTarget({
    runtimes: [
      {
        identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-27-2',
        name: 'iOS 27.2',
        version: '27.2',
        isAvailable: true,
        supportedDeviceTypes: [
          { name: 'iPhone Duo', identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-Duo' },
        ],
      },
      {
        identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-27-1',
        name: 'iOS 27.1',
        version: '27.1',
        isAvailable: true,
        supportedDeviceTypes: [
          { name: 'iPhone 17', identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17' },
        ],
      },
    ],
  });
  assert.equal(target.runtimeId, 'com.apple.CoreSimulator.SimRuntime.iOS-27-1');
  assert.equal(target.deviceTypeId, 'com.apple.CoreSimulator.SimDeviceType.iPhone-17');

  const duoOnly = selectIosSimulatorTarget({
    runtimes: [
      {
        identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-27-2',
        name: 'iOS 27.2',
        version: '27.2',
        isAvailable: true,
        supportedDeviceTypes: [
          { name: 'iPhone Duo', identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-Duo' },
        ],
      },
    ],
  });
  assert.equal(duoOnly.runtimeId, 'com.apple.CoreSimulator.SimRuntime.iOS-27-2');
  assert.equal(duoOnly.deviceTypeId, 'com.apple.CoreSimulator.SimDeviceType.iPhone-Duo');
});

test('evaluateAuthRequest validates native capacitor-origin and rejects leaked crossDomain cookie header', () => {
  assert.equal(evaluateAuthRequest({ 'capacitor-origin': 'lody://' }).ok, true);
  assert.equal(evaluateAuthRequest({}).ok, false);
  assert.equal(
    evaluateAuthRequest({ 'capacitor-origin': 'lody://', 'better-auth-cookie': 'stale=1' }).ok,
    false
  );
});

test('startSmokeStubServer resolves on clean native startup and /login convergence', async () => {
  const stub = await startSmokeStubServer({ expectedPlatform: 'ios', timeoutMs: 5_000 });
  try {
    const resultPromise = stub.waitForResult();
    const preflight = await fetch(`${stub.origin}/api/auth/get-session`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'capacitor://localhost',
        'Access-Control-Request-Headers': 'capacitor-origin',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'capacitor://localhost');

    const authRes = await fetch(`${stub.origin}/api/auth/get-session`, {
      headers: { 'capacitor-origin': 'lody://' },
    });
    assert.equal(authRes.status, 200);
    assert.equal(await authRes.text(), 'null');

    await fetch(`${stub.origin}/__smoke__/event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'settled',
        isNative: true,
        platform: 'ios',
        booted: true,
        pathname: '/login',
        interactiveCount: 3,
        bodyText: 'Welcome to Lody AI\nSign in with Google\nContinue with email',
      }),
    });

    const result = await resultPromise;
    assert.equal(result.ok, true);
    assert.equal(result.diagnostics.authRequests.length, 1);
    assert.equal(typeof result.diagnostics.authRequests[0].elapsedMs, 'number');
    assert.equal(typeof result.diagnostics.snapshots[0].elapsedMs, 'number');
  } finally {
    await stub.close();
  }
});

test('startSmokeStubServer fails fast on Capacitor Preferences.then() unhandled rejection', async () => {
  const stub = await startSmokeStubServer({ expectedPlatform: 'ios', timeoutMs: 5_000 });
  try {
    const resultPromise = stub.waitForResult();
    await fetch(`${stub.origin}/__smoke__/event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'unhandledrejection',
        message: 'Error: "Preferences.then()" is not implemented on ios',
      }),
    });
    await assert.rejects(resultPromise, /Preferences\.then\(\)" is not implemented on ios/);
  } finally {
    await stub.close();
  }
});

test('startSmokeStubServer fails fast on BlockingWaitPlaceholder startup timeout screen', async () => {
  const stub = await startSmokeStubServer({ expectedPlatform: 'android', timeoutMs: 5_000 });
  try {
    const resultPromise = stub.waitForResult();
    await fetch(`${stub.origin}/__smoke__/event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'snapshot',
        isNative: true,
        platform: 'android',
        booted: true,
        pathname: '/',
        interactiveCount: 2,
        bodyText: 'Lody is taking too long to open\nReload Lody',
      }),
    });
    await assert.rejects(resultPromise, /Lody is taking too long to open/);
  } finally {
    await stub.close();
  }
});

test('startSmokeStubServer fails fast when better-auth-cookie leaks on native auth request', async () => {
  const stub = await startSmokeStubServer({ expectedPlatform: 'ios', timeoutMs: 5_000 });
  try {
    const resultPromise = stub.waitForResult();
    await fetch(`${stub.origin}/api/auth/get-session`, {
      headers: {
        'capacitor-origin': 'lody://',
        'better-auth-cookie': 'leaked=1',
      },
    });
    await assert.rejects(resultPromise, /crossDomainClient leaked/);
  } finally {
    await stub.close();
  }
});

test('collectRedirectOrigins and buildSmokeProbeScript embed configured endpoints', () => {
  const origins = collectRedirectOrigins({
    VITE_CONVEX_SITE_URL: 'https://custom-auth.example.com/path',
    VITE_SERVER_URL: 'https://custom-server.example.com',
  });
  assert.ok(origins.includes('https://custom-auth.example.com'));
  assert.ok(origins.includes('https://custom-server.example.com'));
  const script = buildSmokeProbeScript({
    stubOrigin: 'http://127.0.0.1:43210',
    redirectOrigins: origins,
  });
  assert.ok(script.includes('http://127.0.0.1:43210'));
  assert.ok(script.includes('https://custom-auth.example.com'));
});

test('parseSmokeCliArgs parses flags cleanly', () => {
  const parsed = parseSmokeCliArgs([
    '--',
    '--skip-build',
    '--skip-sync',
    '--udid',
    'ABC-123',
    '--timeout',
    '45000',
    '--artifact-dir',
    '/tmp/out',
  ]);
  assert.equal(parsed.skipBuild, true);
  assert.equal(parsed.skipSync, true);
  assert.equal(parsed.udid, 'ABC-123');
  assert.equal(parsed.timeoutMs, 45_000);
  assert.equal(parsed.artifactDir, '/tmp/out');
});

test('buildRevokedSessionSeed and buildAndroidSharedPrefsXml encode CapacitorStorage entries', () => {
  const seed = buildRevokedSessionSeed();
  const parsed = JSON.parse(seed.cookieValue);
  assert.equal(parsed['__Secure-better-auth.session_token'].value, SMOKE_REVOKED_SESSION_TOKEN);
  assert.equal(parsed[SMOKE_PRESERVED_COOKIE_KEY].value, 'keep-me');
  const xml = buildAndroidSharedPrefsXml({
    [seed.cookieKey]: seed.cookieValue,
    [seed.sessionDataKey]: seed.sessionDataValue,
  });
  assert.ok(xml.includes('name="better-auth_cookie"'));
  assert.ok(xml.includes('&quot;lody-smoke-revoked-session-token&quot;'));
});

test('startSmokeStubServer resetScenario verifies revoked bearer token send and native Preferences cleanup', async () => {
  const stub = await startSmokeStubServer({ expectedPlatform: 'ios', timeoutMs: 5_000 });
  try {
    stub.resetScenario({
      name: 'revoked-session-cleanup',
      expectedBearerToken: SMOKE_REVOKED_SESSION_TOKEN,
      expectClearedToken: SMOKE_REVOKED_SESSION_TOKEN,
      timeoutMs: 5_000,
    });
    const resultPromise = stub.waitForResult();

    await fetch(`${stub.origin}/api/auth/get-session`, {
      headers: {
        'capacitor-origin': 'lody://',
        authorization: `Bearer ${SMOKE_REVOKED_SESSION_TOKEN}`,
      },
    });

    await fetch(`${stub.origin}/__smoke__/event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'settled',
        isNative: true,
        platform: 'ios',
        booted: true,
        pathname: '/login',
        interactiveCount: 3,
        bodyText: 'Welcome to Lody AI\nSign in with Google\nContinue with email',
        nativePreferences: {
          cookie: null,
          sessionData: 'null',
        },
      }),
    });

    const result = await resultPromise;
    assert.equal(result.ok, true);
    assert.equal(result.diagnostics.scenario, 'revoked-session-cleanup');
    assert.equal(
      result.diagnostics.authRequests[0].authorization,
      `Bearer ${SMOKE_REVOKED_SESSION_TOKEN}`
    );
  } finally {
    await stub.close();
  }
});

test('isTransientCocoaPodsError matches transient curl/CDN download failures and rejects config/404 errors', () => {
  assert.equal(
    isTransientCocoaPodsError(
      '[!] Error installing IONFilesystemLib\n[!] /usr/bin/curl -f -L -o /tmp/file.zip https://github.com/ionic-team/ion-ios-filesystem/releases/download/1.1.4/IONFilesystemLib.zip\ncurl: (56) The requested URL returned error: 618'
    ),
    true
  );
  assert.equal(isTransientCocoaPodsError('curl: (22) The requested URL returned error: 503'), true);
  assert.equal(isTransientCocoaPodsError('curl: (22) The requested URL returned error: 429'), true);
  assert.equal(
    isTransientCocoaPodsError("CDN: trunk URL couldn't be downloaded: https://cdn.cocoapods.org/"),
    true
  );
  assert.equal(
    isTransientCocoaPodsError('curl: (28) Operation timed out after 30001 milliseconds'),
    true
  );
  assert.equal(
    isTransientCocoaPodsError('curl: (22) The requested URL returned error: 404'),
    false
  );
  assert.equal(
    isTransientCocoaPodsError(
      '[!] CocoaPods could not find compatible versions for pod "Capacitor"'
    ),
    false
  );
  assert.equal(
    isTransientCocoaPodsError('[!] Invalid `Podfile` file: syntax error, unexpected end'),
    false
  );
  assert.equal(isTransientCocoaPodsError(''), false);
});

test('runWithTransientRetry retries bounded transient CocoaPods errors and succeeds once recovered', async () => {
  const attempts = [];
  const delays = [];
  const result = await runWithTransientRetry(
    async (attempt) => {
      attempts.push(attempt);
      if (attempt < 3) {
        return {
          status: 1,
          output: 'curl: (56) The requested URL returned error: 618',
          error: null,
          errorMessage: 'cap sync ios exited with code 1',
        };
      }
      return { status: 0, output: 'Sync finished', error: null };
    },
    {
      maxRetries: 2,
      baseDelayMs: 3_000,
      sleep: async (ms) => {
        delays.push(ms);
      },
    }
  );
  assert.equal(result.status, 0);
  assert.deepEqual(attempts, [1, 2, 3]);
  assert.deepEqual(delays, [3_000, 6_000]);
});

test('runWithTransientRetry does not retry non-transient errors and stops after maxRetries', async () => {
  const nonTransientAttempts = [];
  await assert.rejects(
    runWithTransientRetry(
      async (attempt) => {
        nonTransientAttempts.push(attempt);
        return {
          status: 1,
          output: '[!] Invalid `Podfile` file: syntax error',
          error: null,
          errorMessage: 'cap sync ios exited with code 1',
        };
      },
      {
        maxRetries: 2,
        sleep: async () => {},
      }
    ),
    /cap sync ios exited with code 1/
  );
  assert.deepEqual(nonTransientAttempts, [1]);

  const exhaustedAttempts = [];
  await assert.rejects(
    runWithTransientRetry(
      async (attempt) => {
        exhaustedAttempts.push(attempt);
        return {
          status: 1,
          output: 'curl: (56) The requested URL returned error: 618',
          error: null,
          errorMessage: 'cap sync ios exited with code 1',
        };
      },
      {
        maxRetries: 2,
        sleep: async () => {},
      }
    ),
    /cap sync ios exited with code 1/
  );
  assert.deepEqual(exhaustedAttempts, [1, 2, 3]);
});

test('parseCapSyncIosArgs parses retry/update flags and forwards Capacitor args', () => {
  const parsed = parseCapSyncIosArgs([
    '--',
    '--update-only',
    '--restore-podfiles',
    '--max-retries',
    '3',
    '--base-delay-ms',
    '1500',
    '--deployment',
  ]);
  assert.equal(parsed.command, 'update');
  assert.equal(parsed.restorePodfiles, true);
  assert.equal(parsed.maxRetries, 3);
  assert.equal(parsed.baseDelayMs, 1_500);
  assert.deepEqual(parsed.extraArgs, ['--deployment']);
  assert.throws(() => parseCapSyncIosArgs(['--max-retries', '-1']), /Invalid --max-retries/);
});

test('syncCapacitorIos restores Podfiles on retry and cleans placeholder public dir in update mode', async () => {
  const scratchAppDir = mkdtempSync(join(tmpdir(), 'lody-cap-sync-ios-test-'));
  try {
    const iosAppDir = join(scratchAppDir, 'ios', 'App');
    const iosPublicDir = join(iosAppDir, 'App', 'public');
    const iosCapConfigPath = join(iosAppDir, 'App', 'capacitor.config.json');
    mkdirSync(join(iosAppDir, 'App'), { recursive: true });
    const podfilePath = join(iosAppDir, 'Podfile');
    const podfileLockPath = join(iosAppDir, 'Podfile.lock');
    writeFileSync(podfilePath, 'original-podfile\n', 'utf8');
    writeFileSync(podfileLockPath, 'original-lock\n', 'utf8');

    const observed = [];
    const delays = [];
    await syncCapacitorIos({
      appDir: scratchAppDir,
      command: 'update',
      extraArgs: ['--deployment'],
      restorePodfiles: true,
      maxRetries: 2,
      baseDelayMs: 500,
      podfileSnapshots: [
        { abs: podfilePath, content: readFileSync(podfilePath) },
        { abs: podfileLockPath, content: readFileSync(podfileLockPath) },
      ],
      sleep: async (ms) => {
        delays.push(ms);
      },
      runCommand: async (_cmd, args) => {
        observed.push({
          args,
          publicExists: existsSync(iosPublicDir),
          capConfigExists: existsSync(iosCapConfigPath),
          podfileBefore: readFileSync(podfilePath, 'utf8'),
        });
        writeFileSync(podfilePath, `mutated-attempt-${observed.length}\n`, 'utf8');
        if (observed.length === 1) {
          return {
            status: 1,
            output: 'curl: (56) The requested URL returned error: 618',
            error: null,
            errorMessage: 'cap update ios exited with code 1',
          };
        }
        return { status: 0, output: 'Update finished', error: null };
      },
    });

    assert.equal(observed.length, 2);
    assert.deepEqual(observed[0].args, [
      './node_modules/@capacitor/cli/bin/capacitor',
      'update',
      'ios',
      '--deployment',
    ]);
    assert.equal(observed[0].publicExists, true);
    assert.equal(observed[0].capConfigExists, true);
    assert.equal(observed[1].podfileBefore, 'original-podfile\n');
    assert.deepEqual(delays, [500]);
    assert.equal(existsSync(iosPublicDir), false);
    assert.equal(existsSync(iosCapConfigPath), false);
    assert.equal(readFileSync(podfilePath, 'utf8'), 'original-podfile\n');
    assert.equal(readFileSync(podfileLockPath, 'utf8'), 'original-lock\n');
  } finally {
    rmSync(scratchAppDir, { recursive: true, force: true });
  }
});

test('stopProcessGroup releases output held by children that ignore SIGTERM', async () => {
  const child = spawn('sh', ['-c', 'trap "" TERM; sleep 600 & echo ready; wait'], {
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const outputClosed = once(child.stdout, 'close');
  child.stdout.resume();
  await once(child.stdout, 'data');
  await stopProcessGroup(child, { graceMs: 50 });
  await outputClosed;
  assert.equal(child.signalCode, 'SIGKILL');
});
