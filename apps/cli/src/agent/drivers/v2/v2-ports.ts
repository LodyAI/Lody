/**
 * Pure ACP v2 capability port implementations (`drivers/v2/v2-ports.ts`).
 *
 * Implements P1 (V2 Stable) and P2 (V2 Unstable capability-gated) ports —
 * `session/options`, unified `session/prompt` + mid-turn steer with `idempotencyKey`,
 * `session/resume` (`replayFrom: { type: 'start' }`), `session/archive` / `unarchive`,
 * `cursorId` `session/fork`, `session/set_title`, and `tool_call/cancel` / `terminal/cancel` —
 * composing P3 Lody extension fallbacks strictly behind P1/P2.
 */

import type * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import {
  asAgentWireSessionId,
  type AgentSessionPorts,
  type CancellationPort,
  type ConfigOptionsDiscoveryPort,
  type DomainMcpServerConfig,
  type DomainSystemPromptInput,
  type EstablishedAgentSession,
  type NegotiatedAgentCapabilities,
  type PromptSubmissionPort,
  type SessionArchivePort,
  type SessionConfigPort,
  type SessionForkPort,
  type SessionLifecyclePort,
  type SessionTitleSyncPort,
} from '@lody/shared/agent-domain';
import {
  LODY_EXTENSION_METHODS,
  type LodyExtensionCapabilities,
  type LodyWorktreeProject,
} from 'acp-extension-core';
import { assembleLodyExtensionPorts } from '../extensions/lody-extension-ports';
import { encodeSessionSetupExtensionMeta } from '../extensions/lody-meta-codec';
import { classifyPromptSubmissionError } from '../shared/wire-codecs';
import type { V2WireConnection } from './v2-driver';
import {
  encodeDomainContentBlockToV2,
  mapV2AvailableCommands,
  mapV2ConfigOptions,
} from './v2-event-mapper';

const toSendOptions = (signal?: AbortSignal): v2.SendRequestOptions | undefined =>
  signal ? { cancellationSignal: signal, stopWaitingOnCancel: true } : undefined;

const isAbsoluteWirePath = (candidate: string): boolean =>
  /^(?:[\\/]|[A-Za-z]:[\\/])/.test(candidate);

/**
 * Filter and encode `DomainMcpServerConfig[]` strictly against negotiated V2
 * `capabilities.mcpTransports` and absolute-path `stdio` constraints so
 * `assertSupportedMcpServers` on V2 agents never rejects session setup.
 */
export const encodeMcpServersForV2 = (
  servers: readonly DomainMcpServerConfig[],
  capabilities: NegotiatedAgentCapabilities
): v2.McpServer[] => {
  const seenNames = new Set<string>();
  const out: v2.McpServer[] = [];

  for (const server of servers) {
    if (seenNames.has(server.name)) continue;

    if (server.type === 'acp') {
      if (!capabilities.mcpTransports.acpChannel) continue;
      seenNames.add(server.name);
      out.push({ type: 'acp', name: server.name, serverId: server.serverId });
      continue;
    }

    if (server.type === 'http') {
      if (!capabilities.mcpTransports.http) continue;
      seenNames.add(server.name);
      out.push({
        type: 'http',
        name: server.name,
        url: server.url,
        ...(server.headers.length > 0
          ? { headers: server.headers.map((h) => ({ name: h.name, value: h.value })) }
          : {}),
      });
      continue;
    }

    if (server.type === 'stdio') {
      if (!capabilities.mcpTransports.stdio || !isAbsoluteWirePath(server.command)) continue;
      seenNames.add(server.name);
      out.push({
        type: 'stdio',
        name: server.name,
        command: server.command,
        ...(server.args.length > 0 ? { args: [...server.args] } : {}),
        ...(server.env.length > 0
          ? { env: server.env.map((e) => ({ name: e.name, value: e.value })) }
          : {}),
      });
    }
  }

  return out;
};

