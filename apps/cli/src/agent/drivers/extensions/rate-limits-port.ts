/**
 * Lody subscription quota / rate-limit extension port (`drivers/extensions/rate-limits-port.ts`).
 *
 * Implements `_lody/rate_limits/get` over `WireConnectionHandle` as well as the
 * sessionless standalone V1 handshake helper consumed by `acp-runner.ts`.
 */

import * as acp from '@agentclientprotocol/sdk/unstable';
import type { RateLimitsPort } from '@lody/shared/agent-domain';
import {
  LODY_EXTENSION_METHODS,
  type LodyRateLimitsCapability,
  type RateLimitsGetRequest,
  type RateLimitsSnapshot,
} from 'acp-extension-core';
import { parseLodyExtensionCapabilities, parseRateLimitsSnapshot } from '../../lody-acp-extension';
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
 * Initialize a standalone sessionless ACP connection on `stream` and execute
 * `_lody/rate_limits/get` using the `@agentclientprotocol/sdk/unstable` App API.
 */
export const initializeAndQueryAcpRateLimits = async (
  stream: acp.Stream
): Promise<RateLimitsSnapshot> =>
  await acp
    .client({ name: 'lody-rate-limits-probe' })
    .onRequest(acp.methods.client.session.requestPermission, async () => ({
      outcome: { outcome: 'cancelled' as const },
    }))
    .onNotification(acp.methods.client.session.update, async () => {})
    .connectWith(stream, async (agent) => {
      const initialized = await agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {
          terminal: false,
          fs: { readTextFile: false, writeTextFile: false },
        },
      });
      const capabilities = parseLodyExtensionCapabilities(initialized.agentCapabilities?._meta);
      if (capabilities.rateLimits?.query !== true) {
        throw new Error('Rate-limit query unsupported');
      }
      const raw = await agent.request(LODY_EXTENSION_METHODS.rateLimitsGet, {});
      return parseRateLimitsSnapshot(raw);
    });
