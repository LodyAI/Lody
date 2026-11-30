/**
 * Lody session archive extension port (`drivers/extensions/archive-port.ts`).
 *
 * Implements P3 `_lody/session/archive` and `_lody/session/unarchive` (`native` and
 * `title-marker` modes) as well as the standalone sessionless archive helper for `acp-runner.ts`.
 */

import * as acp from '@agentclientprotocol/sdk/unstable';
import type { SessionArchivePort } from '@lody/shared/agent-domain';
import { LODY_EXTENSION_METHODS } from 'acp-extension-core';
import { z } from 'zod';
import { parseLodyExtensionCapabilities } from '../../lody-acp-extension';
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
 * Initialize a standalone sessionless ACP connection on `stream` and apply
 * `_lody/session/archive` or `_lody/session/unarchive` using the SDK App API.
 */
export const initializeAndSetStandaloneSessionArchived = async (
  stream: acp.Stream,
  options: {
    readonly nativeSessionId: string;
    readonly archived: boolean;
    readonly shouldApply: () => Promise<boolean>;
    readonly signal?: AbortSignal;
  }
): Promise<StandaloneSessionArchiveResult> =>
  await acp
    .client({ name: 'lody-session-archive' })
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
      const capability = parseLodyExtensionCapabilities(
        initialized.agentCapabilities?._meta
      ).sessionArchive;
      if (!capability) return 'unsupported';
      if (!(await options.shouldApply())) return 'superseded';
      options.signal?.throwIfAborted();
      const raw = await agent.request(
        options.archived
          ? LODY_EXTENSION_METHODS.sessionArchive
          : LODY_EXTENSION_METHODS.sessionUnarchive,
        { sessionId: options.nativeSessionId }
      );
      EmptyStrictObjectSchema.parse(raw);
      return capability.mode;
    });
