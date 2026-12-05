import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  AuthClient,
  isRetryableTokenValidationFailure,
  loadAuthInfo,
  performLoginWithAuthCredential,
  resolveDefaultMachineName,
  saveAuthInfo,
  validateExistingToken,
} from './auth';
import { loadEnv } from '@/utils/const';
import { getConfigPath } from '@/utils';
import type { Logger } from '@/utils/logger';

const authMocks = vi.hoisted(() => {
  const spinner = {
    fail: vi.fn(),
    succeed: vi.fn(),
  };
  return {
    deviceCode: vi.fn(),
    deviceToken: vi.fn(),
    openBrowser: vi.fn(),
    ora: vi.fn(() => ({
      start: vi.fn(() => spinner),
    })),
    spinner,
  };
});

vi.mock('better-auth/client', () => ({
  createAuthClient: vi.fn(() => ({
    device: {
      code: authMocks.deviceCode,
      token: authMocks.deviceToken,
    },
  })),
}));

vi.mock('@better-auth/api-key/client', () => ({
  apiKeyClient: vi.fn(() => ({})),
}));

vi.mock('better-auth/client/plugins', () => ({
  deviceAuthorizationClient: vi.fn(() => ({})),
}));

vi.mock('@convex-dev/better-auth/client/plugins', () => ({
  convexClient: vi.fn(() => ({})),
}));

vi.mock('@/utils/open-browser', () => ({
  openBrowser: authMocks.openBrowser,
}));

vi.mock('ora', () => ({
  default: authMocks.ora,
}));

function createTestLogger(): Logger {
  let logger: Logger;
  logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    setLevel: vi.fn(),
    setDebug: vi.fn(),
    child: vi.fn(() => logger),
    close: vi.fn(async () => {}),
  };
  return logger;
}

const originalEnv = { ...process.env };
let tempHome: string | null = null;

beforeEach(() => {
  authMocks.deviceCode.mockReset();
  authMocks.deviceToken.mockReset();
  authMocks.openBrowser.mockReset();
  authMocks.ora.mockClear();
  authMocks.spinner.fail.mockClear();
  authMocks.spinner.succeed.mockClear();
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-auth-test-'));
  process.env.HOME = tempHome;
  delete process.env.XDG_STATE_HOME;
  delete process.env.LOCALAPPDATA;
  process.env.LODY_AUTH_URL = 'https://convex.example.com';
  process.env.LODY_AUTH_SITE_URL = 'https://auth.example.com';
  loadEnv();
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (tempHome) {
    fs.rmSync(tempHome, { recursive: true, force: true });
    tempHome = null;
  }

  process.env = { ...originalEnv };
  loadEnv();
});

describe('AuthClient device login', () => {
  it('keeps the user code in the console login URL while redacting debug response codes', async () => {
    authMocks.deviceCode.mockResolvedValue({
      error: null,
      data: {
        device_code: 'device-code-should-not-be-logged',
        user_code: 'FCDVGEJM',
        verification_uri: 'https://auth.example.com/device',
        verification_uri_complete: 'https://auth.example.com/device?user_code=FCDVGEJM',
        expires_in: 600,
        interval: 0,
      },
    });
    authMocks.deviceToken.mockResolvedValue({
      error: null,
      data: {
        access_token: 'session-token',
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request) => {
        const urlText =
          typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
        if (urlText === 'https://auth.example.com/api/cli/api-key/create') {
          return Response.json({
            apiKey: 'lody_cli_auto_key',
            apiKeyId: 'key-1',
            apiKeyStart: 'lody_cli_',
          });
        }

        return Response.json({
          valid: true,
          userId: 'user-1',
          user: {
            id: 'user-1',
            email: 'user@example.com',
          },
        });
      })
    );

    const logger = createTestLogger();
    const authClient = new AuthClient(logger);
    const result = await authClient.login('test-machine');

    expect(result.success).toBe(true);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('user_code=FCDVGEJM'));

    const debugOutput = vi
      .mocked(logger.debug)
      .mock.calls.map((call) => call.join(' '))
      .join('\n');
    expect(debugOutput).not.toContain('device-code-should-not-be-logged');
    expect(debugOutput).not.toContain('FCDVGEJM');
    expect(debugOutput).toContain('"hasDeviceCode":true');
    expect(debugOutput).toContain('"hasUserCode":true');
  });
});

