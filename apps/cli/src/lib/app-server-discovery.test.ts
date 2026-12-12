import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { version as cliVersion } from '@/pkg';
import {
  APP_PROTOCOL_VERSION,
  APP_SERVER_ENDPOINT_ENV,
  APP_SERVER_INVOCATION_TOKEN_ENV,
  APP_SERVER_RUNNER_TOKEN_ENV,
  APP_SERVER_TRANSPORT_RAW_PIPE_V1,
  AppServerDiscoveryError,
  AppServerUpgradeRequiredError,
  USE_APP_SERVER_ENV,
  detectAppServerUpgradeWhenLegacyMissing,
  discoverAppServer,
  getAppServerMetadataPath,
  hasLegacyDaemonSockets,
  parseAppServerEndpoint,
  readAppServerMetadata,
  resolveRunnerCredentials,
} from './app-server-discovery';
import { ensureDaemonReachable, localMachineRpc } from './command-runtime';

const tempDirs: string[] = [];

function makePrivateDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-app-server-disc-'));
  if (process.platform !== 'win32') {
    fs.chmodSync(dir, 0o700);
  }
  tempDirs.push(dir);
  return dir;
}

function writeAppServerJson(dataDir: string, payload: unknown, mode: number = 0o600): string {
  const runDir = path.join(dataDir, 'run');
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    fs.chmodSync(runDir, 0o700);
  }
  const filePath = getAppServerMetadataPath(dataDir);
  fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, { mode });
  if (process.platform !== 'win32') {
    fs.chmodSync(filePath, mode);
  }
  return filePath;
}

