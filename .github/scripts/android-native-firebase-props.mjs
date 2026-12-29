import assert from 'node:assert/strict';
import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const ANDROID_PACKAGE_NAME = 'ai.lody.android';
const SAFE_VALUE = /^[^\r\n\0]+$/u;
const SAFE_GRADLE_LITERAL = /^[A-Za-z0-9._:-]+$/u;

function nonempty(input) {
  return typeof input === 'string' && input.trim().length > 0;
}

function assertSafeGradleValue(name, value) {
  assert.ok(
    typeof value === 'string' && SAFE_VALUE.test(value) && SAFE_GRADLE_LITERAL.test(value),
    `Invalid native Android Gradle property ${name}`
  );
  return value;
}

export function parseAndroidFirebaseConfig(rawJson) {
  assert.ok(nonempty(rawJson), 'Missing PUSH_ANDROID_GOOGLE_SERVICES_JSON');
  let value;
  try {
    value = JSON.parse(rawJson);
  } catch {
    // Never include raw input bytes in CI error messages.
    throw new Error('Firebase Android client configuration must be valid JSON');
  }
  assert.ok(
    value && typeof value === 'object' && !value.private_key && value.type !== 'service_account',
    'Expected Firebase Android CLIENT google-services.json, never a service account'
  );
  const client = Array.isArray(value.client)
    ? value.client.find(
        (entry) => entry?.client_info?.android_client_info?.package_name === ANDROID_PACKAGE_NAME
      )
    : undefined;
  assert.ok(client, `Firebase configuration must contain Android package ${ANDROID_PACKAGE_NAME}`);

  const projectId = value.project_info?.project_id?.trim() ?? '';
  const senderId = value.project_info?.project_number?.trim() ?? '';
  const appId = client.client_info?.mobilesdk_app_id?.trim() ?? '';
  const apiKey =
    (Array.isArray(client.api_key)
      ? client.api_key.find((entry) => nonempty(entry?.current_key))?.current_key
      : ''
    )?.trim() ?? '';

  assert.ok(
    nonempty(projectId) &&
      /^\d+$/u.test(senderId) &&
      appId.startsWith(`1:${senderId}:android:`) &&
      nonempty(apiKey),
    'Firebase Android client configuration is missing project, app ID or API key'
  );

  return {
    LODY_FIREBASE_APP_ID: assertSafeGradleValue('LODY_FIREBASE_APP_ID', appId),
    LODY_FIREBASE_API_KEY: assertSafeGradleValue('LODY_FIREBASE_API_KEY', apiKey),
    LODY_FIREBASE_PROJECT_ID: assertSafeGradleValue('LODY_FIREBASE_PROJECT_ID', projectId),
    LODY_FIREBASE_SENDER_ID: assertSafeGradleValue('LODY_FIREBASE_SENDER_ID', senderId),
  };
}

export function buildNativeAndroidGradleEnv({
  firebaseJson,
  oneSignalAppId,
  requireConfig = true,
}) {
  const result = {};

  if (requireConfig || nonempty(firebaseJson)) {
    const firebase = parseAndroidFirebaseConfig(firebaseJson);
    result.ORG_GRADLE_PROJECT_LODY_FIREBASE_APP_ID = firebase.LODY_FIREBASE_APP_ID;
    result.ORG_GRADLE_PROJECT_LODY_FIREBASE_API_KEY = firebase.LODY_FIREBASE_API_KEY;
    result.ORG_GRADLE_PROJECT_LODY_FIREBASE_PROJECT_ID = firebase.LODY_FIREBASE_PROJECT_ID;
    result.ORG_GRADLE_PROJECT_LODY_FIREBASE_SENDER_ID = firebase.LODY_FIREBASE_SENDER_ID;
  }

  const normalizedOneSignal = (oneSignalAppId ?? '').trim();
  if (requireConfig || nonempty(normalizedOneSignal)) {
    assert.ok(nonempty(normalizedOneSignal), 'Missing LODY_ONESIGNAL_APP_ID');
    assertSafeGradleValue('LODY_ONESIGNAL_APP_ID', normalizedOneSignal);
    result.ORG_GRADLE_PROJECT_LODY_ONESIGNAL_APP_ID = normalizedOneSignal;
  }

  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const envPath = process.env.GITHUB_ENV;
  assert.ok(nonempty(envPath), 'Missing GITHUB_ENV');
  const requireConfig = process.env.REQUIRE_ANDROID_PUSH_CONFIG !== 'false';
  const entries = buildNativeAndroidGradleEnv({
    firebaseJson: process.env.PUSH_ANDROID_GOOGLE_SERVICES_JSON,
    oneSignalAppId: process.env.LODY_ONESIGNAL_APP_ID,
    requireConfig,
  });
  const lines = Object.entries(entries)
    .map(([key, value]) => `${key}=${value}\n`)
    .join('');
  if (lines.length > 0) {
    await appendFile(envPath, lines);
    console.log('Native Android push Gradle properties validated and exported.');
  } else {
    console.log('No native Android push overrides provided; using repository defaults.');
  }
}