describe('AuthClient API key login', () => {
  it('rejects invalid API keys without writing credentials', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return Response.json({ valid: false });
      })
    );
    fs.rmSync(getConfigPath(), { force: true });

    const authClient = new AuthClient(createTestLogger());
    const result = await authClient.loginWithApiKey('lody_cli_bad_key', 'test-machine');

    expect(result.success).toBe(false);
    expect(fs.existsSync(getConfigPath())).toBe(false);
  });
});

describe('credential file security', () => {
  it.skipIf(process.platform === 'win32')(
    'creates credentials as 0600 before writing and atomically replaces the old file',
    async () => {
      const root = path.join(tempHome as string, 'custom-data');
      process.env.LODY_DATA_DIR = root;
      const user = { id: 'user-1', email: 'user@example.com' };
      const machine = { machineId: 'machine-1', machineName: 'test-machine' };
      await saveAuthInfo('old-token', user, machine);
      expect(fs.statSync(root).mode & 0o777).toBe(0o700);
      // An existing permissive file must be replaced, rather than truncated in place.
      fs.chmodSync(getConfigPath(), 0o644);
      const open = fs.openSync;
      let observedPrivateCreation = false;
      const creationObserver = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
        const descriptor = open(file, flags, mode);
        if (flags === 'wx') {
          expect(fs.fstatSync(descriptor).mode & 0o777).toBe(0o600);
          expect(fs.fstatSync(descriptor).size).toBe(0);
          observedPrivateCreation = true;
        }
        return descriptor;
      });
      const rename = fs.renameSync;
      let observedPublication = false;
      const observer = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
        expect(fs.statSync(source).mode & 0o777).toBe(0o600);
        expect(JSON.parse(fs.readFileSync(source, 'utf8')).token).toBe('new-token');
        expect(JSON.parse(fs.readFileSync(destination, 'utf8')).token).toBe('old-token');
        observedPublication = true;
        rename(source, destination);
      });
      try {
        await saveAuthInfo('new-token', user, machine);
      } finally {
        observer.mockRestore();
        creationObserver.mockRestore();
      }
      expect(observedPrivateCreation).toBe(true);
      expect(observedPublication).toBe(true);
      expect(fs.statSync(getConfigPath()).mode & 0o777).toBe(0o600);
      expect(JSON.parse(fs.readFileSync(getConfigPath(), 'utf8')).token).toBe('new-token');
      expect(fs.readdirSync(root).sort()).toEqual(['credentials.json', 'machine-id']);
    }
  );

  it.skipIf(process.platform === 'win32')(
    'preserves existing custom directory permissions and old credentials on publication failure',
    async () => {
      const root = path.join(tempHome as string, 'shared-parent', 'custom-data');
      fs.mkdirSync(root, { recursive: true, mode: 0o755 });
      fs.chmodSync(root, 0o755);
      process.env.LODY_DATA_DIR = root;
      const user = { id: 'user-1', email: 'user@example.com' };
      const machine = { machineId: 'machine-1', machineName: 'test-machine' };
      await saveAuthInfo('old-token', user, machine);
      const observer = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
        throw new Error('publication failed');
      });
      try {
        await expect(saveAuthInfo('new-token', user, machine)).rejects.toThrow(
          'publication failed'
        );
      } finally {
        observer.mockRestore();
      }
      expect(fs.statSync(root).mode & 0o777).toBe(0o755);
      expect(fs.statSync(path.dirname(root)).mode & 0o777).toBe(0o755);
      expect(JSON.parse(fs.readFileSync(getConfigPath(), 'utf8')).token).toBe('old-token');
      expect(fs.readdirSync(root).sort()).toEqual(['credentials.json', 'machine-id']);
    }
  );
});