/** Encode initial config option values for V2 `session/new`, `session/resume`, or `session/fork`. */
export const encodeInitialConfigOptionsForV2 = (
  values: Readonly<Record<string, string | boolean>> | undefined,
  supportsOptions: boolean
): v2.InitialSessionConfigOption[] | undefined => {
  if (!supportsOptions || !values) return undefined;
  const entries = Object.entries(values);
  if (entries.length === 0) return undefined;
  return entries.map(([configId, value]) =>
    typeof value === 'boolean'
      ? { configId, type: 'boolean' as const, value }
      : { configId, type: 'id' as const, value }
  );
};

const encodeSystemPromptForV2 = (
  systemPrompt: DomainSystemPromptInput | undefined,
  capabilities: NegotiatedAgentCapabilities,
  supportsSystemPromptAppend: boolean
): v2.SystemPrompt | undefined => {
  if (!systemPrompt || systemPrompt.content.trim().length === 0 || !supportsSystemPromptAppend) {
    return undefined;
  }
  const mode = systemPrompt.mode === 'replace' ? 'override' : 'append';
  if (mode === 'override' && !capabilities.session.systemPromptReplace) {
    return undefined;
  }
  return { mode, content: [{ type: 'text', text: systemPrompt.content }] };
};

/** Assemble `AgentSessionPorts` for an initialized `V2WireConnection` (P1 > P2 > P3). */
export const assembleV2SessionPorts = (args: {
  readonly connection: V2WireConnection;
  readonly capabilities: NegotiatedAgentCapabilities;
  readonly lodyCapabilities: LodyExtensionCapabilities;
  readonly supportsSystemPrompt?: boolean;
}): AgentSessionPorts => {
  const { connection, capabilities, lodyCapabilities } = args;
  const supportsSystemPrompt = Boolean(args.supportsSystemPrompt);

  const lifecycle: SessionLifecyclePort = {
    async createSession(params): Promise<EstablishedAgentSession> {
      const ext = encodeSessionSetupExtensionMeta({
        protocolVersion: 2,
        worktreeProject: params.worktreeProject as LodyWorktreeProject | undefined,
        configOptionValues: params.initialConfigValues,
        includeSessionConfigInMeta: !capabilities.session.optionsProbe,
      });
      const initialConfigOptions = encodeInitialConfigOptionsForV2(
        params.initialConfigValues,
        capabilities.session.optionsProbe
      );
      const systemPrompt = encodeSystemPromptForV2(
        params.systemPrompt,
        capabilities,
        supportsSystemPrompt
      );
      const res = await connection.newSession(
        {
          cwd: params.cwd,
          mcpServers: encodeMcpServersForV2(params.mcpServers, capabilities),
          ...(params.additionalDirectories?.length
            ? { additionalDirectories: [...params.additionalDirectories] }
            : {}),
          ...(initialConfigOptions ? { configOptions: initialConfigOptions } : {}),
          ...(systemPrompt ? { systemPrompt } : {}),
          ...(ext._meta ? { _meta: ext._meta } : {}),
        },
        toSendOptions(params.signal)
      );
      return {
        sessionId: asAgentWireSessionId(res.sessionId),
        configOptions: mapV2ConfigOptions(res.configOptions),
        availableCommands: mapV2AvailableCommands(res.availableCommands),
      };
    },
    ...(capabilities.session.resume
      ? {
          async resumeSession(params): Promise<EstablishedAgentSession> {
            const ext = encodeSessionSetupExtensionMeta({
              protocolVersion: 2,
              configOptionValues: params.initialConfigValues,
              includeSessionConfigInMeta: !capabilities.session.optionsProbe,
            });
            const initialConfigOptions = encodeInitialConfigOptionsForV2(
              params.initialConfigValues,
              capabilities.session.optionsProbe
            );
            const systemPrompt = encodeSystemPromptForV2(
              params.systemPrompt,
              capabilities,
              supportsSystemPrompt
            );
            const res = await connection.resumeSession(
              {
                sessionId: params.sessionId,
                cwd: params.cwd,
                mcpServers: encodeMcpServersForV2(params.mcpServers, capabilities),
                ...(params.additionalDirectories?.length
                  ? { additionalDirectories: [...params.additionalDirectories] }
                  : {}),
                ...(params.mode === 'replay_from_start'
                  ? { replayFrom: { type: 'start' as const } }
                  : {}),
                ...(initialConfigOptions ? { configOptions: initialConfigOptions } : {}),
                ...(systemPrompt ? { systemPrompt } : {}),
                ...(ext._meta ? { _meta: ext._meta } : {}),
              },
              toSendOptions(params.signal)
            );
            return {
              sessionId: params.sessionId,
              configOptions: mapV2ConfigOptions(res.configOptions),
              availableCommands: mapV2AvailableCommands(res.availableCommands),
            };
          },
        }
      : {}),
    ...(capabilities.session.close
      ? {
          async closeSession(sessionId, signal): Promise<void> {
            await connection.closeSession({ sessionId }, toSendOptions(signal));
          },
        }
      : {}),
    ...(capabilities.session.delete
      ? {
          async deleteSession(sessionId, signal): Promise<void> {
            await connection.deleteSession({ sessionId }, toSendOptions(signal));
          },
        }
      : {}),
    ...(capabilities.session.list
      ? {
          async listSessions(params) {
            const res = await connection.listSessions(
              {
                ...(params?.cwd ? { cwd: params.cwd } : {}),
                ...(params?.cursor ? { cursor: params.cursor } : {}),
                ...(params?.archived !== undefined && capabilities.session.archive
                  ? { archived: params.archived ? ('only' as const) : ('exclude' as const) }
                  : {}),
              },
              toSendOptions(params?.signal)
            );
            return {
              sessions: res.sessions.map((item) => ({
                sessionId: asAgentWireSessionId(item.sessionId),
                cwd: item.cwd,
                title: item.title,
                updatedAt: item.updatedAt,
                ...(item.archived != null ? { archived: item.archived } : {}),
                meta: (item._meta as Record<string, unknown> | null | undefined) ?? null,
              })),
              nextCursor: res.nextCursor,
            };
          },
        }
      : {}),
  };

  const prompt: PromptSubmissionPort = {
    supportsMidTurnSteer: true,
    async submit(submission) {
      const encodedPrompt = submission.content.flatMap((block, index) => {
        const canUseSkill =
          capabilities.promptContent.skillBlock &&
          (index === 0 || capabilities.promptContent.inlineSkillBlock);
        return encodeDomainContentBlockToV2(block, canUseSkill);
      });
      const nonEmptyPrompt: v2.ContentBlock[] =
        encodedPrompt.length > 0 ? encodedPrompt : [{ type: 'text', text: ' ' }];

      const meta = submission.goalControl
        ? {
            ...(submission.meta ?? {}),
            'ai.lody/goal_control': submission.goalControl,
            lody: {
              ...(typeof submission.meta?.lody === 'object' && submission.meta.lody !== null
                ? (submission.meta.lody as Record<string, unknown>)
                : {}),
              goalControl: submission.goalControl,
            },
          }
        : submission.meta;

      try {
        const res = await connection.prompt(
          {
            sessionId: submission.sessionId,
            prompt: nonEmptyPrompt,
            idempotencyKey: submission.idempotencyKey,
            ...(meta ? { _meta: meta } : {}),
          },
          toSendOptions(submission.signal)
        );
        return { status: 'inserted', messageId: res.messageId };
      } catch (error) {
        return classifyPromptSubmissionError(error, { includeCancelledCode: true });
      }
    },
  };

  const config: SessionConfigPort = {
    async setConfigOption(sessionId, configId, value, signal) {
      const req: v2.SetSessionConfigOptionRequest =
        typeof value === 'boolean'
          ? { sessionId, configId, type: 'boolean', value }
          : { sessionId, configId, type: 'id', value };
      const res = await connection.setSessionConfigOption(req, toSendOptions(signal));
      return mapV2ConfigOptions(res.configOptions);
    },
  };

  const cancel: CancellationPort = {
    async cancelSession(sessionId) {
      await connection.cancel({ sessionId });
    },
    async cancelToolCall(sessionId, toolCallId) {
      await connection.cancelToolCall({ sessionId, toolCallId });
    },
    async cancelTerminal(sessionId, terminalId) {
      await connection.cancelTerminal({ sessionId, terminalId });
    },
    async cancelSubagent(parentSessionId, target) {
      if (target.childSessionId) {
        await connection.cancel({ sessionId: target.childSessionId });
        return;
      }
      if (lodyCapabilities.subagents?.cancel === true) {
        await connection.rawRequest(LODY_EXTENSION_METHODS.subagentsCancel, {
          sessionId: parentSessionId,
          taskId: target.subagentId,
        });
      }
    },
  };

  const discovery: ConfigOptionsDiscoveryPort | undefined = capabilities.session.optionsProbe
    ? {
        async queryOptions(params) {
          const res = await connection.getSessionOptions(
            { cwd: params.cwd },
            toSendOptions(params.signal)
          );
          return {
            configOptions: mapV2ConfigOptions(res.configOptions),
            availableCommands: mapV2AvailableCommands(res.availableCommands),
          };
        },
      }
    : undefined;

  const v2Archive: SessionArchivePort | undefined = capabilities.session.archive
    ? {
        strategy: 'v2-native',
        async setArchived(params) {
          if (params.archived) {
            await connection.archiveSession({ sessionId: params.sessionId });
          } else {
            await connection.unarchiveSession({ sessionId: params.sessionId });
          }
        },
      }
    : undefined;

  const fork: SessionForkPort | undefined = capabilities.session.fork
    ? {
        async forkSession(params): Promise<EstablishedAgentSession> {
          const initialConfigOptions = encodeInitialConfigOptionsForV2(
            params.initialConfigValues,
            capabilities.session.optionsProbe
          );
          const ext = encodeSessionSetupExtensionMeta({
            protocolVersion: 2,
            configOptionValues: params.initialConfigValues,
            includeSessionConfigInMeta: !capabilities.session.optionsProbe,
          });
          const res = await connection.forkSession(
            {
              sessionId: params.sourceSessionId,
              cwd: params.cwd,
              mcpServers: encodeMcpServersForV2(params.mcpServers, capabilities),
              ...(params.additionalDirectories?.length
                ? { additionalDirectories: [...params.additionalDirectories] }
                : {}),
              ...(params.cursorId ? { cursorId: params.cursorId } : {}),
              ...(initialConfigOptions ? { configOptions: initialConfigOptions } : {}),
              ...(ext._meta ? { _meta: ext._meta } : {}),
            },
            toSendOptions(params.signal)
          );
          return {
            sessionId: asAgentWireSessionId(res.sessionId),
            configOptions: mapV2ConfigOptions(res.configOptions),
            availableCommands: mapV2AvailableCommands(res.availableCommands),
          };
        },
      }
    : undefined;

  const titleSync: SessionTitleSyncPort | undefined = capabilities.session.setTitle
    ? {
        async setTitle(sessionId, title) {
          await connection.setSessionTitle({ sessionId, title });
        },
      }
    : undefined;

  const lodyExtPorts = assembleLodyExtensionPorts(connection, lodyCapabilities);
  // Strict P2 > P3 priority: V2 native archive always overrides `_lody/session/archive`.
  const archive = v2Archive ?? lodyExtPorts.archive;

  return Object.freeze({
    capabilities,
    lifecycle,
    prompt,
    config,
    cancel,
    ...(discovery ? { discovery } : {}),
    ...(fork ? { fork } : {}),
    ...(archive ? { archive } : {}),
    ...(titleSync ? { titleSync } : {}),
    ...(lodyExtPorts.goal ? { goal: lodyExtPorts.goal } : {}),
    ...(lodyExtPorts.rateLimits ? { rateLimits: lodyExtPorts.rateLimits } : {}),
  });
};
