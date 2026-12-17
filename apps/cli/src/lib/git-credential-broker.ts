import http from 'http';
import { writePrivateCredentialFile } from './private-credential-file';
import { Data, Effect } from 'effect';
import { randomBytes, timingSafeEqual } from 'crypto';
import { existsSync, mkdirSync, writeFileSync, unlinkSync } from 'fs';
import path from 'path';
import { Logger, getLogger } from '@/utils/logger';
import { GitHubTokenFetchError } from '@/lib/github-token-manager';
import type { GitLabRepoRef } from '@lody/shared';
import type { CloudGithubTokenManager } from '@lody/platform';
import { ensureLodyDataDir, getLodyDataDir } from '@lody/shared/node/installation-profile';

/**
 * Path to the broker state file. This file contains the current broker URL and token,
 * allowing containers to always find the broker even after CLI restarts.
 */
export const BROKER_STATE_FILE_PATH = path.join(getLodyDataDir(), 'broker.json');

/**
 * Per-workspace broker state file.
 *
 * The shared `broker.json` is last-writer-wins across the workspaces of a fleet
 * process. The credential helper falls back to it when its broker URL refuses a
 * connection (e.g. the broker rebound to a new port), so with the shared file a
 * workspace A session could recover onto workspace B's broker and authenticate
 * through B's token manager. Sessions get their own file so that fallback stays
 * inside the workspace that owns the session.
 */
export const getBrokerStateFilePathForWorkspace = (workspaceId: string): string =>
  path.join(getLodyDataDir(), `broker-${encodeURIComponent(workspaceId)}.json`);
export const LODY_GIT_CRED_BROKER_STATE_FILE_ENV = 'LODY_GIT_CRED_BROKER_STATE_FILE';

/**
 * Path inside containers where the broker state file is mounted.
 */
export const BROKER_STATE_FILE_CONTAINER_PATH = '/home/node/.lody/broker.json';
export const LODY_GIT_CRED_CONTEXT_TOKEN_ENV = 'LODY_GIT_CRED_CONTEXT_TOKEN';
export const LODY_GIT_CRED_CONTEXT_FILE_ENV = 'LODY_GIT_CRED_CONTEXT_FILE';

export type GitCredentialBrokerSessionContext =
  | {
      kind: 'github';
      nativeRepositories?: readonly string[];
      sessionId: string;
      requesterUserId: string;
      machineId: string;
    }
  | {
      kind: 'gitlab';
      gitlabRepo: Readonly<GitLabRepoRef>;
      sessionId: string;
      requesterUserId: string;
      machineId: string;
    };

/** A capability owned by one runtime, never looked up by logical Session ID. */
export interface GitCredentialLease {
  readonly context: Readonly<GitCredentialBrokerSessionContext>;
  readonly contextToken: string;
  readonly contextFilePath: string | undefined;
  readonly stateFilePath: string | undefined;
  readonly allowLocalAuth: boolean;
  readonly active: boolean;
  /** Immediate revocation on ownership changes; ordinary cleanup is scope-owned. */
  revoke(): void;
}

export class GitCredentialContextError extends Data.TaggedError('GitCredentialContextError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export type GitCredentialBrokerEnv = {
  /** URL for same-host access (127.0.0.1) */
  url: string;
  /** Port number the broker is listening on */
  port: number;
  token: string;
};

const SLOW_TOKEN_LOG_THRESHOLD_MS = 2_000;

