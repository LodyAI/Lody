import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkSourceDaemonInstaller } from './check-installer.mjs';

async function fixture(run) {
  const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-install-gate-'));
  const marker = path.join(sourceRoot, 'packages/components/src/lib/daemon-installation.ts');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, '// synthetic installer client');
  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.pathname.startsWith('/api/install/')) {
      const platform = url.pathname.split('/').at(-1);
      const channel = url.pathname.split('/').at(-2);
      const distribution = channel === 'next' ? 'lody-cloud-next-daemon' : 'lody-cloud-daemon';
      return new Response(
        [
          'LODY-DAEMON-INSTALL-1',
          'lody-cloud',
          distribution,
          '1.2.3',
          channel,
          platform,
          'daemon.gz',
          'a'.repeat(64),
          '10',
          'b'.repeat(64),
          '20',
          '',
        ].join('\n')
      );
    }
    return new Response(null, {
      headers: { 'content-type': 'text/plain', 'content-length': '10' },
    });
  };
  try {
    await run(
      {
        sourceRoot,
        channel: 'stable',
        expectedVersion: '1.2.3',
        baseUrl: 'https://artifact.example.invalid',
        fetchImpl,
      },
      marker
    );
  } finally {
    fs.rmSync(sourceRoot, { recursive: true, force: true });
  }
}

test('allows new clients only with both scripts and all six capsule/Node downloads', async () => {
  await fixture(async (options) =>
    assert.deepEqual(await checkSourceDaemonInstaller(options), {
      status: 'ready',
      channel: 'stable',
    })
  );
});
test('blocks a first rollout when one platform, script or Node archive is unavailable', async () => {
  for (const failed of ['/api/install/daemon/stable/win32-arm64', '/install.ps1', '/node.gz'])
    await fixture(async (options) => {
      const original = options.fetchImpl;
      options.fetchImpl = async (input) =>
        new URL(input).pathname.endsWith(failed)
          ? new Response(null, { status: 404 })
          : original(input);
      await assert.rejects(checkSourceDaemonInstaller(options), /not ready/);
    });
});
test('blocks stale channel pointers after a successful new binary publication', async () => {
  await fixture(async (options) =>
    assert.rejects(
      checkSourceDaemonInstaller({ ...options, expectedVersion: '1.2.4' }),
      /identity mismatch/
    )
  );
});
test('does not add a network dependency to recovery of old npx clients', async () => {
  await fixture(async (options, marker) => {
    fs.unlinkSync(marker);
    options.fetchImpl = async () => {
      throw new Error('legacy recovery must not fetch installer');
    };
    assert.deepEqual(await checkSourceDaemonInstaller(options), { status: 'legacy' });
  });
});

test('checks the independent Next and Nightly installation channels', async () => {
  for (const channel of ['next', 'nightly'])
    await fixture(async (options) =>
      assert.deepEqual(await checkSourceDaemonInstaller({ ...options, channel }), {
        status: 'ready',
        channel,
      })
    );
});

test('retries transient 5xx responses when checking newly published daemon installer metadata', async () => {
  await fixture(async (options) => {
    const original = options.fetchImpl;
    let darwinAttempts = 0;
    const delays = [];
    options.fetchImpl = async (input) => {
      if (new URL(input).pathname === '/api/install/daemon/nightly/darwin-arm64') {
        darwinAttempts++;
        if (darwinAttempts < 3) return new Response(null, { status: 500 });
      }
      return original(input);
    };
    assert.deepEqual(
      await checkSourceDaemonInstaller({
        ...options,
        channel: 'nightly',
        retryDelayMs: 100,
        sleepImpl: async (ms) => {
          delays.push(ms);
        },
      }),
      { status: 'ready', channel: 'nightly' }
    );
    assert.equal(darwinAttempts, 3);
    assert.deepEqual(delays, [100, 200]);
  });
});

