import path from 'node:path';
import { Cause, Effect } from 'effect';
import {
  assertPublicMcpServer,
  mcpConnectionFingerprint,
  resolveSessionMcpServers,
  type LocalMachineRpcRequestValidated,
  type McpAuthenticationResult,
  type McpMachineReadiness,
  type McpServerId,
  type ResolvedMcpServer,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import { makeApplicationRuntime } from '@lody/shared/node/application-runtime';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { PrivateSecretStore, redactedStorageErrorDetails } from '@/lib/private-secret-store';
import { getLogger } from '@/utils/logger';
import {
  McpAuthentication,
  McpAuthenticationError,
  mcpAuthenticationLayer,
  type McpCredentialStore,
} from './service';
import { makeMcpAuthenticationIO, type McpAuthenticationIO } from './io';
import { listMcpTools } from '../list-mcp-tools';

export function systemMcpCredentialStore(
  directory: string | (() => string) = () => path.join(getLodyDataDir(), 'mcp-auth')
): McpCredentialStore {
  const store = new PrivateSecretStore(directory);
  const operation = <A>(op: 'read' | 'write' | 'remove', run: () => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (error) => {
        getLogger().error('MCP local credential store operation failed', {
          operation: op,
          ...redactedStorageErrorDetails(error),
        });
        return new McpAuthenticationError({ reason: 'storage_unavailable' });
      },
    });
  return {
    read: (key) => operation('read', () => store.read(key)),
    write: (key, value) => operation('write', () => store.write(key, value)),
    remove: (key) =>
      operation('remove', async () => {
        await store.remove(key);
      }),
  };
}