const matchesGitLabCredentialRequest = (
  expected: GitLabRepoRef,
  request: { protocol: string; host: string; path: string }
): boolean => {
  const protocol = request.protocol.trim().toLowerCase();
  if (protocol !== 'http' && protocol !== 'https') {
    return false;
  }
  if (!request.host || /[@/?#\\\s]/.test(request.host) || /[?#\\]/.test(request.path)) {
    return false;
  }
  try {
    const target = new URL(`${expected.baseUrl.replace(/\/+$/g, '')}/${expected.repoPath}`);
    const cleanPath = request.path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
    const actual = new URL(`${protocol}://${request.host}/${cleanPath}`);
    if (actual.username || actual.password || actual.search || actual.hash) {
      return false;
    }
    return (
      actual.protocol === target.protocol &&
      actual.host.toLowerCase() === target.host.toLowerCase() &&
      actual.pathname.replace(/\/+$/g, '').toLowerCase() ===
        target.pathname.replace(/\/+$/g, '').toLowerCase()
    );
  } catch {
    return false;
  }
};

export const createGitCredentialBrokerHandler = (options: {
  authToken: string;
  tokenManager?: CloudGithubTokenManager;
  resolveGitLabCredential?: (repo: GitLabRepoRef) => Promise<{ token: string } | null>;
  logger: Logger;
  resolveContext?: (contextToken: string) => GitCredentialBrokerSessionContext | null;
  ownerUserId?: string;
  /** Link a PR the managed `gh` shim created to the context's Session (provider-neutral). */
  reportPullRequest?: (
    context: GitCredentialBrokerSessionContext,
    url: string
  ) => Promise<{ linked: boolean; reason?: string; sessionId?: string; url?: string }>;
}): http.RequestListener => {
  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const requestId = randomBytes(8).toString('hex');
    const startedAt = Date.now();
    try {
      const health = req.method === 'GET' && req.url === '/health';
      if (
        !health &&
        (req.method !== 'POST' ||
          ![
            '/git-credential',
            '/gitlab-credential',
            '/github-token',
            '/git-credential/reject',
            '/github-token/reject',
            '/pull-request/report',
          ].includes(req.url ?? ''))
      ) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found', message: 'Endpoint not found.' }));
        return;
      }

      const auth = Buffer.from(req.headers.authorization ?? '');
      const expected = Buffer.from(`Bearer ${options.authToken}`);
      if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 'unauthorized',
            message: 'Invalid or missing authorization token.',
          })
        );
        return;
      }

      if (health) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }

      const body = await readJson(req);
      const obj = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
      if (req.url === '/pull-request/report') {
        // The Session comes only from the host-authored context token; nothing
        // else in the child's request can choose which Session is linked.
        const token = typeof obj?.contextToken === 'string' ? obj.contextToken : null;
        const context = token ? (options.resolveContext?.(token) ?? null) : null;
        const url = typeof obj?.url === 'string' ? obj.url.slice(0, 2048) : null;
        const result = !options.reportPullRequest
          ? { linked: false, reason: 'unavailable' }
          : !context
            ? { linked: false, reason: 'invalid_context' }
            : !url
              ? { linked: false, reason: 'bad_request' }
              : await options.reportPullRequest(context, url);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify(
            result.linked
              ? { linked: true, sessionId: result.sessionId, url: result.url }
              : { linked: false, reason: result.reason }
          )
        );
        return;
      }
      const assertContextCurrent = (
        contextToken: string | null,
        expected: GitCredentialBrokerSessionContext,
        message: string
      ): boolean => {
        const current = contextToken ? options.resolveContext?.(contextToken) : null;
        if (
          current &&
          current.kind === expected.kind &&
          current.sessionId === expected.sessionId &&
          current.requesterUserId === expected.requesterUserId &&
          current.machineId === expected.machineId
        ) {
          return true;
        }
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 'invalid_context',
            message,
          })
        );
        return false;
      };
      if (req.url === '/gitlab-credential') {
        const contextToken = obj && typeof obj.contextToken === 'string' ? obj.contextToken : null;
        const context = contextToken ? (options.resolveContext?.(contextToken) ?? null) : null;
        if (!context || context.kind !== 'gitlab') {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: 'invalid_context',
              message: 'Invalid or expired GitLab credential context.',
            })
          );
          return;
        }
        const protocol = obj && typeof obj.protocol === 'string' ? obj.protocol : '';
        const host = obj && typeof obj.host === 'string' ? obj.host : '';
        const repoPath = obj && typeof obj.path === 'string' ? obj.path : '';
        if (
          !protocol ||
          !host ||
          !matchesGitLabCredentialRequest(context.gitlabRepo, { protocol, host, path: repoPath })
        ) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: 'repo_not_allowed',
              message: 'Requested repository does not match this session.',
            })
          );
          return;
        }
        const resolved = await options.resolveGitLabCredential?.(context.gitlabRepo);
        // Re-verify context liveness after async resolution so a revoked session
        // cannot receive a PAT that was in flight during ownership/termination change.
        if (
          !assertContextCurrent(
            contextToken,
            context,
            'GitLab requester changed during credential resolution.'
          )
        ) {
          return;
        }
        if (!resolved?.token) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: 'no_token',
              message: 'No GitLab credential available for this repository.',
            })
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ username: 'oauth2', password: resolved.token }));
        return;
      }
      if (!options.tokenManager) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 'github_unavailable',
            message: 'GitHub token manager is not configured.',
          })
        );
        return;
      }
      const repoFullName = obj && typeof obj.repoFullName === 'string' ? obj.repoFullName : null;
      const contextToken = obj && typeof obj.contextToken === 'string' ? obj.contextToken : null;
      if (!repoFullName) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({ error: 'bad_request', message: 'Missing required field: repoFullName.' })
        );
        return;
      }
      const context = contextToken ? (options.resolveContext?.(contextToken) ?? null) : null;
      if (!context || context.kind !== 'github') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 'invalid_context',
            message: 'Invalid or expired GitHub credential context.',
          })
        );
        return;
      }
      const isContextCurrent = () =>
        assertContextCurrent(
          contextToken,
          context,
          'GitHub requester changed during credential resolution.'
        );
      const source = obj?.source;
      if (source !== undefined && source !== 'personal' && source !== 'app') {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'invalid_source' }));
        return;
      }
      if (source !== undefined) {
        if (!context) {
          res.writeHead(403);
          res.end(JSON.stringify({ error: 'invalid_context' }));
          return;
        }
        const candidate = await options.tokenManager.getCredentialCandidate(
          repoFullName,
          context,
          source,
          typeof obj?.invalidatedPersonalToken === 'string'
            ? obj.invalidatedPersonalToken
            : undefined
        );
        if (!isContextCurrent()) return;
        const elapsedMs = Date.now() - startedAt;
        // Successes are otherwise silent, so a shrinking deadline margin stays visible.
        if (elapsedMs >= SLOW_TOKEN_LOG_THRESHOLD_MS) {
          options.logger.debug(
            `[git-cred-broker] ${JSON.stringify({ requestId, path: req.url, source, code: 'slow_ok', elapsedMs })}`
          );
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify(
            candidate && 'token' in candidate
              ? { ...candidate, available: true }
              : { available: false, ...(candidate?.reason ? { reason: candidate.reason } : {}) }
          )
        );
        return;
      }
      if (req.url === '/git-credential/reject' || req.url === '/github-token/reject') {
        const invalidatedToken =
          obj && typeof obj.invalidatedToken === 'string' ? obj.invalidatedToken : undefined;
        options.tokenManager.invalidate(repoFullName, {
          ...(context ? { requesterUserId: context.requesterUserId } : {}),
          ...(invalidatedToken ? { invalidatedToken } : { markPersonalTokenInvalid: true }),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      // The git credential protocol does not tell us whether this credential
      // will be used for fetch or push. Session-scoped contexts get requester-bound
      // write tokens; host infrastructure without a context gets the installation token.
      if (!context) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 'invalid_context',
            message: 'GitHub requester context is required.',
          })
        );
        return;
      }
      const tokenValue = await options.tokenManager.getWriteTokenForRepo(repoFullName, {
        requesterUserId: context.requesterUserId,
        machineId: context.machineId,
      });
      if (!isContextCurrent()) return;
      if (!tokenValue) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 'no_token',
            message: 'No token available for the requested repository.',
          })
        );
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/github-token') {
        res.end(JSON.stringify({ token: tokenValue }));
        return;
      }

      res.end(JSON.stringify({ username: 'x-access-token', password: tokenValue }));
    } catch (error) {
      if (error instanceof GitHubTokenFetchError) {
        options.logger.debug(
          `[git-cred-broker] request=${requestId} path=${req.url} code=${error.code} elapsedMs=${Date.now() - startedAt}`
        );
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: error.code, requestId }));
        return;
      }
      const code =
        error instanceof Error &&
        'code' in error &&
        typeof error.code === 'string' &&
        /^[A-Za-z0-9_]{1,64}$/.test(error.code)
          ? error.code
          : 'upstream_error';
      const causeCode =
        error instanceof Error &&
        error.cause &&
        typeof error.cause === 'object' &&
        'code' in error.cause &&
        typeof error.cause.code === 'string' &&
        /^[A-Za-z0-9_]{1,64}$/.test(error.cause.code)
          ? error.cause.code
          : undefined;
      options.logger.debug(
        `[git-cred-broker] ${JSON.stringify({
          requestId,
          path: req.url,
          code,
          causeCode,
          errorType: error instanceof Error ? error.name : 'unknown',
          elapsedMs: Date.now() - startedAt,
        })}`
      );
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error:
            error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name)
              ? 'timeout'
              : (causeCode ?? code),
          requestId,
        })
      );
    }
  };
  return (req, res) => {
    void handleRequest(req, res);
  };
};

