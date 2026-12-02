/**
 * ACP V1 capability port implementations (`drivers/v1/v1-ports.ts`).
 *
 * Adapts V1 wire methods (`session/new`, `session/load`, `session/resume`, `session/fork`,
 * `session/set_config_option`, `session/cancel`, `_lody/subagents/cancel`) and shared
 * P3 Lody extensions into `AgentSessionPorts`.
 */

import type * as acp from '@agentclientprotocol/sdk/unstable';
import {
  asAgentWireSessionId,
  type AgentSessionPorts,
  type CancellationPort,
  type DomainMcpServerConfig,
  type EstablishedAgentSession,
  type NegotiatedAgentCapabilities,
  type PromptSubmissionPort,
  type SessionConfigPort,
  type SessionForkPort,
  type SessionLifecyclePort,
} from '@lody/shared/agent-domain';
import {
  LODY_EXTENSION_METHODS,
  type LodyExtensionCapabilities,
  type LodyWorktreeProject,
} from 'acp-extension-core';
import { assembleLodyExtensionPorts } from '../extensions/lody-extension-ports';
import { encodeSessionSetupExtensionMeta } from '../extensions/lody-meta-codec';
import { classifyPromptSubmissionError } from '../shared/wire-codecs';
import type { V1WireConnection } from './v1-driver';
import { downcastDomainContentBlockToV1, upliftV1ConfigOptions } from './v1-uplift-mapper';

const toSendOptions = (signal?: AbortSignal): acp.SendRequestOptions | undefined =>
  signal ? { cancellationSignal: signal, stopWaitingOnCancel: true } : undefined;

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
        worktreeProject: params.worktreeProject as LodyWorktreeProject | undefined,
        configOptionValues: params.initialConfigValues,
        includeSessionConfigInMeta: true,
      });
      const res = await connection.newSession(
        {
          cwd: params.cwd,
          mcpServers: downcastMcpServersToV1(params.mcpServers),
          ...(params.additionalDirectories?.length
            ? { additionalDirectories: [...params.additionalDirectories] }
            : {}),
          ...(ext._meta ? { _meta: ext._meta } : {}),
        },
        toSendOptions(params.signal)
      );
      return {
        sessionId: asAgentWireSessionId(res.sessionId),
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
            const sendOpts = toSendOptions(params.signal);
            if (params.mode === 'replay_from_start' && capabilities.session.loadLegacy) {
              const res = await connection.loadSession(
                {
                  sessionId: params.sessionId,
                  cwd: params.cwd,
                  mcpServers: downcastMcpServersToV1(params.mcpServers),
                  ...(ext._meta ? { _meta: ext._meta } : {}),
                },
                sendOpts
              );
              return {
                sessionId: params.sessionId,
                configOptions: upliftV1ConfigOptions(res.configOptions ?? []),
              };
            }
            const res = await connection.resumeSession(
              {
                sessionId: params.sessionId,
                cwd: params.cwd,
                mcpServers: downcastMcpServersToV1(params.mcpServers),
                ...(ext._meta ? { _meta: ext._meta } : {}),
              },
              sendOpts
            );
            return {
              sessionId: params.sessionId,
              configOptions: upliftV1ConfigOptions(res.configOptions ?? []),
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
              },
              toSendOptions(params?.signal)
            );
            return {
              sessions: res.sessions.map((item) => ({
                sessionId: asAgentWireSessionId(item.sessionId),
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
        await connection.prompt(
          {
            sessionId: submission.sessionId,
            prompt: submission.content.map(downcastDomainContentBlockToV1),
            ...(submission.meta ? { _meta: submission.meta } : {}),
          },
          toSendOptions(submission.signal)
        );
        return { status: 'inserted' };
      } catch (error) {
        return classifyPromptSubmissionError(error);
      }
    },
  };

  const config: SessionConfigPort = {
    async setConfigOption(sessionId, configId, value, signal) {
      const req: acp.SetSessionConfigOptionRequest =
        typeof value === 'boolean'
          ? { sessionId, configId, type: 'boolean', value }
          : { sessionId, configId, value };
      const res = await connection.setSessionConfigOption(req, toSendOptions(signal));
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
          const res = await connection.forkSession(
            {
              sessionId: params.sourceSessionId,
              cwd: params.cwd,
              mcpServers: downcastMcpServersToV1(params.mcpServers),
              ...(ext._meta ? { _meta: ext._meta } : {}),
            },
            toSendOptions(params.signal)
          );
          return {
            sessionId: asAgentWireSessionId(res.sessionId),
            configOptions: upliftV1ConfigOptions(res.configOptions ?? []),
          };
        },
      }
    : undefined;

  const lodyExtPorts = assembleLodyExtensionPorts(connection, lodyCapabilities);

  return Object.freeze({
    capabilities,
    lifecycle,
    prompt,
    config,
    cancel,
    ...(fork ? { fork } : {}),
    ...lodyExtPorts,
  });
};
