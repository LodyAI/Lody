/**
 * Lody P3 extension capability ports and standalone sessionless helpers
 * (`drivers/extensions/lody-extension-ports.ts`).
 *
 * Consolidates archive, goal control, and rate-limit ports over `WireConnectionHandle`
 * plus the standalone sessionless V2-first archive and rate-limit RPC helpers.
 */

import type * as acp from '@agentclientprotocol/sdk/unstable';
import type {
  AgentWireSessionId,
  GoalControlPort,
  RateLimitsPort,
  SessionArchivePort,
} from '@lody/shared/agent-domain';
import type { SessionGoalAction } from '@lody/shared';
import {
  LODY_EXTENSION_METHODS,
  type LodyExtensionCapabilities,
  type LodyGoalCapability,
  type RateLimitsGetRequest,
  type RateLimitsSnapshot,
} from 'acp-extension-core';
import { z } from 'zod';
import { resolveGoalActionTransport } from '../../goal-control';
import { parseLodyExtensionCapabilities, parseRateLimitsSnapshot } from '../../lody-acp-extension';
import { withStandaloneNegotiatedConnection } from '../negotiate-connection';
import type { WireConnectionHandle } from '../protocol-driver';
import { LodyGoalSnapshotSchema } from './lody-meta-codec';

const EmptyStrictObjectSchema = z.object({}).strict();
const GoalControlResponseSchema = z.object({
  goal: LodyGoalSnapshotSchema.nullable().optional(),
});

/** Create a P3 `SessionArchivePort` backed by `_lody/session/archive` and `_lody/session/unarchive`. */
export const makeLodyExtArchivePort = (
  connection: WireConnectionHandle,
  mode: 'native' | 'title-marker'
): SessionArchivePort => ({
  strategy: mode === 'native' ? 'lody-extension-native' : 'lody-extension-title-marker',
  async setArchived(params): Promise<void> {
    const method = params.archived
      ? LODY_EXTENSION_METHODS.sessionArchive
      : LODY_EXTENSION_METHODS.sessionUnarchive;
    const raw = await connection.rawRequest(method, { sessionId: params.sessionId });
    EmptyStrictObjectSchema.parse(raw);
  },
});

/** Create a `GoalControlPort` bound to an active `WireConnectionHandle`. */
export const makeLodyGoalControlPort = (
  connection: WireConnectionHandle,
  capability: LodyGoalCapability
): GoalControlPort => ({
  supportedActions: capability.actions,
  async sendStatusAction(
    sessionId: AgentWireSessionId,
    action: Extract<SessionGoalAction, 'pause' | 'clear'>
  ): Promise<Record<string, unknown>> {
    if (resolveGoalActionTransport(capability, action) !== 'request') {
      throw new Error(
        `[ACP_GOAL_UNSUPPORTED] Agent did not advertise out-of-band goal control for ${action}`
      );
    }
    const response = await connection.rawRequest<unknown, { sessionId: string; action: string }>(
      LODY_EXTENSION_METHODS.sessionGoal,
      { sessionId, action }
    );
    const parsed = GoalControlResponseSchema.safeParse(response);
    if (!parsed.success) {
      throw new Error(
        `[ACP_GOAL_INVALID_RESPONSE] Agent returned an invalid goal control response: ${parsed.error.message}`
      );
    }
    return parsed.data as Record<string, unknown>;
  },
});

/** Query and validate a `RateLimitsSnapshot` over an initialized wire connection. */
export const queryRateLimitsViaWire = async (
  connection: Pick<WireConnectionHandle, 'rawRequest'>,
  request: RateLimitsGetRequest = {}
): Promise<RateLimitsSnapshot> => {
  const response = await connection.rawRequest(LODY_EXTENSION_METHODS.rateLimitsGet, request);
  return parseRateLimitsSnapshot(response);
};

/** Assemble all active P3 Lody extension ports for a connection (used by both V1 and V2 drivers). */
export const assembleLodyExtensionPorts = (
  connection: WireConnectionHandle,
  lodyCapabilities: LodyExtensionCapabilities
): {
  readonly archive?: SessionArchivePort;
  readonly goal?: GoalControlPort;
  readonly rateLimits?: RateLimitsPort;
} => ({
  ...(lodyCapabilities.sessionArchive
    ? { archive: makeLodyExtArchivePort(connection, lodyCapabilities.sessionArchive.mode) }
    : {}),
  ...(lodyCapabilities.goal
    ? { goal: makeLodyGoalControlPort(connection, lodyCapabilities.goal) }
    : {}),
  ...(lodyCapabilities.rateLimits?.query === true
    ? { rateLimits: { queryRateLimits: () => queryRateLimitsViaWire(connection) } }
    : {}),
});

