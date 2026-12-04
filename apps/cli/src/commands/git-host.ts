import { Command } from 'commander';
import {
  normalizeUserGitHostUrl,
  type GitHostAuthMode,
  type MachineGitHostSummary,
} from '@lody/shared';
import { handleMachineGitHostControl } from '@/lib/git-hosts';

async function readStdinTrimmed(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

function collectValues(value: string, previous: string[]): string[] {
  const trimmed = value.trim();
  if (!trimmed) return previous;
  return [...previous, trimmed];
}

function formatHostLine(host: MachineGitHostSummary): string {
  const parts = [
    `${host.id}`,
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
  ].filter(Boolean);
  return parts.join('  ');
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
    const result = await handleMachineGitHostControl({
      action: 'list',
      probe: Boolean(options.probe),
      forceRefresh: true,
    });
    if (!result.ok) {
      console.error(result.error ?? 'Failed to list Git hosts.');
      process.exitCode = 1;
      return;
    }
    const hosts = result.hosts ?? [];
    if (options.json) {
      console.log(JSON.stringify(hosts, null, 2));
      return;
    }
    if (hosts.length === 0) {
      console.log('No Git hosts configured.');
      return;
    }
    for (const host of hosts) {
      console.log(formatHostLine(host));
      if (host.lastError) {
        console.log(`  error: ${host.lastError}`);
      }
    }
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
      const allowedModes = new Set<GitHostAuthMode>(['auto', 'pat', 'env', 'cli']);
      if (!allowedModes.has(options.authMode as GitHostAuthMode)) {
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
      const result = await handleMachineGitHostControl({
        action: 'upsert',
        input: {
          kind: 'gitlab',
          baseUrl: normalized,
          ...(options.name ? { displayName: options.name } : {}),
          ...(options.sshHost.length > 0 ? { sshHosts: options.sshHost } : {}),
          authMode: options.authMode as GitHostAuthMode,
          ...(options.envVar ? { envVar: options.envVar } : {}),
          ...(tls ? { tls } : {}),
          ...(token !== undefined ? { token } : {}),
        },
      });
      if (!result.ok || !result.host) {
        console.error(result.error ?? 'Failed to save Git host.');
        process.exitCode = 1;
        return;
      }
      if (options.json) {
        console.log(JSON.stringify(result.host, null, 2));
        return;
      }
      console.log(`Saved Git host: ${formatHostLine(result.host)}`);
      if (result.host.lastError) {
        console.log(`  warning: ${result.host.lastError}`);
      }
    }
  );

gitHostCommand
  .command('test <target>')
  .description('Test connectivity and credentials for a configured Git host (id or URL)')
  .option('--json', 'Output as JSON')
  .action(async (target: string, options: { json?: boolean }) => {
    const result = await handleMachineGitHostControl({
      action: 'test',
      instanceId: target,
    });
    if (!result.ok || !result.testResult) {
      console.error(result.error ?? 'Failed to test Git host.');
      process.exitCode = 1;
      return;
    }
    if (options.json) {
      console.log(JSON.stringify(result.testResult, null, 2));
    } else {
      const tr = result.testResult;
      const summary = [
        `status=${tr.status}`,
        tr.account ? `account=@${tr.account}` : null,
        tr.serverVersion ? `version=${tr.serverVersion}` : null,
        tr.graphqlSupported !== undefined
          ? `api=${tr.graphqlSupported ? 'graphql' : 'rest-v4'}`
          : null,
      ]
        .filter(Boolean)
        .join('  ');
      console.log(summary);
      if (tr.error) {
        console.error(`error: ${tr.error}`);
      }
    }
    if (!result.testResult.ok) {
      process.exitCode = 1;
    }
  });

gitHostCommand
  .command('discover')
  .description('Discover self-hosted GitLab candidates from glab CLI, SSH config, and environment')
  .option('--no-probe', 'Skip live connectivity probes')
  .option('--json', 'Output as JSON')
  .action(async (options: { probe?: boolean; json?: boolean }) => {
    const result = await handleMachineGitHostControl({
      action: 'discover',
      probe: options.probe !== false,
    });
    if (!result.ok) {
      console.error(result.error ?? 'Failed to discover Git hosts.');
      process.exitCode = 1;
      return;
    }
    const discovered = result.discovered ?? [];
    if (options.json) {
      console.log(JSON.stringify(discovered, null, 2));
      return;
    }
    if (discovered.length === 0) {
      console.log('No self-hosted GitLab candidates discovered.');
      return;
    }
    for (const item of discovered) {
      const parts = [
        item.baseUrl,
        `probe=${item.probeStatus}`,
        `sources=${item.sources.join(',')}`,
        item.sshHosts.length ? `ssh=${item.sshHosts.join(',')}` : null,
        item.serverVersion ? `version=${item.serverVersion}` : null,
        item.alreadyConfigured ? '[configured]' : null,
      ].filter(Boolean);
      console.log(parts.join('  '));
    }
  });

gitHostCommand
  .command('remove <instanceId>')
  .description('Remove a manually configured Git host instance and its stored token')
  .option('--json', 'Output as JSON')
  .action(async (instanceId: string, options: { json?: boolean }) => {
    const result = await handleMachineGitHostControl({
      action: 'remove',
      instanceId,
    });
    if (!result.ok) {
      console.error(result.error ?? 'Failed to remove Git host.');
      process.exitCode = 1;
      return;
    }
    if (options.json) {
      console.log(JSON.stringify({ removed: Boolean(result.removed), instanceId }, null, 2));
      return;
    }
    if (result.removed) {
      console.log(`Removed Git host: ${instanceId}`);
    } else {
      console.log(`No manual Git host configuration found for: ${instanceId}`);
    }
  });