describe('AuthClient rejected credential cleanup', () => {
  it('does not delete credentials that were rotated after this process started', async () => {
    const authClient = new AuthClient(createTestLogger());
    const user = { id: 'user-1', email: 'user@example.com' };
    const machine = { machineId: 'machine-1', machineName: 'test-machine' };
    await saveAuthInfo('new-token', user, machine);

    expect(authClient.clearRejectedToken('old-token')).toBe('not_current');
    expect(fs.existsSync(getConfigPath())).toBe(true);
    expect(authClient.getAuthInfo()?.token).toBe('new-token');

    expect(authClient.clearRejectedToken('new-token')).toBe('cleared');
    expect(fs.existsSync(getConfigPath())).toBe(false);
  });

  it('persists machine-id before removing credentials on logout and rejected token cleanup', async () => {
    const root = path.join(tempHome as string, 'preserve-id-data');
    process.env.LODY_DATA_DIR = root;
    const machineIdPath = path.join(root, 'machine-id');
    const authClient = new AuthClient(createTestLogger());
    const user = { id: 'user-1', email: 'user@example.com' };
    const machine = { machineId: 'preserved-machine-id', machineName: 'test-machine' };

    await saveAuthInfo('token-1', user, machine);
    expect(fs.readFileSync(machineIdPath, 'utf8')).toBe('preserved-machine-id');

    // Simulate missing machine-id file prior to logout.
    fs.rmSync(machineIdPath, { force: true });
    expect(authClient.logout().success).toBe(true);
    expect(fs.existsSync(getConfigPath())).toBe(false);
    expect(fs.readFileSync(machineIdPath, 'utf8')).toBe('preserved-machine-id');

    // Simulate missing machine-id file prior to clearRejectedToken.
    await saveAuthInfo('token-2', user, machine);
    fs.rmSync(machineIdPath, { force: true });
    expect(authClient.clearRejectedToken('token-2')).toBe('cleared');
    expect(fs.existsSync(getConfigPath())).toBe(false);
    expect(fs.readFileSync(machineIdPath, 'utf8')).toBe('preserved-machine-id');
  });
});

describe('AuthClient machine pairing login', () => {
  it('exchanges the one-time token and persists only the issued API key', async () => {
    const pairingToken = 'lody_pair_one_time_secret';
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const urlText = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (urlText === 'https://auth.example.com/api/cli/machine-pairing/exchange') {
        return Response.json({
          apiKey: 'lody_cli_temporary_key',
          requestId: 'request-1',
          workspaceId: 'workspace-1',
          expiresAt: Date.now() + 60_000,
          user: { id: 'user-1', email: 'user@example.com', name: 'User One' },
        });
      }
      return Response.json({
        valid: true,
        userId: 'user-1',
        user: { id: 'user-1', email: 'user@example.com', name: 'User One' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const authClient = new AuthClient(createTestLogger());
    const result = await authClient.loginWithMachinePairingToken(pairingToken, 'test-machine');

    expect(result.success).toBe(true);
    const exchangeInit = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(exchangeInit.body))).toMatchObject({
      token: pairingToken,
      machineName: 'test-machine',
    });
    const saved = JSON.parse(fs.readFileSync(getConfigPath(), 'utf8')) as { token?: string };
    expect(saved.token).toBe('lody_cli_temporary_key');
    expect(JSON.stringify(saved)).not.toContain(pairingToken);
  });

  it('does not persist an expired pairing token', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ error: 'expired' }, { status: 401 }))
    );
    fs.rmSync(getConfigPath(), { force: true });

    const authClient = new AuthClient(createTestLogger());
    const result = await authClient.loginWithMachinePairingToken(
      'lody_pair_expired_secret',
      'test-machine'
    );

    expect(result.success).toBe(false);
    expect(fs.existsSync(getConfigPath())).toBe(false);
  });
});

describe('performLoginWithAuthCredential', () => {
  const requestedUrls = (fetchMock: ReturnType<typeof vi.fn>): string[] =>
    fetchMock.mock.calls.map(([url]) =>
      typeof url === 'string' ? url : url instanceof URL ? url.toString() : (url as Request).url
    );

  it('routes CLI API keys through key validation without touching the pairing exchange', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        valid: true,
        userId: 'user-1',
        user: { id: 'user-1', email: 'user@example.com', name: 'User One' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await performLoginWithAuthCredential(
      new AuthClient(createTestLogger()),
      createTestLogger(),
      { credential: 'lody_cli_regular_key', machineName: 'test-machine' }
    );

    expect(result.success).toBe(true);
    expect(requestedUrls(fetchMock).some((url) => url.includes('machine-pairing'))).toBe(false);
    const saved = JSON.parse(fs.readFileSync(getConfigPath(), 'utf8')) as { token?: string };
    expect(saved.token).toBe('lody_cli_regular_key');
  });
});

