import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildNativeAndroidGradleEnv,
  parseAndroidFirebaseConfig,
} from './android-native-firebase-props.mjs';

const scriptPath = fileURLToPath(new URL('./android-native-firebase-props.mjs', import.meta.url));

function validGoogleServicesJson(overrides = {}) {
  return JSON.stringify({
    project_info: {
      project_id: 'lody-test',
      project_number: '1234567890',
      ...overrides.project_info,
    },
    client: overrides.client ?? [
      {
        client_info: {
          mobilesdk_app_id: '1:1234567890:android:abcdef0123456789',
          android_client_info: { package_name: 'ai.lody.android' },
        },
        api_key: [{ current_key: 'AIzaSyTestPublicClientKey123' }],
      },
    ],
    ...overrides.root,
  });
}

await test('extracts Firebase Android client Gradle properties and OneSignal app ID', () => {
  const env = buildNativeAndroidGradleEnv({
    firebaseJson: validGoogleServicesJson(),
    oneSignalAppId: '930dcd5c-3534-46aa-805d-f279f008f80b',
  });
  assert.deepEqual(env, {
    ORG_GRADLE_PROJECT_LODY_FIREBASE_APP_ID: '1:1234567890:android:abcdef0123456789',
    ORG_GRADLE_PROJECT_LODY_FIREBASE_API_KEY: 'AIzaSyTestPublicClientKey123',
    ORG_GRADLE_PROJECT_LODY_FIREBASE_PROJECT_ID: 'lody-test',
    ORG_GRADLE_PROJECT_LODY_FIREBASE_SENDER_ID: '1234567890',
    ORG_GRADLE_PROJECT_LODY_ONESIGNAL_APP_ID: '930dcd5c-3534-46aa-805d-f279f008f80b',
  });
});

for (const [label, raw] of [
  ['empty input', ''],
  ['malformed JSON', '{bad-secret-value'],
  ['service account JSON', JSON.stringify({ type: 'service_account', private_key: '-----BEGIN' })],
  [
    'wrong package name',
    validGoogleServicesJson({
      client: [
        {
          client_info: {
            mobilesdk_app_id: '1:1234567890:android:abcdef0123456789',
            android_client_info: { package_name: 'com.other.app' },
          },
          api_key: [{ current_key: 'AIzaSyTest' }],
        },
      ],
    }),
  ],
  [
    'mismatched sender and app ID',
    validGoogleServicesJson({
      client: [
        {
          client_info: {
            mobilesdk_app_id: '1:9999999999:android:abcdef0123456789',
            android_client_info: { package_name: 'ai.lody.android' },
          },
          api_key: [{ current_key: 'AIzaSyTest' }],
        },
      ],
    }),
  ],
  [
    'newline injection in API key',
    validGoogleServicesJson({
      client: [
        {
          client_info: {
            mobilesdk_app_id: '1:1234567890:android:abcdef0123456789',
            android_client_info: { package_name: 'ai.lody.android' },
          },
          api_key: [{ current_key: 'AIzaSyTest\nINJECTED=1' }],
        },
      ],
    }),
  ],
]) {
  await test(`rejects ${label} without leaking raw payload`, () => {
    assert.throws(
      () => parseAndroidFirebaseConfig(raw),
      (err) => {
        assert.ok(err instanceof Error);
        assert.ok(!err.message.includes('bad-secret-value'));
        assert.ok(!err.message.includes('-----BEGIN'));
        return true;
      }
    );
  });
}

await test('allows omitted push overrides when requireConfig is false (staging) while still validating present values', () => {
  assert.deepEqual(
    buildNativeAndroidGradleEnv({
      firebaseJson: '',
      oneSignalAppId: '',
      requireConfig: false,
    }),
    {}
  );
  assert.throws(() =>
    buildNativeAndroidGradleEnv({
      firebaseJson: '{bad',
      oneSignalAppId: '',
      requireConfig: false,
    })
  );
});

await test('CLI writes ORG_GRADLE_PROJECT_* entries to GITHUB_ENV without printing values', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lody-android-firebase-props-'));
  const githubEnv = path.join(dir, 'github-env');
  try {
    const result = spawnSync(process.execPath, [scriptPath], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_ENV: githubEnv,
        PUSH_ANDROID_GOOGLE_SERVICES_JSON: validGoogleServicesJson(),
        LODY_ONESIGNAL_APP_ID: '930dcd5c-3534-46aa-805d-f279f008f80b',
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes('AIzaSyTestPublicClientKey123'));
    assert.ok(!result.stdout.includes('930dcd5c-3534-46aa-805d-f279f008f80b'));
    const written = await readFile(githubEnv, 'utf8');
    assert.match(written, /^ORG_GRADLE_PROJECT_LODY_FIREBASE_PROJECT_ID=lody-test$/mu);
    assert.match(written, /^ORG_GRADLE_PROJECT_LODY_FIREBASE_SENDER_ID=1234567890$/mu);
    assert.match(
      written,
      /^ORG_GRADLE_PROJECT_LODY_FIREBASE_APP_ID=1:1234567890:android:abcdef0123456789$/mu
    );
    assert.match(
      written,
      /^ORG_GRADLE_PROJECT_LODY_FIREBASE_API_KEY=AIzaSyTestPublicClientKey123$/mu
    );
    assert.match(
      written,
      /^ORG_GRADLE_PROJECT_LODY_ONESIGNAL_APP_ID=930dcd5c-3534-46aa-805d-f279f008f80b$/mu
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
