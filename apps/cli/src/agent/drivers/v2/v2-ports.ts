/**
 * Pure ACP v2 capability port implementations (`drivers/v2/v2-ports.ts`).
 *
 * Implements P1 (V2 Stable) and P2 (V2 Unstable capability-gated) ports —
 * including side-effect-free `session/options`, unified `session/prompt` + mid-turn
 * steer with `idempotencyKey`, `session/resume` (`replayFrom: { type: 'start' }`),
 * `session/archive` & `session/unarchive`, `cursorId` `session/fork`,
 * `session/set_title`, `session/status`, `auth/status`, `providers/*`, and
 * `tool_call/cancel` / `terminal/cancel` — then composes P3 Lody extension fallbacks
 * via `assembleSessionPorts`.
 */

import type * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import type {
  AgentSessionPorts,
  AuthStatusPort,
  CancellationPort,
  ConfigOptionsDiscoveryPort,
  DomainMcpServerConfig,
  DomainSystemPromptInput,
  EstablishedAgentSession,
  LlmProviderRoutingPort,
  NegotiatedAgentCapabilities,
  PromptSubmissionPort,
  SessionArchivePort,
  SessionConfigPort,
  SessionForkPort,
  SessionLifecyclePort,
  SessionStatusQueryPort,
  SessionTitleSyncPort,
} from '@lody/shared/agent-domain';
import { LODY_EXTENSION_METHODS, type LodyExtensionCapabilities } from 'acp-extension-core';
import { assembleSessionPorts } from '../../runtime/port-assembler';
import { makeLodyExtArchivePort } from '../extensions/archive-port';
import { makeLodyGoalControlPort } from '../extensions/goal-port';
import { encodeSessionSetupExtensionMeta } from '../extensions/lody-meta-codec';
import { makeLodyMcpAppsPort } from '../extensions/mcp-apps-port';
import { makeLodyRateLimitsPort } from '../extensions/rate-limits-port';
import type { V2WireConnection } from './v2-driver';
import {
  encodeDomainContentBlockToV2,
  mapV2AuthStatus,
  mapV2AvailableCommands,
  mapV2ConfigOptions,
  mapV2StateUpdateToSnapshot,
} from './v2-event-mapper';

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
      out.push({
        type: 'acp',
        name: server.name,
        serverId: server.serverId,
      });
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

