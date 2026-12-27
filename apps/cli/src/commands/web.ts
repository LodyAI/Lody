import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import chalk from 'chalk';
import { Command } from 'commander';
import { fetchCliRuntimeState } from '@lody/cli-supervisor';
import { openBrowser } from '@/utils/open-browser';
import { spawnDaemonRunnerAndAwaitReady } from './daemon-shared';
import { createLocalWebServer, isLoopbackHost } from '@/web/local-web-server';

type WebCommandOptions = {
  host: string;
  port: string;
  uiDir?: string;
  devProxy?: string;
  daemon: boolean;
  open: boolean;
  token?: string;
};

function resolveDefaultUiDir(explicit?: string): string | null {
  if (explicit?.trim()) {
    return path.resolve(explicit.trim());
  }
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    process.env.LODY_WEB_UI_DIR,
    path.resolve(currentDir, 'local-web'),
    path.resolve(currentDir, '../../local-web/dist'),
    path.resolve(currentDir, '../../../local-web/dist'),
    path.resolve(process.cwd(), 'apps/local-web/dist'),
  ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0);

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (
      existsSync(path.join(resolved, 'index.html')) &&
      !existsSync(path.join(resolved, 'vite.config.ts'))
    ) {
      return resolved;
    }
  }
  return null;
}

async function ensureLocalDaemonRunning(): Promise<boolean> {
  const existing = await fetchCliRuntimeState({ timeoutMs: 1_500 });
  if (existing) {
    return true;
  }
  console.log(chalk.dim('Starting local Lody daemon...'));
  const result = await spawnDaemonRunnerAndAwaitReady([]);
  if (result.status === 'ready') {
    console.log(chalk.green(`Local daemon ready (PID ${result.pid}).`));
    return true;
  }
  if (result.status === 'occupied') {
    console.log(chalk.dim(`Using running local daemon (PID ${result.ownerPid ?? result.runnerPid}).`));
    return true;
  }
  console.warn(
    chalk.yellow(
      `Local daemon could not be started automatically (${result.status}). ` +
        'You can start it manually with `lody daemon start`.'
    )
  );
  return false;
}

export const webCommand = new Command('web')
  .description('Start a local HTTP/WebSocket bridge server and open the Lody browser UI')
  .option('--host <host>', 'Bind address (loopback recommended)', '127.0.0.1')
  .option('-p, --port <port>', 'Port to listen on (0 for ephemeral)', '3456')
  .option('--ui-dir <dir>', 'Path to built apps/local-web/dist directory')
  .option('--dev-proxy <url>', 'Proxy UI requests to a running Vite dev server (e.g. http://127.0.0.1:5173)')
  .option('--token <token>', 'Override the generated session token (or set LODY_WEB_TOKEN)')
  .option('--no-daemon', 'Do not auto-start the local CLI daemon')
  .option('--no-open', 'Do not automatically open the browser')
  .action(async (options: WebCommandOptions) => {
    const port = Number(options.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      console.error(chalk.red(`Invalid port: ${options.port}`));
      process.exitCode = 1;
      return;
    }

    if (!isLoopbackHost(options.host)) {
      console.warn(
        chalk.yellow(
          `Warning: binding local web server to non-loopback host "${options.host}". ` +
            'Anyone with the launch token on your network will have local agent & file access.'
        )
      );
    }

    if (options.daemon) {
      await ensureLocalDaemonRunning();
    }

    const uiDir = options.devProxy ? null : resolveDefaultUiDir(options.uiDir);
    const serverHandle = await createLocalWebServer({
      host: options.host,
      port,
      token: options.token ?? process.env.LODY_WEB_TOKEN,
      uiDir,
      devProxyUrl: options.devProxy ?? null,
      dispatcherOptions: {
        onEnsureDaemon: ensureLocalDaemonRunning,
      },
    });

    console.log('');
    console.log(chalk.bold('Lody Local Web Server'));
    console.log(`  URL:   ${chalk.cyan(serverHandle.launchUrl)}`);
    if (options.devProxy) {
      console.log(`  Proxy: ${chalk.dim(options.devProxy)}`);
    } else if (uiDir) {
      console.log(`  UI:    ${chalk.dim(uiDir)}`);
    } else {
      console.log(
        `  UI:    ${chalk.yellow('Not built yet — run `pnpm build:web` or `pnpm dev:web`')}`
      );
    }
    console.log(chalk.dim('  Press Ctrl+C to stop.'));
    console.log('');

    if (options.open) {
      try {
        await openBrowser(serverHandle.launchUrl);
      } catch {
        // Non-fatal in headless / SSH environments.
      }
    }

    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(chalk.dim('\nStopping Lody Local Web Server...'));
      await serverHandle.close();
      process.exit(0);
    };

    process.once('SIGINT', () => void shutdown());
    process.once('SIGTERM', () => void shutdown());
  });
