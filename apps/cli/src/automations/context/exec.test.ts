import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { Effect } from 'effect';
import { nodeProcessLive, processLayer } from '@lody/shared/node/process';
import { execAutomationCommand, automationCommandEnvironment } from './exec';
import { evaluateAutomationProgram } from '../programs/codemode';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const setup = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'lody-exec-'));
  roots.push(root);
  return root;
};
const run = (input: Parameters<typeof execAutomationCommand>[0], root: string) =>
  Effect.runPromise(
    Effect.provide(execAutomationCommand(input, root, { PATH: process.env.PATH }), processLayer({}))
  );

describe('automation command execution', () => {
  it('runs a real command through the CodeMode ctx.exec bridge', async () => {
    const root = setup();
    const program = `async ({ctx}) => { const result = await ctx.exec({command: ${JSON.stringify(process.execPath)}, args: ['-e', 'process.stdout.write(process.cwd()); process.exitCode = 7']}); return {resumeText: 'completed', payload: result}; }`;
    const result = await Effect.runPromise(
      evaluateAutomationProgram(
        program,
        { sessionId: 'session', workspaceId: 'workspace', now: 1 },
        () => Effect.fail(new Error('unexpected read')),
        false,
        (input) =>
          Effect.provide(
            execAutomationCommand(input, root, { PATH: process.env.PATH }),
            processLayer({})
          )
      )
    );
    expect(result).toMatchObject({
      resumeText: 'completed',
      payload: {
        exitCode: 7,
        stdout: await import('node:fs/promises').then((fs) => fs.realpath(root)),
      },
    });
  });
  it('passes arguments literally and returns nonzero exit and both streams', async () => {
    const root = setup();
    const result = await run(
      {
        command: process.execPath,
        args: [
          '-e',
          'process.stdout.write(process.argv[1]); process.stderr.write("bad"); process.exitCode=7',
          '$(not-a-shell)',
        ],
      },
      root
    );
    expect(result).toEqual({ exitCode: 7, signal: null, stdout: '$(not-a-shell)', stderr: 'bad' });
  });
  it('rejects a cwd that escapes through a symlink', async () => {
    const root = setup();
    const outside = setup();
    mkdirSync(path.join(root, 'inside'));
    symlinkSync(outside, path.join(root, 'inside', 'link'), 'dir');
    await expect(run({ command: process.execPath, cwd: 'inside/link' }, root)).rejects.toThrow(
      'AUTOMATION_EXEC_INVALID_CWD'
    );
  });
  it.skipIf(process.platform === 'win32')(
    'releases descendants that outlive the command',
    async () => {
      const root = setup();
      const marker = path.join(root, 'released');
      const descendant = `process.on('SIGTERM', () => { require('node:fs').writeFileSync(process.argv[1], 'released'); process.exit(0); }); process.stdout.write('ready'); setInterval(() => {}, 1000)`;
      const parent = `const child = require('node:child_process').spawn(process.execPath, ['-e', process.argv[1], process.argv[2]], { stdio: ['ignore', 'pipe', 'inherit'] }); child.stdout.once('data', () => process.exit(0));`;
      await run({ command: process.execPath, args: ['-e', parent, descendant, marker] }, root);
      expect(existsSync(marker)).toBe(true);
    }
  );
  it.skipIf(process.platform === 'win32')('joins process cleanup on cancellation', async () => {
    // This test owns its directory: afterEach runs before onTestFinished cleanup.
    const root = mkdtempSync(path.join(os.tmpdir(), 'lody-exec-'));
    const releasedPath = path.join(root, 'released');
    const controller = new AbortController();
    const ready = Promise.withResolvers<void>();
    const script = `const fs = require('node:fs'); process.on('SIGTERM', () => { fs.writeFileSync(process.argv[1], 'released'); process.exit(0); }); process.stdout.write('ready'); setInterval(() => {}, 1000)`;
    const operation = Effect.runPromise(
      Effect.provide(
        execAutomationCommand(
          { command: process.execPath, args: ['-e', script, releasedPath] },
          root,
          { PATH: process.env.PATH }
        ),
        processLayer({
          nodeProcess: {
            ...nodeProcessLive,
            spawn: (command, args, options) => {
              const child = nodeProcessLive.spawn(command, args, options);
              // The child's only output confirms its SIGTERM handler is installed.
              child.stdout?.once('data', () => ready.resolve());
              return child;
            },
          },
        })
      ),
      { signal: controller.signal }
    );
    onTestFinished(async () => {
      controller.abort();
      await operation.catch(() => {});
      rmSync(root, { recursive: true, force: true });
    });
    await Promise.race([
      ready.promise,
      operation.then(() => {
        throw new Error('Command exited before cancellation');
      }),
    ]);
    controller.abort();
    await expect(operation).rejects.toThrow();
    expect(existsSync(releasedPath)).toBe(true);
  });
  it('fails instead of truncating excessive output', async () => {
    const root = setup();
    await expect(
      run(
        { command: process.execPath, args: ['-e', 'process.stdout.write("x".repeat(140000))'] },
        root
      )
    ).rejects.toThrow('AUTOMATION_EXEC_OUTPUT_TOO_LARGE');
  });

  it('forwards HTTP/HTTPS proxy env vars while keeping unrelated credentials out', async () => {
    const root = setup();
    const env = automationCommandEnvironment(process.env.PATH, {
      PATH: process.env.PATH,
      HTTP_PROXY: 'http://proxy.internal:8080',
      HTTPS_PROXY: 'https://proxy.internal:8443',
      ALL_PROXY: 'http://proxy.internal:8080',
      NO_PROXY: 'localhost,127.0.0.1',
      http_proxy: 'http://proxy.internal:8080',
      https_proxy: 'https://proxy.internal:8443',
      ANTHROPIC_API_KEY: 'secret-must-not-leak',
    });
    const result = await Effect.runPromise(
      Effect.provide(
        execAutomationCommand(
          {
            command: process.execPath,
            args: [
              '-e',
              'process.stdout.write(JSON.stringify({ HTTP_PROXY: process.env.HTTP_PROXY, HTTPS_PROXY: process.env.HTTPS_PROXY, ALL_PROXY: process.env.ALL_PROXY, NO_PROXY: process.env.NO_PROXY, http_proxy: process.env.http_proxy, https_proxy: process.env.https_proxy, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY }))',
            ],
          },
          root,
          env
        ),
        processLayer({})
      )
    );
    expect(JSON.parse(result.stdout)).toEqual({
      HTTP_PROXY: 'http://proxy.internal:8080',
      HTTPS_PROXY: 'https://proxy.internal:8443',
      ALL_PROXY: 'http://proxy.internal:8080',
      NO_PROXY: 'localhost,127.0.0.1',
      http_proxy: 'http://proxy.internal:8080',
      https_proxy: 'https://proxy.internal:8443',
    });
  });
});
