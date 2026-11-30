import { Command } from 'commander';
import { discoveryListCommand } from './discovery';
import { isDeepStrictEqual } from 'node:util';
import { v4 as uuidV4 } from 'uuid';
import {
  ENV_VAR_NAME_PATTERN,
  OFFICIAL_MCP_TEMPLATES,
  createMcpServerFromOfficialTemplate,
  findOfficialMcpTemplate,
  getServerNow,
  isOfficialMcpTemplateId,
  type McpConnectionSpec,
  type McpHttpConnection,
  type McpServerId,
  type McpStdioConnection,
  type WorkspaceId,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import {
  getAuthContextOrThrow,
  normalizeCliValue,
  printJson,
  resolveWorkspaceOrThrow,
  runOneShotCommand,
  withWorkspaceManager,
  type CommonCommandOptions,
} from '@/lib/command-runtime';
import {
  deleteWorkspaceMcpCatalogEntry,
  listWorkspaceMcpCatalog,
  syncMcpCatalog,
  upsertWorkspaceMcpCatalogEntry,
  type McpCatalogWriteResult,
} from '@/lib/workspace-mcp-store';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { parseEnvAssignments } from './agent-config';
import { formatErrorMessage } from '@/utils/format-error';
import { captureCli } from '@/lib/analytics/posthog';
import {
  daemonMcpAuthentication,
  describeMcpAuthentication,
  manualMcpAuthentication,
  readSecretFromStdin,
  runMcpSignIn,
  terminalLineReader,
  type McpAuthenticationPort,
} from './mcp-auth';

type ConnectionOptions = {
  command?: string;
  arg?: string[];
  env?: string[];
  envPassthrough?: string[];
  url?: string;
  bearerToken?: string;
  header?: string[];
};

type McpCommandOptions = CommonCommandOptions;
type McpAddOptions = McpCommandOptions &
  ConnectionOptions & {
    description?: string;
    default?: boolean;
    official?: string;
  };
type McpSetOptions = McpCommandOptions &
  ConnectionOptions & {
    name?: string;
    description?: string;
    default?: boolean;
  };

function collect(value: string, previous: string[] = []): string[] {
  previous.push(value);
  return previous;
}

function parseHeaders(values: string[] | undefined): Record<string, string> | undefined {
  if (values === undefined) return undefined;
  const result: Record<string, string> = {};
  for (const value of values) {
    const separator = value.indexOf(':');
    const name = separator > 0 ? value.slice(0, separator).trim() : '';
    if (!name) {
      throw new Error(`Invalid --header value: ${value}. Expected Name: value.`);
    }
    result[name] = value.slice(separator + 1).trim();
  }
  return result;
}

function normalizePassthrough(values: string[] | undefined): string[] | undefined {
  if (values === undefined) return undefined;
  const names = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  for (const name of names) {
    if (!ENV_VAR_NAME_PATTERN.test(name)) {
      throw new Error(`Invalid --env-passthrough name: ${name}`);
    }
  }
  return names;
}

function hasStdioOptions(options: ConnectionOptions): boolean {
  return (
    options.command !== undefined ||
    options.arg !== undefined ||
    options.env !== undefined ||
    options.envPassthrough !== undefined
  );
}

function hasHttpOptions(options: ConnectionOptions): boolean {
  return (
    options.url !== undefined || options.bearerToken !== undefined || options.header !== undefined
  );
}

function buildMcpConnectionFromOptions(
  options: ConnectionOptions,
  existing?: McpConnectionSpec
): McpConnectionSpec | undefined {
  const stdio = hasStdioOptions(options);
  const http = hasHttpOptions(options);
  if (stdio && http) {
    throw new Error(
      'Do not mix stdio options (--command/--arg/--env) with HTTP options (--url/--header).'
    );
  }
  if (!stdio && !http) {
    return existing;
  }

  if (stdio) {
    const previous = existing?.transport === 'stdio' ? existing : undefined;
    const command = normalizeCliValue(options.command) ?? previous?.command;
    if (!command) {
      throw new Error('A stdio MCP connection requires --command.');
    }
    const connection: McpStdioConnection = { transport: 'stdio', command };
    const args = options.arg ?? previous?.args;
    const env = options.env === undefined ? previous?.env : parseEnvAssignments(options.env);
    const envPassthrough = normalizePassthrough(options.envPassthrough) ?? previous?.envPassthrough;
    if (args !== undefined) connection.args = [...args];
    if (env !== undefined) connection.env = env;
    if (envPassthrough !== undefined) connection.envPassthrough = envPassthrough;
    return connection;
  }

  const previous = existing?.transport === 'http' ? existing : undefined;
  const url = normalizeCliValue(options.url) ?? previous?.url;
  if (!url) {
    throw new Error('An HTTP MCP connection requires --url.');
  }
  const connection: McpHttpConnection = { transport: 'http', url };
  const bearerToken = options.bearerToken ?? previous?.bearerToken;
  const headers = parseHeaders(options.header) ?? previous?.headers;
  if (bearerToken !== undefined) connection.bearerToken = bearerToken;
  if (headers !== undefined) connection.headers = headers;
  return connection;
}

function normalizeName(name: string): string {
  const normalized = normalizeCliValue(name);
  if (!normalized) throw new Error('MCP server name must not be empty.');
  return normalized;
}

function findByIdOrName(
  entries: readonly WorkspaceMcpServerMeta[],
  selector: string
): WorkspaceMcpServerMeta {
  const normalized = normalizeName(selector);
  const byId = entries.find(({ id }) => id === normalized);
  if (byId) return byId;
  const matches = entries.filter(
    ({ name }) => name.toLocaleLowerCase() === normalized.toLocaleLowerCase()
  );
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new Error(`MCP server selector is ambiguous: ${normalized}. Use an id.`);
  }
  throw new Error(`MCP server not found: ${normalized}`);
}