/** The route answers `?runtime=rust` from the Rust channel pointers and nothing else. */
async function rustFixture(run) {
  await fixture(async (options) => {
    const requests = [];
    const fetchImpl = async (input, init) => {
      const url = new URL(input);
      requests.push(`${init?.method ?? 'GET'} ${url.pathname}${url.search}`);
      if (url.pathname.startsWith('/api/install/')) {
        if (url.searchParams.get('runtime') !== 'rust') return new Response(null, { status: 404 });
        const [platform, channel] = [
          url.pathname.split('/').at(-1),
          url.pathname.split('/').at(-2),
        ];
        if (/^win32-/.test(platform)) return new Response(null, { status: 404 });
        return new Response(
          [
            'LODY-DAEMON-INSTALL-1',
            'lody-cloud',
            'lody-rs-daemon',
            '1.2.3-nightly.4',
            channel,
            platform,
            'lody.gz',
            'a'.repeat(64),
            '10',
            'b'.repeat(64),
            '20',
            '',
          ].join('\n')
        );
      }
      if (url.pathname.endsWith('/node.gz')) return new Response(null, { status: 404 });
      return new Response(null, {
        headers: { 'content-type': 'text/plain', 'content-length': '10' },
      });
    };
    await run(
      {
        ...options,
        channel: 'nightly',
        runtime: 'rust',
        expectedVersion: '1.2.3-nightly.4',
        fetchImpl,
      },
      requests
    );
  });
}

test('checks the Rust daemon on its four platforms without a Node runtime or Windows', async () => {
  await rustFixture(async (options, requests) => {
    assert.deepEqual(await checkSourceDaemonInstaller(options), {
      status: 'ready',
      channel: 'nightly',
      runtime: 'rust',
    });
    const metadata = requests.filter((request) => request.includes('/api/install/'));
    assert.deepEqual(metadata.map((request) => request.split('/').at(-1)).sort(), [
      'darwin-arm64?runtime=rust',
      'darwin-x64?runtime=rust',
      'linux-arm64?runtime=rust',
      'linux-x64?runtime=rust',
    ]);
    assert.equal(requests.filter((request) => request.endsWith('/lody.gz')).length, 4);
    assert.equal(
      requests.some((request) => request.includes('node.gz')),
      false
    );
    assert.equal(
      requests.some((request) => request.includes('lody-cloud-daemon')),
      false
    );
  });
});

test('blocks the Rust check on a Node-shaped, stale, malformed or unpublished Rust release', async () => {
  const changes = [
    [/identity mismatch/, (fields) => (fields[6] = 'daemon.gz')],
    [/identity mismatch/, (fields) => (fields[2] = 'lody-cloud-daemon')],
    [/identity mismatch/, (fields) => (fields[3] = '1.2.3-nightly.3')],
    [/Invalid installer artifact identity/, (fields) => (fields[7] = 'A'.repeat(64))],
  ];
  for (const [message, change] of changes)
    await rustFixture(async (options) => {
      const original = options.fetchImpl;
      options.fetchImpl = async (input, init) => {
        const response = await original(input, init);
        if (!new URL(input).pathname.startsWith('/api/install/') || !response.ok) return response;
        const fields = (await response.text()).split('\n');
        change(fields);
        return new Response(fields.join('\n'));
      };
      await assert.rejects(checkSourceDaemonInstaller(options), message);
    });
  await rustFixture(async (options) => {
    const original = options.fetchImpl;
    options.fetchImpl = async (input, init) =>
      new URL(input).pathname.endsWith('/linux-arm64/lody.gz')
        ? new Response(null, { status: 404 })
        : original(input, init);
    await assert.rejects(checkSourceDaemonInstaller(options), /not ready/);
  });
  await rustFixture(async (options) => {
    options.fetchImpl = async (input) =>
      new Response(null, {
        status: new URL(input).pathname.startsWith('/api/install/') ? 404 : 200,
        headers: { 'content-type': 'text/plain' },
      });
    await assert.rejects(checkSourceDaemonInstaller(options), /not ready/);
  });
  await rustFixture(async (options) => {
    for (const change of [{ channel: 'stable' }, { channel: 'next' }, { runtime: 'go' }])
      await assert.rejects(
        checkSourceDaemonInstaller({ ...options, ...change }),
        /nightly only|runtime/
      );
  });
});