/** @deprecated Promise boundary for SessionManager, local Machine RPC and tool discovery. */
export class McpAuthenticationLegacy {
  private readonly userId: string;
  private readonly io: McpAuthenticationIO;
  private readonly owner;
  /** Process-local credential generations; they only decide whether a mounted ACP is stale. */
  private readonly authRevisions = new Map<string, number>();
  private readonly onReadiness?: (serverId: McpServerId, readiness: McpMachineReadiness) => void;
  private readonly now: () => number;
  constructor(options: {
    machineId: string;
    workspaceId: string;
    userId: string;
    store?: McpCredentialStore;
    io?: McpAuthenticationIO;
    /**
     * The owner's observation of an entry on this machine, for its Machine Flock.
     * Best-effort: it never delays or fails the request that produced it.
     */
    onReadiness?: (serverId: McpServerId, readiness: McpMachineReadiness) => void;
    now?: () => number;
  }) {
    this.userId = options.userId;
    this.onReadiness = options.onReadiness;
    this.now = options.now ?? Date.now;
    this.io = options.io ?? makeMcpAuthenticationIO();
    this.owner = makeApplicationRuntime(
      mcpAuthenticationLayer({
        namespace: JSON.stringify([options.machineId, options.workspaceId, options.userId]),
        userId: options.userId,
        store: options.store ?? systemMcpCredentialStore(),
        io: this.io,
        onCredentialsChanged: (serverId) =>
          this.authRevisions.set(serverId, this.getAuthRevision(serverId) + 1),
      }),
      { recover: (cause) => Effect.failCause(cause), project: (cause) => Cause.squash(cause) }
    );
  }
  private run<A>(
    f: (service: McpAuthentication['Service']) => Effect.Effect<A, McpAuthenticationError>,
    signal?: AbortSignal
  ) {
    if (this.owner.isClosing())
      return Promise.reject(new Error('MCP authentication is shutting down.'));
    return this.owner.runtime.runPromise(Effect.flatMap(McpAuthentication, f), { signal });
  }
  private connectionTarget(
    server: WorkspaceMcpServerMeta,
    resolved?: ResolvedMcpServer
  ): WorkspaceMcpServerMeta {
    assertPublicMcpServer(server);
    const target =
      resolved ??
      resolveSessionMcpServers({
        catalog: { [server.id]: server },
        selectedIds: [server.id],
        agentCapabilities: { http: true },
        env: process.env,
      }).servers[0];
    if (!target || !server.connection)
      throw new Error('MCP connection configuration is incomplete.');
    const normalized: WorkspaceMcpServerMeta = {
      ...server,
      connection:
        'type' in target && server.connection.transport === 'http'
          ? { ...server.connection, url: target.url }
          : !('type' in target) && server.connection.transport === 'stdio'
            ? { ...server.connection, command: target.command, args: target.args }
            : undefined,
    };
    if (!normalized.connection) throw new Error('MCP connection transport mismatch.');
    assertPublicMcpServer(normalized);
    return normalized;
  }
  private publish(
    server: WorkspaceMcpServerMeta,
    state: McpMachineReadiness['state'] | undefined,
    toolCount?: number
  ) {
    if (!state || !this.onReadiness) return;
    try {
      this.onReadiness(server.id, {
        v: 1,
        fingerprint: mcpConnectionFingerprint(server.connection),
        state,
        ...(toolCount !== undefined ? { toolCount: Math.min(toolCount, 10_000) } : {}),
        observedAt: this.now(),
      });
    } catch {
      return;
    }
  }
  getAuthRevision(serverId: string): number {
    return this.authRevisions.get(serverId) ?? 0;
  }
  status(server: WorkspaceMcpServerMeta) {
    return this.run((service) => service.status(this.connectionTarget(server)));
  }
  async request(
    request: Extract<LocalMachineRpcRequestValidated, { method: 'mcp/authentication' }>
  ): Promise<McpAuthenticationResult> {
    const params = request.params;
    const authoredServer = params.server;
    if (params.requesterUserId !== this.userId)
      throw new Error('MCP authentication account mismatch.');
    const server = this.connectionTarget(authoredServer);
    try {
      const value = await this.run((service) => {
        switch (params.action) {
          case 'configure':
            if (!params.authentication || server.connection?.authentication !== 'local')
              return Effect.fail(new McpAuthenticationError({ reason: 'unsupported' }));
            return service.configure(server, params.authentication);
          case 'authorize':
            return service.authorize(server);
          case 'cancel':
            return service.cancel(server, params.attemptId);
          case 'complete':
            return service.complete(server, params.attemptId, params.callbackUrl);
          case 'signout':
            return service.signout(server);
          case 'status':
            return service.status(server);
        }
        return Effect.fail(new McpAuthenticationError({ reason: 'unsupported' }));
      });
      this.publish(authoredServer, readinessOf(value));
      return value;
    } catch (error) {
      return {
        type: 'mcp/authentication',
        status: 'error',
        hasCredentials: false,
        reason: error instanceof McpAuthenticationError ? error.reason : 'connection_failed',
      };
    }
  }
  async listTools(authoredServer: WorkspaceMcpServerMeta, requesterUserId?: string) {
    assertPublicMcpServer(authoredServer);
    if (!requesterUserId) return listMcpTools(authoredServer, { env: {} });
    if (requesterUserId !== this.userId) throw new Error('MCP authentication account mismatch.');
    const server = this.connectionTarget(authoredServer);
    const headers =
      server.transport === 'http'
        ? await this.run((service) =>
            service
              .headers(server)
              .pipe(
                Effect.catch((error) =>
                  error.reason === 'oauth_required' || error.reason === 'expired'
                    ? Effect.succeed({})
                    : Effect.fail(error)
                )
              )
          )
        : {};
    const localEnv =
      server.transport === 'stdio' ? await this.run((service) => service.environment(server)) : {};
    const tools = await listMcpTools(server, {
      headers,
      localEnv,
      fetch: async (input, init) => {
        const response = await this.io.fetch(input, {
          ...init,
          redirect: 'error',
          credentials: 'omit',
        });
        if (response.status === 401)
          await this.run(
            (service) => service.observe(server, response),
            init?.signal ?? (input instanceof Request ? input.signal : undefined)
          );
        return response;
      },
    }).catch(async (error: unknown) => {
      const status = await this.run((service) => service.status(server)).catch(() => undefined);
      this.publish(authoredServer, readinessOf(status) ?? 'unavailable');
      throw error;
    });
    await this.run((service) => service.connected(server));
    this.publish(authoredServer, 'ready', tools.tools.length);
    return tools;
  }
  prepare(
    server: WorkspaceMcpServerMeta,
    resolved: ResolvedMcpServer,
    owner: string,
    requesterUserId: string
  ) {
    return this.run((service) =>
      service.prepare(this.connectionTarget(server, resolved), resolved, owner, requesterUserId)
    );
  }
  release(owner: string) {
    return this.run((service) => service.release(owner));
  }
  close() {
    return this.owner.closeLegacy();
  }
}

/** Which observation an authentication reply supports; a waiting attempt says nothing yet. */
function readinessOf(
  value: McpAuthenticationResult | undefined
): McpMachineReadiness['state'] | undefined {
  if (!value) return undefined;
  if (value.status === 'authorized') return 'authorized';
  if (value.status === 'required') return 'authorization_required';
  if (
    value.status === 'error' &&
    (value.reason === 'oauth_required' ||
      value.reason === 'expired' ||
      value.reason === 'client_required')
  )
    return 'authorization_required';
  return undefined;
}