function assertUniqueName(
  entries: readonly WorkspaceMcpServerMeta[],
  name: string,
  exceptId?: McpServerId
): void {
  const duplicate = entries.find(
    (entry) => entry.id !== exceptId && entry.name.toLocaleLowerCase() === name.toLocaleLowerCase()
  );
  if (duplicate) {
    throw new Error(`MCP server name already exists: ${name} (${duplicate.id})`);
  }
}

type McpCatalogContext = {
  repo: LoroDocumentManager['repo'];
  workspaceId: WorkspaceId;
  userId: string;
  /** This machine's daemon, for local sign-in and credential actions. */
  authentication: () => McpAuthenticationPort;
  /** The catalog as it stood after the pre-read sync. */
  servers: WorkspaceMcpServerMeta[];
  /** Writes inherit the command's `--offline` choice. */
  writeOptions: { sync: boolean };
};

/**
 * Every `lody mcp` subcommand resolves the same workspace, refreshes the
 * catalog unless `--offline`, and reads it once before acting.
 */
async function withMcpCatalog(
  options: McpCommandOptions,
  run: (context: McpCatalogContext) => Promise<void>
): Promise<void> {
  await runOneShotCommand('mcp', options, async () => {
    const auth = getAuthContextOrThrow('mcp');
    const workspace = await resolveWorkspaceOrThrow(auth, options.workspace);
    await withWorkspaceManager(auth, workspace, 'mcp', async (manager) => {
      const workspaceId = workspace.id as WorkspaceId;
      if (!options.offline) {
        try {
          await syncMcpCatalog(manager, workspaceId);
        } catch (error) {
          throw new Error(
            `${formatErrorMessage(error)} Use --offline to read the local MCP catalog cache without syncing.`,
            { cause: error }
          );
        }
      }
      await run({
        repo: manager.repo,
        workspaceId,
        userId: auth.userId,
        authentication: () => daemonMcpAuthentication(auth, workspaceId),
        servers: await listWorkspaceMcpCatalog(manager.repo, workspaceId),
        writeOptions: { sync: !options.offline },
      });
    });
  });
}

/** Shared write reporting: JSON envelope, or a human line plus the sync warning. */
function reportWrite(
  options: McpCommandOptions,
  payload: Record<string, unknown>,
  message: string,
  result: McpCatalogWriteResult
): void {
  if (options.json) {
    printJson({ ok: true, ...payload, ...result });
    return;
  }
  console.log(message);
  if (result.changed && !result.synced) {
    console.warn(
      `Warning: saved locally but NOT synced to the workspace yet (${result.syncError ?? 'unknown error'}).\nOther machines will not see it until this machine syncs.`
    );
  }
}

function addCommonOptions(command: Command): Command {
  return command
    .option('--workspace <selector>', 'Target workspace id, slug, or name')
    .option('--json', 'Print JSON output')
    .option('--debug', 'Enable debug output')
    .option('--offline', 'Use the local catalog cache without refreshing it first');
}