const HEALTH_CHECK_TIMEOUT_MS = 5_000; // 5 seconds

/**
 * Write the broker state to a file so containers can always find the current broker.
 */
const writeBrokerStateFile = (env: GitCredentialBrokerEnv, workspaceId?: string): void => {
  ensureLodyDataDir();
  const contents = JSON.stringify({ url: env.url, port: env.port, token: env.token }, null, 2);
  // The shared file stays for containers and CLI-restart recovery that only know
  // the legacy path. It is last-writer-wins across workspaces, so the per-workspace
  // file is the one sessions are pointed at.
  writePrivateCredentialFile(BROKER_STATE_FILE_PATH, contents);
  if (workspaceId) {
    writePrivateCredentialFile(getBrokerStateFilePathForWorkspace(workspaceId), contents);
  }
};

const removeFileIfExists = (filePath: string): void => {
  try {
    if (existsSync(filePath)) {
      unlinkSync(filePath);
    }
  } catch {
    // Ignore errors during cleanup
  }
};

/**
 * Remove the broker state file on shutdown.
 */
const removeBrokerStateFile = (workspaceId?: string): void => {
  removeFileIfExists(BROKER_STATE_FILE_PATH);
  if (workspaceId) {
    removeFileIfExists(getBrokerStateFilePathForWorkspace(workspaceId));
  }
};