describe('app-server-discovery', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns absent when app-server.json does not exist', () => {
    const dataDir = makePrivateDataDir();
    const res = discoverAppServer({ dataDir, env: {} });
    expect(res.status).toBe('absent');
    expect(detectAppServerUpgradeWhenLegacyMissing({ dataDir, env: {} })).toBeNull();
  });

  it('parses valid app-server.json with unix:// and pipe:// endpoints', () => {
    const dataDir = makePrivateDataDir();
    const sockPath = path.join(dataDir, 'run', 'app-server.sock');
    writeAppServerJson(dataDir, {
      pid: process.pid,
      endpoint: `unix://${sockPath}`,
      protocolVersion: APP_PROTOCOL_VERSION,
      version: '0.120.0',
      transport: APP_SERVER_TRANSPORT_RAW_PIPE_V1,
    });

    const discovery = discoverAppServer({ dataDir, env: {} });
    expect(discovery.status).toBe('ready');
    if (discovery.status === 'ready') {
      expect(discovery.parsedEndpoint).toEqual({
        kind: 'unix',
        endpoint: `unix://${sockPath}`,
        ipcPath: sockPath,
      });
      expect(discovery.metadata?.version).toBe('0.120.0');
    }

    const pipeParsed = parseAppServerEndpoint('pipe://lody-app-server-test');
    expect(pipeParsed).toEqual({
      kind: 'pipe',
      endpoint: 'pipe://lody-app-server-test',
      ipcPath: '\\\\.\\pipe\\lody-app-server-test',
    });
  });

  it('rejects loopback TCP, HTTP, and WebSocket endpoints', () => {
    for (const bad of [
      'ws://127.0.0.1:8080',
      'wss://localhost:9443',
      'http://127.0.0.1:3000',
      'tcp://127.0.0.1:9000',
      'unix://127.0.0.1:9000',
    ]) {
      expect(() => parseAppServerEndpoint(bad)).toThrowError(AppServerDiscoveryError);
    }
  });

  it('rejects permissive file permissions, symlinks, and credential fields in app-server.json', () => {
    const dataDir = makePrivateDataDir();

    if (process.platform !== 'win32') {
      writeAppServerJson(
        dataDir,
        {
          pid: process.pid,
          endpoint: 'unix:///tmp/app.sock',
          protocolVersion: 1,
          version: '0.120.0',
          transport: 'raw-pipe-v1',
        },
        0o644
      );
      expect(() => readAppServerMetadata({ dataDir })).toThrowError(
        expect.objectContaining({ code: 'APP_SERVER_INSECURE_PERMISSIONS' })
      );
    }

    const metaPath = writeAppServerJson(
      dataDir,
      {
        pid: process.pid,
        endpoint: 'unix:///tmp/app.sock',
        protocolVersion: 1,
        version: '0.120.0',
        transport: 'raw-pipe-v1',
        runnerToken: 'must-never-be-in-metadata',
      },
      0o600
    );
    expect(() => readAppServerMetadata({ dataDir })).toThrowError(
      expect.objectContaining({ code: 'APP_SERVER_INVALID_METADATA' })
    );

    if (process.platform !== 'win32') {
      const target = path.join(dataDir, 'real.json');
      fs.writeFileSync(target, '{}', { mode: 0o600 });
      fs.rmSync(metaPath);
      fs.symlinkSync(target, metaPath);
      expect(() => readAppServerMetadata({ dataDir })).toThrowError(
        expect.objectContaining({ code: 'APP_SERVER_INSECURE_PERMISSIONS' })
      );
    }
  });

  it('produces actionable upgrade prompt when protocolVersion or transport is incompatible', () => {
    const dataDir = makePrivateDataDir();
    writeAppServerJson(dataDir, {
      pid: process.pid,
      endpoint: 'unix:///tmp/app.sock',
      protocolVersion: 99,
      version: '1.2.3',
      transport: 'raw-pipe-v1',
    });

    const verResult = discoverAppServer({ dataDir, env: {} });
    expect(verResult.status).toBe('incompatible');
    if (verResult.status === 'incompatible') {
      expect(verResult.error).toBeInstanceOf(AppServerUpgradeRequiredError);
      expect(verResult.error.message).toContain(cliVersion);
      expect(verResult.error.message).toContain('1.2.3');
      expect(verResult.error.message).toContain('protocol v99');
      expect(verResult.error.message).toContain('npm install -g lody@latest');
    }

    writeAppServerJson(dataDir, {
      pid: process.pid,
      endpoint: 'unix:///tmp/app.sock',
      protocolVersion: 1,
      version: '1.2.4',
      transport: 'raw-pipe-v2',
    });

    const transportResult = discoverAppServer({ dataDir, env: {} });
    expect(transportResult.status).toBe('incompatible');
    if (transportResult.status === 'incompatible') {
      expect(transportResult.error.message).toContain('raw-pipe-v2');
      expect(transportResult.error.message).toContain('1.2.4');
      expect(transportResult.error.message).toContain(cliVersion);
      expect(transportResult.error.message).toContain('lody daemon upgrade');
    }
  });

  it('produces D2-A upgrade prompt when p.sock/c.sock/dp.sock are missing and app-server.json exists', async () => {
    const dataDir = makePrivateDataDir();
    writeAppServerJson(dataDir, {
      pid: process.pid,
      endpoint: `unix://${path.join(dataDir, 'run', 'app-server.sock')}`,
      protocolVersion: 1,
      version: '0.125.0',
      transport: 'raw-pipe-v1',
    });

    expect(hasLegacyDaemonSockets(dataDir, {})).toBe(false);
    const err = detectAppServerUpgradeWhenLegacyMissing({ dataDir, env: {} });
    expect(err).toBeInstanceOf(AppServerUpgradeRequiredError);
    expect(err?.message).toContain('p.sock/c.sock/dp.sock');
    expect(err?.message).toContain('0.125.0');
    expect(err?.message).toContain(cliVersion);
    expect(err?.message).toContain('npm install -g lody@latest');

    vi.stubEnv('LODY_DATA_DIR', dataDir);
    vi.stubEnv(APP_SERVER_RUNNER_TOKEN_ENV, '');
    vi.stubEnv(USE_APP_SERVER_ENV, '');
    vi.stubEnv(APP_SERVER_ENDPOINT_ENV, '');

    await expect(ensureDaemonReachable()).rejects.toThrowError(AppServerUpgradeRequiredError);
    await expect(
      localMachineRpc({
        machineId: 'm1',
        workspaceId: 'w1',
        method: 'machine/status',
        params: {},
      })
    ).rejects.toThrowError(AppServerUpgradeRequiredError);

    fs.writeFileSync(path.join(dataDir, 'run', 'p.sock'), '');
    expect(hasLegacyDaemonSockets(dataDir, {})).toBe(true);
    expect(detectAppServerUpgradeWhenLegacyMissing({ dataDir, env: {} })).toBeNull();
  });

  it('resolves runnerToken and invocationToken strictly from memory or env', () => {
    expect(() => resolveRunnerCredentials({ env: {} })).toThrowError(
      expect.objectContaining({ code: 'APP_SERVER_TOKEN_REQUIRED' })
    );

    const fromEnv = resolveRunnerCredentials({
      env: {
        [APP_SERVER_RUNNER_TOKEN_ENV]: 'run_env_secret',
        [APP_SERVER_INVOCATION_TOKEN_ENV]: 'inv_env_secret',
      },
    });
    expect(fromEnv).toEqual({
      runnerToken: 'run_env_secret',
      invocationToken: 'inv_env_secret',
    });

    const fromMemory = resolveRunnerCredentials({
      runnerToken: 'run_mem_secret',
      invocationToken: 'inv_mem_secret',
      env: {
        [APP_SERVER_RUNNER_TOKEN_ENV]: 'run_env_secret',
      },
    });
    expect(fromMemory).toEqual({
      runnerToken: 'run_mem_secret',
      invocationToken: 'inv_mem_secret',
    });
  });
});