function addConnectionOptions(command: Command): Command {
  return command
    .option('--command <command>', 'stdio executable')
    .option('--arg <arg>', 'stdio argument (repeatable)', collect)
    .option('--env <NAME=value>', 'stdio environment value (repeatable)', collect)
    .option(
      '--env-passthrough <NAME>',
      'Pass a variable from the target daemon environment (repeatable)',
      collect
    )
    .option('--url <url>', 'Streamable HTTP endpoint')
    .option('--bearer-token <token>', 'HTTP bearer token; supports ${VAR}')
    .option('--header <Name:value>', 'HTTP request header (repeatable)', collect);
}

const listCommand = discoveryListCommand('mcp');

const addCommand = addConnectionOptions(
  addCommonOptions(new Command('add').description('Add a workspace MCP server'))
)
  .argument('[name]', 'Unique server name (defaults to the official name with --official)')
  .option('--description <description>', 'Server description')
  .option('--official <id>', 'Start from an official catalog entry (see `lody mcp catalog`)')
  .option('--default', 'Select this server by default for new sessions')
  .option('--no-default', 'Do not select this server by default for new sessions')
  .action(async (name: string | undefined, options: McpAddOptions) => {
    await withMcpCatalog(options, async ({ repo, workspaceId, userId, servers, writeOptions }) => {
      const official = options.official?.trim();
      if (official !== undefined && !isOfficialMcpTemplateId(official))
        throw new Error(
          `Unknown official MCP server: ${official}. Run \`lody mcp catalog\` for the list.`
        );
      const template = official
        ? OFFICIAL_MCP_TEMPLATES.find((candidate) => candidate.id === official)
        : undefined;
      if (template && (hasStdioOptions(options) || hasHttpOptions(options)))
        throw new Error(
          '--official provides the connection; do not combine it with connection options.'
        );
      if (!template && name === undefined) throw new Error('A server name is required.');
      const normalizedName = normalizeName(name ?? template?.name ?? '');
      assertUniqueName(servers, normalizedName);
      const now = getServerNow();
      const id = uuidV4() as McpServerId;
      const description = normalizeCliValue(options.description);
      const connection = template ? undefined : buildMcpConnectionFromOptions(options);
      const entry: WorkspaceMcpServerMeta = template
        ? {
            ...createMcpServerFromOfficialTemplate(template, {
              id,
              now,
              name: normalizedName,
              enabledByDefault: options.default === true,
              createdBy: userId,
            }),
            ...(description ? { description } : {}),
          }
        : {
            id,
            name: normalizedName,
            transport: connection?.transport ?? 'stdio',
            ...(description ? { description } : {}),
            ...(connection ? { connection } : {}),
            ...(options.default ? { enabledByDefault: true } : {}),
            createdAt: now,
            updatedAt: now,
            createdBy: userId,
          };
      const result = await upsertWorkspaceMcpCatalogEntry(repo, workspaceId, entry, writeOptions);
      captureCli('workspace/mcp_created', {
        workspace_id: workspaceId,
        source: 'cli',
        transport: entry.transport,
        enabled_by_default: entry.enabledByDefault === true,
        has_description: Boolean(entry.description),
      });
      reportWrite(
        options,
        { workspaceId, server: entry },
        `Added MCP server ${entry.name} (${entry.id}).${nextStep(template?.authentication, entry)}`,
        result
      );
    });
  });

const setCommand = addConnectionOptions(
  addCommonOptions(new Command('set').description('Update a workspace MCP server'))
)
  .argument('<server>', 'Server id or name')
  .option('--name <name>', 'New unique server name')
  .option('--description <description>', 'Server description')
  .option('--default', 'Select this server by default for new sessions')
  .option('--no-default', 'Do not select this server by default for new sessions')
  .action(async (selector: string, options: McpSetOptions) => {
    await withMcpCatalog(options, async ({ repo, workspaceId, servers, writeOptions }) => {
      const current = findByIdOrName(servers, selector);
      const name = options.name === undefined ? current.name : normalizeName(options.name);
      assertUniqueName(servers, name, current.id);
      const connection = buildMcpConnectionFromOptions(options, current.connection);
      const next: WorkspaceMcpServerMeta = {
        ...current,
        name,
        transport: connection?.transport ?? current.transport,
        ...(connection ? { connection } : {}),
      };
      if (options.description !== undefined) {
        const description = normalizeCliValue(options.description);
        if (description) next.description = description;
        else delete next.description;
      }
      if (options.default !== undefined) {
        next.enabledByDefault = options.default;
      }
      if (!isDeepStrictEqual(next, current)) {
        next.updatedAt = getServerNow();
      }
      const result = await upsertWorkspaceMcpCatalogEntry(repo, workspaceId, next, writeOptions);
      reportWrite(
        options,
        { workspaceId, server: next },
        result.changed ? `Updated MCP server ${next.name}.` : 'No changes.',
        result
      );
    });
  });

