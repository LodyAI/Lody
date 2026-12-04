/**
 * Lody subscription quota / rate-limit extension port (`drivers/extensions/rate-limits-port.ts`).
 *
 * Implements `_lody/rate_limits/get` over `WireConnectionHandle` as well as the
 * sessionless standalone V1 handshake helper consumed by `acp-runner.ts`.
 */

import * as acp from '@agentclientprotocol/sdk/unstable';
import type * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import type { AcpSessionNotification, AgentConfigCliType } from '@lody/shared';
import type { RateLimitsPort } from '@lody/shared/agent-domain';
import {
  LODY_EXTENSION_METHODS,
  type LodyRateLimitsCapability,
  type RateLimitsGetRequest,
  type RateLimitsSnapshot,
} from 'acp-extension-core';
import { createAntigravityQuotaReader, isAntigravityRegistryAgent } from '../../antigravity-quota';
import { parseLodyExtensionCapabilities, parseRateLimitsSnapshot } from '../../lody-acp-extension';
import { negotiateWireDriverOnStream } from '../negotiate-connection';
import type { WireConnectionHandle } from '../protocol-driver';

/** Query and validate a `RateLimitsSnapshot` over an initialized wire connection. */
export const queryRateLimitsViaWire = async (
  connection:
    | Pick<WireConnectionHandle, 'rawRequest'>
    | {
        request<Response = unknown, Params = unknown>(
          method: string,
          params?: Params
        ): Promise<Response>;
      },
  request: RateLimitsGetRequest = {}
): Promise<RateLimitsSnapshot> => {
  const send = 'rawRequest' in connection ? connection.rawRequest : connection.request;
  const response = await send.call(connection, LODY_EXTENSION_METHODS.rateLimitsGet, request);
  return parseRateLimitsSnapshot(response);
};

/** Create a `RateLimitsPort` bound to an active `WireConnectionHandle`. */
export const makeLodyRateLimitsPort = (
  connection: WireConnectionHandle,
  capability: LodyRateLimitsCapability
): RateLimitsPort => ({
  canQuery: capability.query === true,
  ...(capability.query === true
    ? {
        queryRateLimits: () => queryRateLimitsViaWire(connection),
      }
    : {}),
});

/**
 * Initialize a standalone sessionless ACP connection on `stream` (V2-first with V1 fallback)
 * and execute `_lody/rate_limits/get`.
 */
export const initializeAndQueryAcpRateLimits = async (
  stream: acp.Stream,
  agent?: { cliType: AgentConfigCliType; agentType: string; workdir: string }
): Promise<RateLimitsSnapshot> => {
  const antigravity = createAntigravityQuotaReader();
  const v2InitRequest: v2.InitializeRequest = {
    protocolVersion: 2,
    info: { name: 'lody-rate-limits-probe', title: 'Lody', version: '2.0.0' },
    capabilities: {},
  };
  const v1InitRequest: acp.InitializeRequest = {
    protocolVersion: acp.PROTOCOL_VERSION,
    clientCapabilities: {
      terminal: false,
      fs: { readTextFile: false, writeTextFile: false },
    },
  };

  const handshake = await negotiateWireDriverOnStream({
    target: stream,
    v2InitRequest,
    v1InitRequest,
    v2Callbacks: {
      sessionUpdate: async () => {},
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    },
    v1Callbacks: {
      sessionUpdate: async (params) => {
        await antigravity.update(params as unknown as AcpSessionNotification);
      },
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    },
  });

  try {
    const rawMeta =
      handshake.protocolVersion === 2
        ? (handshake.initResponse.capabilities?._meta as Record<string, unknown> | null | undefined)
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
  } finally {
    handshake.connection.close();
  }
};