export type StandaloneSessionArchiveResult =
  | 'native'
  | 'title-marker'
  | 'unsupported'
  | 'superseded';

/**
 * Initialize a standalone sessionless ACP connection on `stream` (V2-first with V1 fallback)
 * and apply P2 V2 `session/archive` / `session/unarchive` or P3 `_lody/session/archive`.
 */
export const initializeAndSetStandaloneSessionArchived = (
  stream: acp.Stream,
  options: {
    readonly nativeSessionId: string;
    readonly archived: boolean;
    readonly shouldApply: () => Promise<boolean>;
    readonly signal?: AbortSignal;
  }
): Promise<StandaloneSessionArchiveResult> =>
  withStandaloneNegotiatedConnection(
    stream,
    'lody-session-archive',
    async (handshake) => {
      if (
        handshake.protocolVersion === 2 &&
        handshake.initResponse.capabilities?.session?.archive != null
      ) {
        if (!(await options.shouldApply())) return 'superseded';
        options.signal?.throwIfAborted();
        const sendOpts = options.signal
          ? { cancellationSignal: options.signal, stopWaitingOnCancel: true }
          : undefined;
        if (options.archived) {
          await handshake.connection.archiveSession(
            { sessionId: options.nativeSessionId },
            sendOpts
          );
        } else {
          await handshake.connection.unarchiveSession(
            { sessionId: options.nativeSessionId },
            sendOpts
          );
        }
        return 'native';
      }

      const rawMeta =
        handshake.protocolVersion === 2
          ? (handshake.initResponse.capabilities?._meta as
              | Record<string, unknown>
              | null
              | undefined)
          : handshake.initResponse.agentCapabilities?._meta;
      const extCapability = parseLodyExtensionCapabilities(rawMeta).sessionArchive;
      if (!extCapability) return 'unsupported';
      if (!(await options.shouldApply())) return 'superseded';
      options.signal?.throwIfAborted();
      const raw = await handshake.connection.rawRequest(
        options.archived
          ? LODY_EXTENSION_METHODS.sessionArchive
          : LODY_EXTENSION_METHODS.sessionUnarchive,
        { sessionId: options.nativeSessionId },
        options.signal ? { signal: options.signal } : undefined
      );
      EmptyStrictObjectSchema.parse(raw);
      return extCapability.mode;
    },
    { signal: options.signal }
  );

/**
 * Initialize a standalone sessionless ACP connection on `stream` (V2-first with V1 fallback)
 * and execute `_lody/rate_limits/get`.
 */
export const initializeAndQueryAcpRateLimits = (
  stream: acp.Stream,
  signal?: AbortSignal,
  agent?: { cliType: AgentConfigCliType; agentType: string; workdir: string }
): Promise<RateLimitsSnapshot> => {
  const antigravity = createAntigravityQuotaReader();
  return withStandaloneNegotiatedConnection(
    stream,
    'lody-rate-limits-probe',
    async (handshake) => {
      const rawMeta =
        handshake.protocolVersion === 2
          ? (handshake.initResponse.capabilities?._meta as
              | Record<string, unknown>
              | null
              | undefined)
          : handshake.initResponse.agentCapabilities?._meta;
      const capabilities = parseLodyExtensionCapabilities(rawMeta);
      if (capabilities.rateLimits?.query !== true) {
        if (
          handshake.protocolVersion === 1 &&
          agent &&
          isAntigravityRegistryAgent(agent) &&
          handshake.initResponse.agentInfo?.name === 'antigravity-acp'
        ) {
          const conn = handshake.connection;
          return await antigravity.read(
            {
              newSession: (params) => conn.newSession(params),
              prompt: (params) => conn.prompt(params),
              deleteSession: (params) => conn.deleteSession(params),
              closed: new Promise<void>((resolve) => {
                if (conn.signal.aborted) resolve();
                else conn.signal.addEventListener('abort', () => resolve(), { once: true });
              }),
            },
            agent.workdir,
            {
              deleteSession:
                handshake.initResponse.agentCapabilities?.sessionCapabilities?.delete != null,
            }
          );
        }
        throw new Error('Rate-limit query unsupported');
      }
      return await queryRateLimitsViaWire(handshake.connection);
    },
    {
      signal,
      v1Callbacks: {
        sessionUpdate: async (params) => {
          await antigravity.update(params as unknown as AcpSessionNotification);
        },
      },
    }
  );
};