const removeCommand = addCommonOptions(
  new Command('remove').description('Remove a workspace MCP server')
)
  .argument('<server>', 'Server id or name')
  .action(async (selector: string, options: McpCommandOptions) => {
    await withMcpCatalog(options, async ({ repo, workspaceId, servers, writeOptions }) => {
      const current = findByIdOrName(servers, selector);
      const result = await deleteWorkspaceMcpCatalogEntry(
        repo,
        workspaceId,
        current.id,
        writeOptions
      );
      reportWrite(
        options,
        { workspaceId, mcpServerId: current.id },
        `Removed MCP server ${current.name} (${current.id}).`,
        result
      );
    });
  });

function nextStep(
  authentication: 'none' | 'oauth' | 'token' | undefined,
  entry: WorkspaceMcpServerMeta
): string {
  if (authentication === 'oauth')
    return `\nSign in on each machine that runs it: lody mcp auth login ${entry.id}`;
  if (authentication === 'token')
    return `\nStore a token on each machine that runs it: lody mcp auth token ${entry.id}`;
  return '';
}

const catalogCommand = addCommonOptions(
  new Command('catalog').description('List official MCP servers and whether they are added')
).action(async (options: McpCommandOptions) => {
  await withMcpCatalog(options, async ({ workspaceId, servers }) => {
    const rows = OFFICIAL_MCP_TEMPLATES.map((template) => {
      const added = servers.filter(
        (server) => findOfficialMcpTemplate(server.connection)?.id === template.id
      );
      return {
        id: template.id,
        name: template.name,
        publisher: template.publisher,
        description: template.description.en,
        transport: template.transport,
        authentication: template.authentication,
        added: added.map((server) => ({
          id: server.id,
          name: server.name,
          enabledByDefault: server.enabledByDefault === true,
        })),
      };
    });
    if (options.json) {
      printJson({ ok: true, workspaceId, templates: rows });
      return;
    }
    for (const row of rows) {
      const added = row.added.length
        ? `added as ${row.added.map((server) => server.name).join(', ')}`
        : 'not added';
      console.log(
        `${row.id.padEnd(16)} ${row.name.padEnd(16)} ${row.transport.padEnd(5)} ${row.authentication.padEnd(5)} ${added}`
      );
    }
    console.log('\nAdd one with: lody mcp add --official <id> [--default]');
  });
});

type McpAuthLoginOptions = McpCommandOptions & { open?: boolean };
type McpAuthTokenOptions = McpCommandOptions & { header?: string; env?: string };

/** Marks an entry as needing this machine's own credentials, as the Settings editor does. */
async function requireLocalAuthentication(
  context: McpCatalogContext,
  server: WorkspaceMcpServerMeta
): Promise<WorkspaceMcpServerMeta> {
  if (!server.connection) throw new Error(`MCP server ${server.name} has no connection yet.`);
  if (server.connection.authentication === 'local') return server;
  const next: WorkspaceMcpServerMeta = {
    ...server,
    connection: { ...server.connection, authentication: 'local' },
    updatedAt: getServerNow(),
  };
  const result = await upsertWorkspaceMcpCatalogEntry(
    context.repo,
    context.workspaceId,
    next,
    context.writeOptions
  );
  if (result.changed && !result.synced)
    console.warn(
      `Warning: the server definition was saved locally but NOT synced yet (${result.syncError ?? 'unknown error'}).`
    );
  return next;
}

function reportAuthentication(
  options: McpCommandOptions,
  server: WorkspaceMcpServerMeta,
  value: Awaited<ReturnType<McpAuthenticationPort['request']>>
): void {
  const { authorizationUrl: _url, attemptId: _attempt, ...status } = value;
  if (options.json) {
    printJson({ ok: true, mcpServerId: server.id, name: server.name, authentication: status });
    return;
  }
  console.log(`${server.name}: ${describeMcpAuthentication(value)}`);
}

const authStatusCommand = addCommonOptions(
  new Command('status').description("Show this machine's sign-in state for MCP servers")
)
  .argument('[server]', 'Server id or name (default: every server)')
  .action(async (selector: string | undefined, options: McpCommandOptions) => {
    await withMcpCatalog(options, async (context) => {
      const targets = selector
        ? [findByIdOrName(context.servers, selector)]
        : context.servers.filter((server) => server.connection);
      const port = context.authentication();
      const rows = [];
      for (const server of targets)
        rows.push({ server, value: await port.request({ action: 'status', server }) });
      if (options.json) {
        printJson({
          ok: true,
          servers: rows.map(({ server, value }) => {
            const { authorizationUrl: _url, attemptId: _attempt, ...status } = value;
            return { mcpServerId: server.id, name: server.name, authentication: status };
          }),
        });
        return;
      }
      if (rows.length === 0) console.log('No MCP servers with a connection.');
      for (const { server, value } of rows)
        console.log(`${server.name.padEnd(24)} ${describeMcpAuthentication(value)}`);
    });
  });

