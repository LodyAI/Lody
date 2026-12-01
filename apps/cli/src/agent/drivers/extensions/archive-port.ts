/**
 * Lody session archive extension port (`drivers/extensions/archive-port.ts`).
 *
 * Implements P3 `_lody/session/archive` and `_lody/session/unarchive` (`native` and
 * `title-marker` modes) as well as the standalone sessionless archive helper for `acp-runner.ts`.
 */

import * as acp from '@agentclientprotocol/sdk/unstable';
import type * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import type { SessionArchivePort } from '@lody/shared/agent-domain';
import { LODY_EXTENSION_METHODS } from 'acp-extension-core';
import { z } from 'zod';
import { parseLodyExtensionCapabilities } from '../../lody-acp-extension';
import { negotiateWireDriverOnStream } from '../negotiate-connection';
import type { WireConnectionHandle } from '../protocol-driver';

const EmptyStrictObjectSchema = z.object({}).strict();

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

export type StandaloneSessionArchiveResult =
  | 'native'
  | 'title-marker'
  | 'unsupported'
  | 'superseded';

/**
 * Initialize a standalone sessionless ACP connection on `stream` (V2-first with V1 fallback)
 * and apply P2 V2 `session/archive` / `session/unarchive` or P3 `_lody/session/archive`.
 */
export const initializeAndSetStandaloneSessionArchived = async (
  stream: acp.Stream,
  options: {
    readonly nativeSessionId: string;
    readonly archived: boolean;
    readonly shouldApply: () => Promise<boolean>;
    readonly signal?: AbortSignal;
  }
): Promise<StandaloneSessionArchiveResult> => {
  const v2InitRequest: v2.InitializeRequest = {
    protocolVersion: 2,
    info: { name: 'lody-session-archive', title: 'Lody', version: '2.0.0' },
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
      sessionUpdate: async () => {},
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    },
  });

  try {
    if (handshake.protocolVersion === 2) {
      if (handshake.initResponse.capabilities?.session?.archive != null) {
        if (!(await options.shouldApply())) return 'superseded';
        options.signal?.throwIfAborted();
        if (options.archived) {
          await handshake.connection.archiveSession(
            { sessionId: options.nativeSessionId },
            options.signal
              ? { cancellationSignal: options.signal, stopWaitingOnCancel: true }
              : undefined
          );
        } else {
          await handshake.connection.unarchiveSession(
            { sessionId: options.nativeSessionId },
            options.signal
              ? { cancellationSignal: options.signal, stopWaitingOnCancel: true }
              : undefined
          );
        }
        return 'native';
      }

      const extCapability = parseLodyExtensionCapabilities(
        handshake.initResponse.capabilities?._meta as Record<string, unknown> | null | undefined
      ).sessionArchive;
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
    }

    const capability = parseLodyExtensionCapabilities(
      handshake.initResponse.agentCapabilities?._meta
    ).sessionArchive;
    if (!capability) return 'unsupported';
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
    return capability.mode;
  } finally {
    handshake.connection.close();
  }
};
