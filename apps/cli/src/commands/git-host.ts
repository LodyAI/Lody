import { Command } from 'commander';
import {
  GitHostAuthModeSchema,
  normalizeUserGitHostUrl,
  type MachineGitHostControlOperation,
  type MachineGitHostControlResult,
  type MachineGitHostSummary,
} from '@lody/shared';
import { printJson, runOneShotCommand } from '@/lib/command-runtime';
import { GitHostService, handleMachineGitHostControl } from '@/lib/git-hosts';

async function readStdinTrimmed(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new Error('Expected token on stdin (pipe it in rather than running interactively).');
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

function collectValues(value: string, previous: string[]): string[] {
  const trimmed = value.trim();
  return trimmed ? [...previous, trimmed] : previous;
}

function formatHostLine(host: MachineGitHostSummary): string {
  return [
    host.id,
    host.displayName ? `(${host.displayName})` : null,
    host.baseUrl,
    `status=${host.status}`,
    `auth=${host.authMode}`,
    `source=${host.source}`,
    host.hasToken ? 'token=stored' : null,
    host.account ? `account=@${host.account}` : null,
    host.serverVersion ? `version=${host.serverVersion}` : null,
    host.sshHosts?.length ? `ssh=${host.sshHosts.join(',')}` : null,
    host.tls?.caFile ? `ca=${host.tls.caFile}` : null,
    host.tls?.insecureSkipVerify ? 'tls=insecure-skip-verify' : null,
  ]
    .filter(Boolean)
    .join('  ');
}

async function runGitHostAction(
  options: { json?: boolean },
  operation: MachineGitHostControlOperation,
  onSuccess: (result: Extract<MachineGitHostControlResult, { ok: true }>) => void
): Promise<void> {
  await runOneShotCommand(
    'git-host',
    { json: options.json },
    async () => {
      const service = new GitHostService();
      try {
        const result = await handleMachineGitHostControl(operation, service);
        if (!result.ok) {
          console.error(result.error);
          process.exitCode = 1;
          return;
        }
        onSuccess(result);
      } finally {
        await service.dispose();
      }
    },
    { localOnly: true }
  );
}

export const gitHostCommand = new Command('git-host').description(
  'Manage Git host instances (gitlab.com and self-hosted GitLab) on this machine'
);

gitHostCommand
  .command('list')
  .description('List Git host instances configured or discovered on this machine')
  .option('--probe', 'Probe live connectivity and authentication for each host')
  .option('--json', 'Output as JSON')
  .action(async (options: { probe?: boolean; json?: boolean }) => {
    await runGitHostAction(
      options,
      { action: 'list', probe: Boolean(options.probe), forceRefresh: true },
      (result) => {
        const hosts = result.hosts ?? [];
        if (options.json) {
          printJson(hosts);
          return;
        }
        if (hosts.length === 0) {
          console.log('No Git hosts configured.');
          return;
        }
        for (const host of hosts) {
          console.log(formatHostLine(host));
          if (host.lastError) console.log(`  error: ${host.lastError}`);
        }
      }
    );
  });

gitHostCommand
  .command('add')
  .description('Add or update a GitLab host instance on this machine')
  .requiredOption(
    '--url <url>',
    'Base URL (e.g. https://git.corp.internal or https://corp.com/gitlab)'
  )
  .option('--kind <kind>', 'Git host kind (currently gitlab)', 'gitlab')
  .option('--name <name>', 'Display name for this instance')
  .option(
    '--ssh-host <host>',
    'Additional SSH hostname or ~/.ssh/config alias (repeatable)',
    collectValues,
    []
  )
  .option('--auth-mode <mode>', 'Credential mode: auto | pat | env | cli', 'auto')
  .option('--env-var <name>', 'Custom environment variable name for token lookup')
  .option('--ca-file <path>', 'Path to enterprise root/intermediate CA PEM bundle')
  .option('--insecure-skip-verify', 'Skip TLS certificate verification for this instance only')
  .option('--token-stdin', 'Read personal access token from stdin (never passed on argv)')
  .option('--clear-token', 'Remove any stored personal access token for this instance')
  .option('--json', 'Output as JSON')
  .action(
    async (options: {
      url: string;
      kind: string;
      name?: string;
      sshHost: string[];
      authMode: string;
      envVar?: string;
      caFile?: string;
      insecureSkipVerify?: boolean;
      tokenStdin?: boolean;
      clearToken?: boolean;
      json?: boolean;
    }) => {
      if (options.kind !== 'gitlab') {
        console.error(`Unsupported Git host kind "${options.kind}". Supported: gitlab.`);
        process.exitCode = 1;
        return;
      }
      const parsedMode = GitHostAuthModeSchema.safeParse(options.authMode);
      if (!parsedMode.success) {
        console.error(`Invalid --auth-mode "${options.authMode}". Use auto, pat, env, or cli.`);
        process.exitCode = 1;
        return;
      }
      const normalized = normalizeUserGitHostUrl(options.url);
      if (!normalized) {
        console.error(`Invalid URL: ${options.url}`);
        process.exitCode = 1;
        return;
      }
      let token: string | null | undefined;
      if (options.clearToken) {
        token = null;
      } else if (options.tokenStdin) {
        token = await readStdinTrimmed();
        if (!token) {
          console.error('Expected a non-empty token on stdin.');
          process.exitCode = 1;
          return;
        }
      }
      const tls =
        options.caFile || options.insecureSkipVerify
          ? {
              ...(options.caFile ? { caFile: options.caFile } : {}),
              ...(options.insecureSkipVerify ? { insecureSkipVerify: true } : {}),
            }
          : undefined;
      await runGitHostAction(
        options,
        {
          action: 'upsert',
          input: {
            kind: 'gitlab',
            baseUrl: normalized,
            ...(options.name ? { displayName: options.name } : {}),
            ...(options.sshHost.length > 0 ? { sshHosts: options.sshHost } : {}),
            authMode: parsedMode.data,
            ...(options.envVar ? { envVar: options.envVar } : {}),
            ...(tls ? { tls } : {}),
            ...(token !== undefined ? { token } : {}),
          },
        },
        (result) => {
          if (!result.host) {
            console.error('Failed to save Git host.');
            process.exitCode = 1;
            return;
          }
          if (options.json) {
            printJson(result.host);
            return;
          }
          console.log(`Saved Git host: ${formatHostLine(result.host)}`);
          if (result.host.lastError) console.log(`  warning: ${result.host.lastError}`);
        }
      );
    }
  );

gitHostCommand
  .command('test <target>')
  .description('Test connectivity and credentials for a configured Git host (id or URL)')
  .option('--json', 'Output as JSON')
  .action(async (target: string, options: { json?: boolean }) => {
    await runGitHostAction(options, { action: 'test', instanceId: target }, (result) => {
      const tr = result.testResult;
      if (!tr) {
        console.error('Failed to test Git host.');
        process.exitCode = 1;
        return;
      }
      if (options.json) {
        printJson(tr);
      } else {
        console.log(
          [
            `status=${tr.status}`,
            tr.account ? `account=@${tr.account}` : null,
            tr.serverVersion ? `version=${tr.serverVersion}` : null,
            tr.graphqlSupported !== undefined
              ? `api=${tr.graphqlSupported ? 'graphql' : 'rest-v4'}`
              : null,
          ]
            .filter(Boolean)
            .join('  ')
        );
        if (tr.error) console.error(`error: ${tr.error}`);
      }
      if (!tr.ok) process.exitCode = 1;
    });
  });

gitHostCommand
  .command('discover')
  .description('Discover self-hosted GitLab candidates from glab CLI, SSH config, and environment')
  .option('--no-probe', 'Skip live connectivity probes')
  .option('--json', 'Output as JSON')
  .action(async (options: { probe?: boolean; json?: boolean }) => {
    await runGitHostAction(
      options,
      { action: 'discover', probe: options.probe !== false },
      (result) => {
        const discovered = result.discovered ?? [];
        if (options.json) {
          printJson(discovered);
          return;
        }
        if (discovered.length === 0) {
          console.log('No self-hosted GitLab candidates discovered.');
          return;
        }
        for (const item of discovered) {
          console.log(
            [
              item.baseUrl,
              `probe=${item.probeStatus}`,
              `sources=${item.sources.join(',')}`,
              item.sshHosts.length ? `ssh=${item.sshHosts.join(',')}` : null,
              item.serverVersion ? `version=${item.serverVersion}` : null,
              item.alreadyConfigured ? '[configured]' : null,
            ]
              .filter(Boolean)
              .join('  ')
          );
        }
      }
    );
  });

gitHostCommand
  .command('remove <instanceId>')
  .description('Remove a manually configured Git host instance and its stored token')
  .option('--json', 'Output as JSON')
  .action(async (instanceId: string, options: { json?: boolean }) => {
    await runGitHostAction(options, { action: 'remove', instanceId }, (result) => {
      if (options.json) {
        printJson({ removed: Boolean(result.removed), instanceId });
        return;
      }
      console.log(
        result.removed
          ? `Removed Git host: ${instanceId}`
          : `No manual Git host configuration found for: ${instanceId}`
      );
    });
  });