const authLoginCommand = addCommonOptions(
  new Command('login').description(
    'Sign in to an MCP service on this machine; works over SSH and in containers'
  )
)
  .argument('<server>', 'Server id or name')
  .option('--open', "Also open the sign-in page in this machine's browser")
  .action(async (selector: string, options: McpAuthLoginOptions) => {
    await withMcpCatalog(options, async (context) => {
      const current = findByIdOrName(context.servers, selector);
      if (current.connection?.transport !== 'http')
        throw new Error(
          `${current.name} is a stdio server; store its credentials with \`lody mcp auth token --env NAME\`.`
        );
      const server = await requireLocalAuthentication(context, current);
      const reader = terminalLineReader();
      const interrupt = new AbortController();
      const onSigint = () => interrupt.abort();
      process.once('SIGINT', onSigint);
      try {
        const value = await runMcpSignIn(
          context.authentication(),
          server,
          {
            print: (line) => console.error(line),
            readLine: reader.readLine,
            sleep: (ms, signal) =>
              new Promise((resolve) => {
                const timer = setTimeout(resolve, ms);
                signal.addEventListener(
                  'abort',
                  () => {
                    clearTimeout(timer);
                    resolve();
                  },
                  { once: true }
                );
              }),
            ...(options.open
              ? {
                  open: async (url: string) =>
                    (await import('@/utils/open-browser')).openBrowser(url),
                }
              : {}),
          },
          { signal: interrupt.signal }
        );
        reportAuthentication(options, server, value);
        if (value.status !== 'authorized') process.exitCode = 1;
      } finally {
        process.off('SIGINT', onSigint);
        reader.close();
      }
    });
  });

const authTokenCommand = addCommonOptions(
  new Command('token').description(
    "Store a token for an MCP service in this machine's system credential store"
  )
)
  .argument('<server>', 'Server id or name')
  .option('--header <name>', 'Send the value as this HTTP header instead of a bearer token')
  .option('--env <NAME>', 'For stdio servers: the environment variable that receives the value')
  .addHelpText(
    'after',
    '\nThe value is read from stdin (hidden when typed), never from an argument. It replaces this machine’s stored credentials for the server and is never synced.'
  )
  .action(async (selector: string, options: McpAuthTokenOptions) => {
    await withMcpCatalog(options, async (context) => {
      const current = findByIdOrName(context.servers, selector);
      if (options.env !== undefined && !ENV_VAR_NAME_PATTERN.test(options.env))
        throw new Error(`Invalid --env name: ${options.env}`);
      const header = normalizeCliValue(options.header);
      const secret = await readSecretFromStdin(`Value for ${current.name}: `);
      const authentication = manualMcpAuthentication(current, secret, {
        ...(header ? { header } : {}),
        ...(options.env ? { env: options.env } : {}),
      });
      const server = await requireLocalAuthentication(context, current);
      const value = await context
        .authentication()
        .request({ action: 'configure', server, authentication });
      reportAuthentication(options, server, value);
      if (value.status === 'error') process.exitCode = 1;
    });
  });

const authLogoutCommand = addCommonOptions(
  new Command('logout').description("Delete this machine's stored credentials for an MCP server")
)
  .argument('<server>', 'Server id or name')
  .action(async (selector: string, options: McpCommandOptions) => {
    await withMcpCatalog(options, async (context) => {
      const server = findByIdOrName(context.servers, selector);
      const value = await context.authentication().request({ action: 'signout', server });
      reportAuthentication(options, server, value);
    });
  });

const authCommand = new Command('auth')
  .description("Sign in to MCP services on this machine (credentials stay in this machine's vault)")
  .addCommand(authStatusCommand)
  .addCommand(authLoginCommand)
  .addCommand(authTokenCommand)
  .addCommand(authLogoutCommand);

export const mcpCommand = new Command('mcp')
  .description('Manage workspace MCP servers')
  .addCommand(listCommand)
  .addCommand(catalogCommand)
  .addCommand(addCommand)
  .addCommand(setCommand)
  .addCommand(removeCommand)
  .addCommand(authCommand);
