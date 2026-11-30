/**
 * ACP V1 capability port implementations (`drivers/v1/v1-ports.ts`).
 *
 * Adapts V1 wire methods (`session/new`, `session/load`, `session/resume`, `session/fork`,
 * `session/set_config_option`, `session/cancel`, `_lody/subagents/cancel`) and shared
 * Lody extensions into `CandidateDriverPorts` for `assembleSessionPorts`.
 */

import type * as acp from '@agentclientprotocol/sdk/unstable';
import type {
  AgentSessionPorts,
  CancellationPort,
  DomainMcpServerConfig,
  EstablishedAgentSession,
  NegotiatedAgentCapabilities,
  PromptSubmissionPort,
  SessionConfigPort,
  SessionForkPort,
  SessionLifecyclePort,
} from '@lody/shared/agent-domain';
import { LODY_EXTENSION_METHODS, type LodyExtensionCapabilities } from 'acp-extension-core';
import { assembleSessionPorts } from '../../runtime/port-assembler';
import { makeLodyExtArchivePort } from '../extensions/archive-port';
import { makeLodyGoalControlPort } from '../extensions/goal-port';
import { encodeSessionSetupExtensionMeta } from '../extensions/lody-meta-codec';
import { makeLodyMcpAppsPort } from '../extensions/mcp-apps-port';
import { makeLodyRateLimitsPort } from '../extensions/rate-limits-port';
import type { V1WireConnection } from './v1-driver';
import { downcastDomainContentBlockToV1, upliftV1ConfigOptions } from './v1-uplift-mapper';

const downcastMcpServersToV1 = (servers: readonly DomainMcpServerConfig[]): acp.McpServer[] => {
  const out: acp.McpServer[] = [];
  for (const s of servers) {
    if (s.type === 'stdio') {
      out.push({
        name: s.name,
        command: s.command,
        args: [...s.args],
        env: s.env.map((e) => ({ name: e.name, value: e.value })),
      });
    } else if (s.type === 'http' || s.type === 'sse') {
      out.push({
        type: s.type,
        name: s.name,
        url: s.url,
        headers: s.headers.map((h) => ({ name: h.name, value: h.value })),
      });
    }
  }
  return out;
};

/** Assemble `AgentSessionPorts` for an initialized `V1WireConnection`. */
export const assembleV1SessionPorts = (args: {
  readonly connection: V1WireConnection;
  readonly capabilities: NegotiatedAgentCapabilities;
  readonly lodyCapabilities: LodyExtensionCapabilities;
  readonly clientIdentifier?: string;
}): AgentSessionPorts => {
  const { connection, capabilities, lodyCapabilities } = args;

  const lifecycle: SessionLifecyclePort = {
    async createSession(params): Promise<EstablishedAgentSession> {
      const ext = encodeSessionSetupExtensionMeta({
        protocolVersion: 1,
        clientIdentifier: args.clientIdentifier,
        worktreeProject: params.worktreeProject as never,
        configOptionValues: params.initialConfigValues,
        includeSessionConfigInMeta: true,
      });
      const res = await connection.newSession({
        cwd: params.cwd,
        mcpServers: downcastMcpServersToV1(params.mcpServers),
        ...(params.additionalDirectories?.length
          ? { additionalDirectories: [...params.additionalDirectories] }
          : {}),
        ...(ext._meta ? { _meta: ext._meta } : {}),
      });
      return {
        sessionId: res.sessionId,
        configOptions: upliftV1ConfigOptions(res.configOptions ?? []),
      };
    },
    ...(capabilities.session.resume || capabilities.session.loadLegacy
      ? {
          async resumeSession(params): Promise<EstablishedAgentSession> {
            const ext = encodeSessionSetupExtensionMeta({
              protocolVersion: 1,
              clientIdentifier: args.clientIdentifier,
              configOptionValues: params.initialConfigValues,
              includeSessionConfigInMeta: true,
            });
            if (params.mode === 'replay_from_start' && capabilities.session.loadLegacy) {
              const res = await connection.loadSession({
                sessionId: params.sessionId,
                cwd: params.cwd,
                mcpServers: downcastMcpServersToV1(params.mcpServers),
                ...(ext._meta ? { _meta: ext._meta } : {}),
              });
              return {
                sessionId: params.sessionId,
                configOptions: upliftV1ConfigOptions(res.configOptions ?? []),
              };
            }
            const res = await connection.resumeSession({
              sessionId: params.sessionId,
              cwd: params.cwd,
              mcpServers: downcastMcpServersToV1(params.mcpServers),
              ...(ext._meta ? { _meta: ext._meta } : {}),
            });
            return {
              sessionId: params.sessionId,
              configOptions: upliftV1ConfigOptions(res.configOptions ?? []),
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
            });
            return {
              sessions: res.sessions.map((item) => ({
                sessionId: item.sessionId,
                cwd: item.cwd,
                title: item.title,
                updatedAt: item.updatedAt,
                meta: (item._meta as Record<string, unknown> | null | undefined) ?? null,
              })),
              nextCursor: res.nextCursor,
            };
          },
        }
      : {}),
  };

  const prompt: PromptSubmissionPort = {
    supportsMidTurnSteer: capabilities.lodyExtensions.acknowledgedSteerLegacy,
    async submit(submission) {
      try {
        await connection.prompt({
          sessionId: submission.sessionId,
          prompt: submission.content.map(downcastDomainContentBlockToV1),
          ...(submission.meta ? { _meta: submission.meta } : {}),
        });
        return { status: 'inserted' };
      } catch (error) {
        const code =
          typeof error === 'object' && error !== null && 'code' in error
            ? Number((error as { code?: unknown }).code)
            : Number.NaN;
        if (code === -32600 || code === -32602 || code === -32000) {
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
      const req: acp.SetSessionConfigOptionRequest =
        typeof value === 'boolean'
          ? { sessionId, configId, type: 'boolean', value }
          : { sessionId, configId, value };
      const res = await connection.setSessionConfigOption(req);
      return upliftV1ConfigOptions(res.configOptions ?? []);
    },
  };

  const cancel: CancellationPort = {
    async cancelSession(sessionId) {
      await connection.cancel({ sessionId });
    },
    ...(lodyCapabilities.subagents?.cancel === true
      ? {
          async cancelSubagent(parentSessionId, target) {
            await connection.rawRequest(LODY_EXTENSION_METHODS.subagentsCancel, {
              sessionId: parentSessionId,
              taskId: target.subagentId,
            });
          },
        }
      : {}),
  };

  const fork: SessionForkPort | undefined = capabilities.session.fork
    ? {
        async forkSession(params): Promise<EstablishedAgentSession> {
          const ext = encodeSessionSetupExtensionMeta({
            protocolVersion: 1,
            clientIdentifier: args.clientIdentifier,
            forkAtTurnId: params.cursorId,
            configOptionValues: params.initialConfigValues,
            includeSessionConfigInMeta: true,
          });
          const res = await connection.forkSession({
            sessionId: params.sourceSessionId,
            cwd: params.cwd,
            mcpServers: downcastMcpServersToV1(params.mcpServers),
            ...(ext._meta ? { _meta: ext._meta } : {}),
          });
          return {
            sessionId: res.sessionId,
            configOptions: upliftV1ConfigOptions(res.configOptions ?? []),
          };
        },
      }
    : undefined;

  return assembleSessionPorts({
    capabilities,
    lifecycle,
    prompt,
    config,
    cancel,
    lodyExtensions: {
      ...(fork ? { fork } : {}),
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
