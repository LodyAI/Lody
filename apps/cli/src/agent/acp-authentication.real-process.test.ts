import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { MachineAcpAuthenticationForm } from '@lody/shared';
import { describe, expect, it, vi } from 'vitest';

import type { Logger } from '@/utils/logger';
import { AcpAuthenticationManager } from './acp-authentication';

const fixturePath = fileURLToPath(
  new URL('./fixtures/custom-acp-auth-validation.mjs', import.meta.url)
);

const createSilentLogger = (): Logger => ({
  info: () => {},
  warn: () => {},
  error: () => {},
  success: () => {},
  debug: () => {},
  trace: () => {},
  setLevel: () => {},
  child: () => createSilentLogger(),
  close: async () => {},
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe('ACP authentication real process', () => {
  it('keeps the machine-wide slot across manager replacement until the child exits', async () => {
    const scratchDir = await mkdtemp(path.join(tmpdir(), 'lody-acp-auth-fence-'));
    const marker = path.join(scratchDir, 'terminated');
    const first = new AcpAuthenticationManager(createSilentLogger(), {
      resolveLoginShellEnv: async () => ({}),
    });
    const reopened = new AcpAuthenticationManager(createSilentLogger(), {
      resolveLoginShellEnv: async () => ({}),
    });
    const ready = createDeferred<void>();
    const input = {
      cliType: 'custom' as const,
      agentType: 'real-process-reopen-fence',
      customAcp: { command: process.execPath, args: [fixturePath, marker] },
    };
    try {
      const original = first.authenticate({
        ...input,
        requestId: 'original',
        onProgress: (event) => {
          if (event.status === 'auth-methods') ready.resolve();
        },
      });
      await ready.promise;
      expect(first.cancel('original').disposition).toBe('cancelled');
      await expect(
        reopened.authenticate({ ...input, requestId: 'overlap' })
      ).resolves.toMatchObject({
        success: false,
        disposition: 'error',
      });
      await original;
      await expect(readFile(marker, 'utf8')).resolves.toBe('terminated');
      const nextReady = createDeferred<void>();
      const next = reopened.authenticate({
        ...input,
        requestId: 'after-exit',
        onProgress: (event) => {
          if (event.status === 'auth-methods') nextReady.resolve();
        },
      });
      await nextReady.promise;
      expect(reopened.cancel('after-exit').disposition).toBe('cancelled');
      await next;
    } finally {
      first.cancel('original');
      reopened.cancel('after-exit');
      await rm(scratchDir, { recursive: true, force: true });
    }
  }, 15_000);

  it('keeps method selection and a versioned secret form on one process through cleanup', async () => {
    const scratchDir = await mkdtemp(path.join(tmpdir(), 'lody-acp-auth-'));
    const shutdownMarkerPath = path.join(scratchDir, 'terminated');
    const previousTerm = process.env.TERM;
    process.env.TERM = 'xterm-256color';
    try {
      const methods = createDeferred<string>();
      const authorizationUrls: string[] = [];
      const form = createDeferred<{
        interactionId: string;
        form: MachineAcpAuthenticationForm;
      }>();
      const manager = new AcpAuthenticationManager(createSilentLogger(), {
        resolveLoginShellEnv: async () => ({}),
      });
      const authentication = manager.authenticate({
        requestId: 'real-process-validation',
        cliType: 'custom',
        agentType: 'real-process-validation',
        customAcp: {
          command: process.execPath,
          args: [fixturePath, shutdownMarkerPath],
        },
        onProgress: (event) => {
          if (event.status === 'auth-methods') {
            expect(
              manager.submitAuthenticationInput(
                'real-process-validation',
                event.interactionId,
                JSON.stringify({ action: 'accept', methodId: 'manual' })
              )
            ).toEqual({ success: true, disposition: 'input-accepted' });
            methods.resolve('manual');
          }
          if (event.status === 'input-required') {
            form.resolve({ interactionId: event.interactionId, form: event.form });
          }
          if (event.status === 'authorization') {
            authorizationUrls.push(event.authorizationUrl);
          }
        },
      });

      await expect(methods.promise).resolves.toBe('manual');
      const interaction = await form.promise;
      expect(interaction.form.fields).toEqual([
        {
          id: 'code',
          type: 'secret',
          label: 'Manual code',
          required: true,
        },
        {
          id: 'account',
          type: 'select',
          label: 'Account',
          required: true,
          options: [
            { value: 'personal', label: 'personal' },
            { value: 'work', label: 'work' },
          ],
        },
      ]);
      expect(
        manager.submitAuthenticationInput(
          'real-process-validation',
          interaction.interactionId,
          JSON.stringify({
            action: 'accept',
            content: { code: 'validation-secret', account: 'work' },
          })
        )
      ).toEqual({ success: true, disposition: 'input-accepted' });
      await expect(authentication).resolves.toEqual({
        success: true,
        disposition: 'authenticated',
      });
      expect(authorizationUrls).toContain(
        'https://provider.example.test/oauth/authorize?client_id=validation'
      );
      await expect(readFile(shutdownMarkerPath, 'utf8')).resolves.toBe('terminated');
    } finally {
      if (previousTerm === undefined) delete process.env.TERM;
      else process.env.TERM = previousTerm;
      await rm(scratchDir, { recursive: true, force: true });
    }
  }, 15_000);

  it('suppresses host browser launching in spawned builtin login processes and cleans up the shim dir', async () => {
    const scratchDir = await mkdtemp(path.join(tmpdir(), 'lody-acp-auth-nobrowser-'));
    const spyBinDir = path.join(scratchDir, 'spy-bin');
    const spyLogPath = path.join(scratchDir, 'browser-opened.log');
    const envReportPath = path.join(scratchDir, 'child-env.json');
    const loginScriptPath = path.join(scratchDir, 'fake-login.mjs');
    const spyOpenerPath = path.join(spyBinDir, process.platform === 'darwin' ? 'open' : 'xdg-open');

    try {
      await mkdir(spyBinDir, { recursive: true });
      await writeFile(spyOpenerPath, `#!/bin/sh\necho "$*" >> ${JSON.stringify(spyLogPath)}\n`, {
        mode: 0o700,
      });
      await chmod(spyOpenerPath, 0o700);
      await writeFile(
        loginScriptPath,
        `import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const url = 'https://accounts.google.com/o/oauth2/auth?client_id=test&state=synthetic';
const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
writeFileSync(${JSON.stringify(envReportPath)}, JSON.stringify({
  BROWSER: process.env.BROWSER ?? null,
  DISPLAY: process.env.DISPLAY ?? null,
  DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS ?? null,
  firstPathEntry: (process.env.PATH ?? '').split(${JSON.stringify(path.delimiter)})[0] ?? '',
  openerStatus: spawnSync(opener, [url], { stdio: 'ignore' }).status,
}));
process.stdout.write('Open ' + url + '\\n');
`
      );

      vi.stubEnv('PATH', `${spyBinDir}${path.delimiter}${process.env.PATH ?? ''}`);
      vi.stubEnv('BROWSER', spyOpenerPath);
      vi.stubEnv('DISPLAY', ':0');
      vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', 'unix:path=/run/user/1000/bus');

      const authorizationUrls: string[] = [];
      const manager = new AcpAuthenticationManager(createSilentLogger(), {
        resolveLoginShellEnv: async () => ({ BROWSER: spyOpenerPath, DISPLAY: ':0' }),
        resolveAuthenticationProcessLaunch: async () => ({
          command: process.execPath,
          args: [loginScriptPath],
          env: {},
        }),
      });

      await expect(
        manager.authenticate({
          requestId: 'real-process-nobrowser',
          cliType: 'builtin',
          agentType: 'antigravity',
          onProgress: (event) => {
            if (event.status === 'authorization') authorizationUrls.push(event.authorizationUrl);
          },
        })
      ).resolves.toEqual({ success: true, disposition: 'authenticated' });

      expect(authorizationUrls).toEqual([
        'https://accounts.google.com/o/oauth2/auth?client_id=test&state=synthetic',
      ]);
      await expect(access(spyLogPath)).rejects.toThrow();

      const report = JSON.parse(await readFile(envReportPath, 'utf8')) as {
        BROWSER: string | null;
        DISPLAY: string | null;
        DBUS_SESSION_BUS_ADDRESS: string | null;
        firstPathEntry: string;
        openerStatus: number | null;
      };
      expect(report.BROWSER).toBe('none');
      expect(report.DBUS_SESSION_BUS_ADDRESS).toBe('unix:path=/run/user/1000/bus');
      if (process.platform === 'linux') expect(report.DISPLAY).toBeNull();
      if (process.platform === 'linux' || process.platform === 'darwin') {
        expect(report.openerStatus).toBe(1);
        expect(report.firstPathEntry).not.toBe('');
        expect(report.firstPathEntry).not.toBe(spyBinDir);
        await expect(access(report.firstPathEntry)).rejects.toThrow();
      }
    } finally {
      vi.unstubAllEnvs();
      await rm(scratchDir, { recursive: true, force: true });
    }
  }, 15_000);
});