export class GitCredentialBroker {
  private readonly logger: Logger;
  private readonly tokenManager: CloudGithubTokenManager | undefined;
  private readonly resolveGitLabCredential:
    | ((repo: GitLabRepoRef) => Promise<{ token: string } | null>)
    | undefined;
  private readonly workspaceId: string | undefined;
  private readonly ownerUserId: string | undefined;
  private readonly contexts = new Map<string, GitCredentialBrokerSessionContext>();
  private readonly reportPullRequest: Parameters<
    typeof createGitCredentialBrokerHandler
  >[0]['reportPullRequest'];
  private server: http.Server | null = null;
  private env: GitCredentialBrokerEnv | null = null;

  constructor(options: {
    tokenManager?: CloudGithubTokenManager;
    resolveGitLabCredential?: (repo: GitLabRepoRef) => Promise<{ token: string } | null>;
    workspaceId?: string;
    ownerUserId?: string;
    logger?: Logger;
    reportPullRequest?: Parameters<typeof createGitCredentialBrokerHandler>[0]['reportPullRequest'];
  }) {
    this.reportPullRequest = options.reportPullRequest;
    this.logger = options.logger ?? getLogger('git-cred-broker');
    this.tokenManager = options.tokenManager;
    this.resolveGitLabCredential = options.resolveGitLabCredential;
    this.workspaceId = options.workspaceId;
    this.ownerUserId = options.ownerUserId;
  }

  /** Path this broker publishes its state to, for callers pointing a session at it. */
  getStateFilePath(): string | undefined {
    return this.workspaceId ? getBrokerStateFilePathForWorkspace(this.workspaceId) : undefined;
  }

  getPinnedContextFilePath(contextToken: string): string | undefined {
    const state = this.getStateFilePath();
    return state ? `${state}.contexts/${contextToken}.json` : undefined;
  }

  private readonly resolveContext = (
    contextToken: string
  ): GitCredentialBrokerSessionContext | null => this.contexts.get(contextToken) ?? null;

  private createHandler(authToken: string): http.RequestListener {
    return createGitCredentialBrokerHandler({
      authToken,
      tokenManager: this.tokenManager,
      resolveGitLabCredential: this.resolveGitLabCredential,
      logger: this.logger,
      resolveContext: this.resolveContext,
      ownerUserId: this.ownerUserId,
      reportPullRequest: this.reportPullRequest,
    });
  }

  private starting?: Promise<GitCredentialBrokerEnv>;

  ensureStarted(): Promise<GitCredentialBrokerEnv> {
    return (this.starting ??= this.start().finally(() => {
      this.starting = undefined;
    }));
  }

  private async start(): Promise<GitCredentialBrokerEnv> {
    if (this.env && this.server) {
      return this.env;
    }

    const token = randomBytes(32).toString('hex');
    const server = http.createServer(this.createHandler(token));

    // All current callers run on this host; do not expose credentials on LAN interfaces.
    await new Promise<void>((resolve, reject) => {
      server.listen(0, '127.0.0.1', () => resolve());
      server.once('error', (err) => reject(err));
    });

    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      throw new Error('Failed to bind credential broker');
    }