describe('validateExistingToken', () => {
  it('marks fetch failures as retryable instead of invalid credentials', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      })
    );

    const result = await validateExistingToken('token', 'https://auth.example.com');

    expect(result).toMatchObject({
      valid: false,
      retryable: true,
      reason: 'network_error',
      error: 'TypeError: fetch failed',
    });
    expect(isRetryableTokenValidationFailure(result)).toBe(true);
  });

  it('marks retryable HTTP failures as auth-service failures, not invalid credentials', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ error: 'unavailable' }, { status: 503 }))
    );

    const result = await validateExistingToken('token', 'https://auth.example.com');

    expect(result).toMatchObject({
      valid: false,
      retryable: true,
      reason: 'request_failed',
      status: 503,
    });
  });

  it('treats explicit valid:false responses as invalid credentials', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ valid: false }))
    );

    const result = await validateExistingToken('token', 'https://auth.example.com');

    expect(result).toEqual({
      valid: false,
      retryable: false,
      reason: 'invalid',
    });
  });

  it('does not treat invalid response payloads as invalid credentials', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ok: true }))
    );

    const result = await validateExistingToken('token', 'https://auth.example.com');

    expect(result).toMatchObject({
      valid: false,
      retryable: false,
      reason: 'invalid_response',
    });
  });
});

describe('resolveDefaultMachineName', () => {
  it('prefers explicit override, then LODY_MACHINE_NAME, then os.hostname()', () => {
    vi.stubEnv('LODY_MACHINE_NAME', '  tonbo-cloud-box  ');
    expect(resolveDefaultMachineName('  cli-flag-name  ')).toBe('cli-flag-name');
    expect(resolveDefaultMachineName(undefined)).toBe('tonbo-cloud-box');
    expect(resolveDefaultMachineName('   ')).toBe('tonbo-cloud-box');

    vi.stubEnv('LODY_MACHINE_NAME', '   ');
    expect(resolveDefaultMachineName(undefined)).toBe(os.hostname());
  });
});

describe('workspace service token (lody_svc_*) support', () => {
  it('loads credentials.json with lody_svc_* token and svc_ws_* user when email is omitted or empty', async () => {
    const root = path.join(tempHome as string, 'svc-creds');
    fs.mkdirSync(root, { recursive: true });
    process.env.LODY_DATA_DIR = root;

    fs.writeFileSync(
      getConfigPath(),
      JSON.stringify({
        version: 3,
        token: 'lody_svc_workspace_secret',
        user: { id: 'svc_ws_ws123', name: 'Workspace Service' },
        machine: { machineId: 'tonbo-ws123', machineName: 'tonbo-cloud' },
      })
    );

    expect(loadAuthInfo()).toEqual({
      token: 'lody_svc_workspace_secret',
      user: { id: 'svc_ws_ws123', email: '', name: 'Workspace Service' },
      machine: { machineId: 'tonbo-ws123', machineName: 'tonbo-cloud' },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          valid: true,
          userId: 'svc_ws_ws123',
          user: { id: 'svc_ws_ws123', name: 'Workspace Service' },
        })
      )
    );

    const validation = await validateExistingToken(
      'lody_svc_workspace_secret',
      'https://auth.example.com'
    );
    expect(validation).toEqual({
      valid: true,
      userId: 'svc_ws_ws123',
      user: { id: 'svc_ws_ws123', email: '', name: 'Workspace Service' },
    });

    const login = await performLoginWithAuthCredential(
      new AuthClient(createTestLogger()),
      createTestLogger(),
      { credential: 'lody_svc_workspace_secret', machineName: 'tonbo-cloud' }
    );
    expect(login.success).toBe(true);
    if (login.success) {
      expect(login.token).toBe('lody_svc_workspace_secret');
      expect(login.user).toEqual({ id: 'svc_ws_ws123', email: '', name: 'Workspace Service' });
    }
  });
});
