import test from 'node:test';
import assert from 'node:assert/strict';
import { defaults, resolveBackendConfig } from './backend-config.mjs';

test('unconfigured mobile builds preserve production endpoints and existing credential namespace', () => {
  const production = {
    ...defaults,
    STORAGE_SUFFIX: '',
    LORO_STREAMS_WS_ENABLED: '0',
    POSTHOG_KEY: '',
    POSTHOG_HOST: '',
  };
  assert.deepEqual(resolveBackendConfig('', {}), production);
  assert.deepEqual(resolveBackendConfig('CONVEX_URL=\nCF_WORKER_URL=""', {}), production);
});

test('mobile local builds select both Convex interfaces and Worker without sharing production storage', () => {
  const text =
    'CONVEX_URL=https://rpc.test\nCONVEX_SITE_URL="https://auth.test/"\nCF_WORKER_URL=https://worker.test';
  const config = resolveBackendConfig(text, {});
  assert.equal(config.CONVEX_URL, 'https://rpc.test');
  assert.equal(config.CONVEX_SITE_URL, 'https://auth.test');
  assert.equal(config.CF_WORKER_URL, 'https://worker.test');
  assert.match(config.STORAGE_SUFFIX, /^-[a-f0-9]{24}$/);
  assert.equal(resolveBackendConfig(text, {}).STORAGE_SUFFIX, config.STORAGE_SUFFIX);
  const overridden = resolveBackendConfig(text, { CF_WORKER_URL: 'https://other.test' });
  assert.equal(overridden.CF_WORKER_URL, 'https://other.test');
  assert.notEqual(overridden.STORAGE_SUFFIX, config.STORAGE_SUFFIX);
});

test('split self-host keeps machine pairing and attachments on the Worker and isolates Streams data', () => {
  const stack = {
    CONVEX_URL: 'https://rpc.test',
    CONVEX_SITE_URL: 'https://auth.test',
    CF_WORKER_URL: 'https://worker.test',
  };
  const shared = resolveBackendConfig('', stack);
  const file = 'LODY_MOBILE_STREAMS_URL=https://Streams.test:443/';
  const split = resolveBackendConfig(file, stack);
  assert.equal(split.CF_WORKER_URL, stack.CF_WORKER_URL);
  assert.equal(split.LODY_MOBILE_STREAMS_URL, 'https://streams.test');
  assert.notEqual(split.STORAGE_SUFFIX, shared.STORAGE_SUFFIX);
  for (const value of ['', stack.CF_WORKER_URL]) {
    assert.deepEqual(
      resolveBackendConfig(file, { ...stack, LODY_MOBILE_STREAMS_URL: value }),
      shared
    );
  }
  assert.throws(() => resolveBackendConfig(file, {}), /self-host/);
  assert.throws(
    () => resolveBackendConfig('', { ...stack, LODY_MOBILE_STREAMS_URL: 'http://streams.test' }),
    /Invalid LODY_MOBILE_STREAMS_URL/
  );
});

test('invalid configured endpoints fail the build instead of silently sending credentials to production', () => {
  for (const value of [
    'http://localhost:3211',
    'https://user:secret@host.test',
    'https://host.test/path',
    'https://host.test?key=x',
    'https://host.test#x',
    'https://host.test?',
    'https://host.test#',
    'https://@host.test',
    'https:host.test',
    'https://host.test/a/..',
    'https://host.test:0',
    '$(command)',
    'bad',
  ]) {
    assert.throws(
      () => resolveBackendConfig('', { CONVEX_SITE_URL: value }),
      /Invalid CONVEX_SITE_URL/
    );
  }
});

test('changing any backend isolates native credentials and persisted account data', () => {
  const namespaces = Object.keys(defaults).map(
    (key) => resolveBackendConfig('', { [key]: 'https://local.test' }).STORAGE_SUFFIX
  );
  assert.equal(new Set(namespaces).size, 3);
  assert.ok(namespaces.every((value) => value !== ''));
});

test('the Streams WebSocket switch follows desktop rules and never moves stored data', () => {
  for (const value of ['1', 'true'])
    assert.equal(
      resolveBackendConfig('', { LODY_LORO_STREAMS_WS_ENABLED: value }).LORO_STREAMS_WS_ENABLED,
      '1'
    );
  for (const value of ['0', 'false', 'yes', 'TRUE', ' 1', ''])
    assert.equal(
      resolveBackendConfig('', { LODY_LORO_STREAMS_WS_ENABLED: value }).LORO_STREAMS_WS_ENABLED,
      '0'
    );
  assert.equal(
    resolveBackendConfig('LODY_LORO_STREAMS_WS_ENABLED=1', {}).LORO_STREAMS_WS_ENABLED,
    '1'
  );
  assert.equal(
    resolveBackendConfig('LODY_LORO_STREAMS_WS_ENABLED=1', { LODY_LORO_STREAMS_WS_ENABLED: '0' })
      .LORO_STREAMS_WS_ENABLED,
    '0'
  );
  const enabled = resolveBackendConfig('', { LODY_LORO_STREAMS_WS_ENABLED: '1' });
  assert.equal(enabled.STORAGE_SUFFIX, '');
  const local = { CF_WORKER_URL: 'https://local.test' };
  assert.equal(
    resolveBackendConfig('', { ...local, LODY_LORO_STREAMS_WS_ENABLED: '1' }).STORAGE_SUFFIX,
    resolveBackendConfig('', local).STORAGE_SUFFIX
  );
});

test('optional PostHog settings validate HTTPS origins and never alter storage namespaces', () => {
  const fromEnv = resolveBackendConfig('', {
    VITE_PUBLIC_POSTHOG_KEY: 'phc_mobile_123',
    VITE_PUBLIC_POSTHOG_HOST: 'https://us.i.posthog.com/',
  });
  assert.equal(fromEnv.POSTHOG_KEY, 'phc_mobile_123');
  assert.equal(fromEnv.POSTHOG_HOST, 'https://us.i.posthog.com');
  assert.equal(fromEnv.STORAGE_SUFFIX, '');

  const fromFile = resolveBackendConfig(
    'POSTHOG_KEY=phc_file_key\nPOSTHOG_HOST=https://eu.i.posthog.com',
    {}
  );
  assert.equal(fromFile.POSTHOG_KEY, 'phc_file_key');
  assert.equal(fromFile.POSTHOG_HOST, 'https://eu.i.posthog.com');
  assert.equal(fromFile.STORAGE_SUFFIX, '');

  assert.throws(
    () => resolveBackendConfig('', { POSTHOG_HOST: 'http://us.i.posthog.com' }),
    /Invalid POSTHOG_HOST/
  );
  assert.throws(
    () => resolveBackendConfig('', { POSTHOG_HOST: 'https://us.i.posthog.com/path' }),
    /Invalid POSTHOG_HOST/
  );
  assert.throws(
    () => resolveBackendConfig('', { POSTHOG_KEY: 'bad key with spaces' }),
    /Invalid POSTHOG_KEY/
  );
});