    const port = address.port;
    const url = `http://127.0.0.1:${port}`;
    this.server = server;
    this.env = { url, port, token };
    process.env.LODY_GIT_CRED_BROKER_URL = url;
    process.env.LODY_GIT_CRED_BROKER_TOKEN = token;

    // Write state file so containers can always find the current broker
    writeBrokerStateFile(this.env, this.workspaceId);

    this.logger.debug(`Git credential broker listening on 127.0.0.1:${port}`);

    return this.env;
  }

  /** Each acquisition is a distinct generation, even for the same Session/owner. */
  acquireContext(context: GitCredentialBrokerSessionContext) {
    return Effect.acquireRelease(
      Effect.try({
        try: (): GitCredentialLease => {
          const snapshot: GitCredentialBrokerSessionContext =
            context.kind === 'gitlab'
              ? Object.freeze({
                  kind: 'gitlab' as const,
                  sessionId: context.sessionId,
                  requesterUserId: context.requesterUserId,
                  machineId: context.machineId,
                  gitlabRepo: Object.freeze({ ...context.gitlabRepo }),
                })
              : Object.freeze({
                  kind: 'github' as const,
                  sessionId: context.sessionId,
                  requesterUserId: context.requesterUserId,
                  machineId: context.machineId,
                  nativeRepositories: Object.freeze([...(context.nativeRepositories ?? [])]),
                });
          const contextToken = randomBytes(32).toString('hex');
          const file = this.getPinnedContextFilePath(contextToken);
          const allowLocalAuth = snapshot.requesterUserId === this.ownerUserId;
          if (file) {
            mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
            // Unique filename: publish completely before giving any caller the lease.
            try {
              writeFileSync(
                file,
                JSON.stringify({
                  version: 1,
                  contextToken,
                  allowLocalAuth,
                  nativeRepositories:
                    snapshot.kind === 'github' ? (snapshot.nativeRepositories ?? []) : [],
                }),
                {
                  mode: 0o600,
                  flag: 'wx',
                }
              );
            } catch (error) {
              removeFileIfExists(file);
              throw error;
            }
          }
          this.contexts.set(contextToken, snapshot);
          const contexts = this.contexts;
          return {
            context: snapshot,
            contextToken,
            contextFilePath: file,
            stateFilePath: this.getStateFilePath(),
            allowLocalAuth,
            get active() {
              return contexts.get(contextToken) === snapshot;
            },
            revoke() {
              contexts.delete(contextToken);
              if (file) removeFileIfExists(file);
            },
          };
        },
        catch: (cause) =>
          new GitCredentialContextError({ message: 'github_context_acquisition_failed', cause }),
      }),
      (lease) => Effect.sync(() => lease.revoke())
    );
  }

  /**
   * Check if the broker is healthy by making a request to the /health endpoint.
   * Returns true if the broker responds correctly, false otherwise.
   */
  async checkHealth(): Promise<boolean> {
    if (!this.env || !this.server) {
      return false;
    }

    return new Promise<boolean>((resolve) => {
      const timeoutId = setTimeout(() => {
        resolve(false);
      }, HEALTH_CHECK_TIMEOUT_MS);

      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: (this.server?.address() as { port: number } | null)?.port,
          path: '/health',
          headers: { authorization: `Bearer ${this.env?.token}` },
          method: 'GET',
          timeout: HEALTH_CHECK_TIMEOUT_MS,
        },
        (res) => {
          clearTimeout(timeoutId);
          resolve(res.statusCode === 200);
          res.resume();
        }
      );

      req.on('error', () => {
        clearTimeout(timeoutId);
        resolve(false);
      });

      req.on('timeout', () => {
        clearTimeout(timeoutId);
        req.destroy();
        resolve(false);
      });

      req.end();
    });
  }

  async shutdown(): Promise<void> {
    if (this.starting) await this.starting.catch(() => undefined);
    this.starting = undefined;
    for (const token of this.contexts.keys()) {
      const file = this.getPinnedContextFilePath(token);
      if (file) removeFileIfExists(file);
    }
    this.contexts.clear();

    if (!this.server) {
      return;
    }
    const server = this.server;
    this.server = null;
    this.env = null;
    delete process.env.LODY_GIT_CRED_BROKER_URL;
    delete process.env.LODY_GIT_CRED_BROKER_TOKEN;
    removeBrokerStateFile(this.workspaceId);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const readJson = async (req: http.IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  if (chunks.length === 0) {
    return null;
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
};