/** Assemble `AgentSessionPorts` for an initialized `V2WireConnection`. */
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
        worktreeProject: params.worktreeProject as never,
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
      const res = await connection.newSession({
        cwd: params.cwd,
        mcpServers: encodeMcpServersForV2(params.mcpServers, capabilities),
        ...(params.additionalDirectories?.length
          ? { additionalDirectories: [...params.additionalDirectories] }
          : {}),
        ...(initialConfigOptions ? { configOptions: initialConfigOptions } : {}),
        ...(systemPrompt ? { systemPrompt } : {}),
        ...(ext._meta ? { _meta: ext._meta } : {}),
      });
      return {
        sessionId: res.sessionId,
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
            const res = await connection.resumeSession({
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
            });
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
          async closeSession(sessionId): Promise<void> {
            await connection.closeSession({ sessionId });
          },
        }
      : {}),
    ...(capabilities.session.delete
      ? {
          async deleteSession(sessionId): Promise<void> {
            await connection.deleteSession({ sessionId });
          },
        }
      : {}),
    ...(capabilities.session.list
      ? {
          async listSessions(params) {
            const res = await connection.listSessions({
              ...(params?.cwd ? { cwd: params.cwd } : {}),
              ...(params?.cursor ? { cursor: params.cursor } : {}),
              ...(params?.archived !== undefined && capabilities.session.archive
                ? { archived: params.archived ? ('only' as const) : ('exclude' as const) }
                : {}),
            });
            return {
              sessions: res.sessions.map((item) => ({
                sessionId: item.sessionId,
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
        const res = await connection.prompt({
          sessionId: submission.sessionId,
          prompt: nonEmptyPrompt,
          idempotencyKey: submission.idempotencyKey,
          ...(meta ? { _meta: meta } : {}),
        });
        return { status: 'inserted', messageId: res.messageId };
      } catch (error) {
        const code =
          typeof error === 'object' && error !== null && 'code' in error
            ? Number((error as { code?: unknown }).code)
            : Number.NaN;
        if (code === -32600 || code === -32602 || code === -32000 || code === -32800) {
          return {
            status: 'rejected_before_insert',
            code,
            reason: error instanceof Error ? error.message : String(error),
            isAuthRequired: code === -32000,
          };
        }
        return {
          status: 'transport_ambiguous',
          message: error instanceof Error ? error.message : String(error),
          cause: error,
        };
      }
    },
  };

  const config: SessionConfigPort = {
    async setConfigOption(sessionId, configId, value) {
      const req: v2.SetSessionConfigOptionRequest =
        typeof value === 'boolean'
          ? { sessionId, configId, type: 'boolean', value }
          : { sessionId, configId, type: 'id', value };
      const res = await connection.setSessionConfigOption(req);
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
          const res = await connection.getSessionOptions({
            cwd: params.cwd,
          });
          return {
            configOptions: mapV2ConfigOptions(res.configOptions),
            availableCommands: mapV2AvailableCommands(res.availableCommands),
          };
        },
      }
    : undefined;

  const archive: SessionArchivePort | undefined = capabilities.session.archive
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
          const res = await connection.forkSession({
            sessionId: params.sourceSessionId,
            cwd: params.cwd,
            mcpServers: encodeMcpServersForV2(params.mcpServers, capabilities),
            ...(params.cursorId ? { cursorId: params.cursorId } : {}),
            ...(initialConfigOptions ? { configOptions: initialConfigOptions } : {}),
            ...(ext._meta ? { _meta: ext._meta } : {}),
          });
          return {
            sessionId: res.sessionId,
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

  const statusQuery: SessionStatusQueryPort | undefined = capabilities.session.statusQuery
    ? {
        async getStatus(sessionId) {
          const res = await connection.getSessionStatus({ sessionId });
          const rawState =
            res.status === 'open' && 'state' in res && res.state && typeof res.state === 'object'
              ? mapV2StateUpdateToSnapshot(res.state as v2.StateUpdate)
              : undefined;
          return {
            status: res.status === 'open' ? 'open' : 'saved',
            ...(rawState ? { activity: rawState } : {}),
          };
        },
      }
    : undefined;

  const authStatus: AuthStatusPort | undefined = capabilities.authStatus
    ? {
        async getStatus() {
          const res = await connection.getAuthStatus({});
          return mapV2AuthStatus(res);
        },
      }
    : undefined;

  const providers: LlmProviderRoutingPort | undefined = capabilities.llmProviders
    ? {
        async listProviders() {
          const res = await connection.listProviders({});
          return (res.providers ?? []) as unknown as readonly Record<string, unknown>[];
        },
        async setProvider(providerId, providerConfig) {
          await connection.setProvider({
            providerId,
            apiType: String(providerConfig.apiType ?? 'openai'),
            baseUrl: String(providerConfig.baseUrl ?? ''),
            ...(typeof providerConfig.headers === 'object' && providerConfig.headers !== null
              ? { headers: providerConfig.headers as Record<string, string> }
              : {}),
          });
        },
        async disableProvider(providerId) {
          await connection.disableProvider({ providerId });
        },
      }
    : undefined;

  return assembleSessionPorts({
    capabilities,
    lifecycle,
    prompt,
    config,
    cancel,
    v2Native: {
      ...(discovery ? { discovery } : {}),
      ...(archive ? { archive } : {}),
      ...(fork ? { fork } : {}),
      ...(titleSync ? { titleSync } : {}),
      ...(statusQuery ? { statusQuery } : {}),
      ...(authStatus ? { authStatus } : {}),
      ...(providers ? { providers } : {}),
    },
    lodyExtensions: {
      ...(lodyCapabilities.sessionArchive
        ? { archive: makeLodyExtArchivePort(connection, lodyCapabilities.sessionArchive.mode) }
        : {}),
      ...(lodyCapabilities.goal
        ? { goal: makeLodyGoalControlPort(connection, lodyCapabilities.goal) }
        : {}),
      ...(lodyCapabilities.rateLimits
        ? { rateLimits: makeLodyRateLimitsPort(connection, lodyCapabilities.rateLimits) }
        : {}),
      mcpApps: makeLodyMcpAppsPort(connection),
    },
  });
};
