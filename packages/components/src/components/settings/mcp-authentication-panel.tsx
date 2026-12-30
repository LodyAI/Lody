import { useQuery } from '@tanstack/react-query';
import { McpAuthenticationView } from './mcp-authentication-view';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import {
  MACHINE_PROTOCOL_CAPABILITIES,
  MCP_AUTHENTICATION_CALLBACK_PASTE_PROTOCOL_VERSION,
  machineSupportsProtocolCapability,
  mcpConnectionFingerprint,
  type McpAuthenticationResult,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { userAtom } from '@/atoms';
import { openExternalUrl } from '@/lib/native-browser';
import { useLodyQueryClient } from '@/lib/query-client';
import { mcpAuthStatusQueryOptions, settingsMachineRpcKeys } from '@/queries/settings';
import type { McpToolProbe } from './mcp-row-state';

const failed: McpAuthenticationResult = {
  type: 'mcp/authentication',
  status: 'error',
  hasCredentials: false,
  reason: 'connection_failed',
};

export function McpAuthenticationPanel({
  server,
  disabled,
  onEnable,
  onConnected,
  onStatus,
  httpControls,
  machineName,
}: {
  server: WorkspaceMcpServerMeta;
  disabled: boolean;
  httpControls: boolean;
  onEnable: (server: WorkspaceMcpServerMeta) => Promise<WorkspaceMcpServerMeta>;
  onConnected: (server: WorkspaceMcpServerMeta) => void;
  onStatus: (status: McpAuthenticationResult) => void;
  /** This machine's name: the sign-in made here belongs to it alone. */
  machineName?: string;
}) {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const machineId = useAtomValue(localMachineIdAtom);
  const requesterUserId = useAtomValue(userAtom)?.id;
  const workspaceId = runtime?.workspaceId ?? '';
  const queryClient = useLodyQueryClient();
  const [localError, setLocalError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [callbackUrl, setCallbackUrl] = useState('');
  const [callbackRejected, setCallbackRejected] = useState(false);
  const machine = useAtomValue(getMachineMetaByIdAtomFamily(machineId ?? undefined));
  const canPasteCallback = machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.mcpLocalAuthentication,
    MCP_AUTHENTICATION_CALLBACK_PASTE_PROTOCOL_VERSION
  );
  const generation = useRef(0);
  const ownedAttempt = useRef<{ attemptId: string; server: WorkspaceMcpServerMeta } | undefined>(
    undefined
  );
  const currentServer = useRef(server);
  currentServer.current = server;
  const callbacks = useRef({ onStatus, onConnected });
  callbacks.current = { onStatus, onConnected };
  const destination = server.connection?.transport === 'http' ? server.connection.url : '';

  const authStatusQuery = useQuery(
    mcpAuthStatusQueryOptions({
      runtime,
      workspaceId,
      machineId,
      requesterUserId,
      server,
      enabled: Boolean(runtime && machineId && requesterUserId),
    }),
    queryClient
  );

  const status: McpAuthenticationResult | undefined = localError
    ? failed
    : (authStatusQuery.data ?? (authStatusQuery.isError ? failed : undefined));

  useEffect(() => {
    if (authStatusQuery.data && !localError) {
      callbacks.current.onStatus(authStatusQuery.data);
    }
  }, [authStatusQuery.data, localError]);

  const publish = useCallback(
    (target: WorkspaceMcpServerMeta, value: McpAuthenticationResult) => {
      setLocalError(false);
      if (machineId && requesterUserId) {
        const key = settingsMachineRpcKeys.mcpAuthStatus(
          workspaceId,
          machineId,
          requesterUserId,
          target.id,
          mcpConnectionFingerprint(target.connection)
        );
        void queryClient.cancelQueries({ queryKey: key, exact: true });
        queryClient.setQueryData<McpAuthenticationResult>(key, value);
      }
      callbacks.current.onStatus(value);
    },
    [machineId, queryClient, requesterUserId, workspaceId]
  );

  const publishFailure = useCallback(() => {
    setLocalError(true);
    callbacks.current.onStatus(failed);
  }, []);

  useEffect(() => {
    generation.current++;
    setLocalError(false);
    setBusy(false);
    setClientId('');
    setClientSecret('');
    setCallbackUrl('');
    setCallbackRejected(false);
    return () => {
      // eslint-disable-next-line react-hooks/exhaustive-deps -- This is an RPC epoch counter, not a DOM ref.
      generation.current++;
      const attempt = ownedAttempt.current;
      ownedAttempt.current = undefined;
      if (runtime && machineId && attempt) {
        const invalidate = () => {
          if (!requesterUserId) return;
          void queryClient.invalidateQueries({
            queryKey: settingsMachineRpcKeys.mcpAuthStatus(
              workspaceId,
              machineId,
              requesterUserId,
              attempt.server.id,
              mcpConnectionFingerprint(attempt.server.connection)
            ),
            exact: true,
          });
        };
        void runtime
          .requestLocalMcpAuthentication(machineId, {
            requesterUserId: requesterUserId ?? '',
            action: 'cancel',
            server: attempt.server,
            attemptId: attempt.attemptId,
          })
          .catch(() => {})
          .finally(invalidate);
      }
    };
  }, [queryClient, runtime, workspaceId, machineId, requesterUserId, server.id, destination]);

  useEffect(() => {
    if (!runtime || !machineId || !requesterUserId || status?.status !== 'waiting')
      return undefined;
    const current = generation.current;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const value = await runtime.requestLocalMcpAuthentication(machineId, {
          requesterUserId: requesterUserId ?? '',
          action: 'status',
          server: currentServer.current,
        });
        if (stopped || generation.current !== current) return;
        publish(currentServer.current, value);
        if (value.status === 'authorized') {
          ownedAttempt.current = undefined;
          callbacks.current.onConnected(currentServer.current);
        } else if (value.status === 'waiting') timer = setTimeout(() => void poll(), 1000);
      } catch {
        if (!stopped && generation.current === current) timer = setTimeout(() => void poll(), 1000);
      }
    };
    timer = setTimeout(() => void poll(), 1000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [publish, runtime, machineId, requesterUserId, status?.status]);

  const authorize = async () => {
    if (!runtime || !machineId || !requesterUserId || disabled) return;
    const current = ++generation.current;
    setBusy(true);
    let target = currentServer.current;
    try {
      target = await onEnable(target);
      currentServer.current = target;
      if (generation.current !== current) return;
      if (clientId.trim() || clientSecret) {
        const configured = await runtime.requestLocalMcpAuthentication(machineId, {
          requesterUserId: requesterUserId ?? '',
          action: 'configure',
          server: target,
          authentication: {
            mode: 'oauth',
            ...(clientId.trim() ? { clientId: clientId.trim() } : {}),
            ...(clientSecret ? { clientSecret } : {}),
          },
        });
        setClientSecret('');
        if (generation.current !== current) return;
        if (configured.status === 'error') {
          publish(target, configured);
          return;
        }
      }
      if (generation.current !== current) return;
      const value = await runtime.requestLocalMcpAuthentication(machineId, {
        requesterUserId: requesterUserId ?? '',
        action: 'authorize',
        server: target,
      });
      if (generation.current !== current) {
        if (value.attemptId)
          await runtime.requestLocalMcpAuthentication(machineId, {
            requesterUserId: requesterUserId ?? '',
            action: 'cancel',
            server: target,
            attemptId: value.attemptId,
          });
        return;
      }
      ownedAttempt.current = value.attemptId
        ? { attemptId: value.attemptId, server: target }
        : undefined;
      publish(target, value);
      if (value.authorizationUrl) {
        const url = new URL(value.authorizationUrl);
        if (
          url.protocol !== 'https:' &&
          !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
        )
          throw new Error('Unsupported authorization destination.');
        if (!(await openExternalUrl(url.toString()))) {
          if (value.attemptId)
            await runtime.requestLocalMcpAuthentication(machineId, {
              requesterUserId: requesterUserId ?? '',
              action: 'cancel',
              server: target,
              attemptId: value.attemptId,
            });
          if (generation.current === current) publishFailure();
        }
      }
    } catch {
      if (generation.current === current) publishFailure();
    } finally {
      if (generation.current === current) setBusy(false);
    }
  };
  const act = async (action: 'cancel' | 'signout') => {
    if (!runtime || !machineId || !requesterUserId) return;
    const current = ++generation.current;
    setBusy(true);
    try {
      const value = await runtime.requestLocalMcpAuthentication(machineId, {
        requesterUserId: requesterUserId ?? '',
        server: currentServer.current,
        action,
        ...(action === 'cancel' && status?.attemptId ? { attemptId: status.attemptId } : {}),
      });
      if (generation.current === current) {
        ownedAttempt.current = undefined;
        publish(currentServer.current, value);
      }
    } catch {
      if (generation.current === current) publishFailure();
    } finally {
      if (generation.current === current) setBusy(false);
    }
  };
  const complete = async () => {
    const attemptId = status?.attemptId ?? ownedAttempt.current?.attemptId;
    const pasted = callbackUrl.trim();
    if (!runtime || !machineId || !requesterUserId || !attemptId || !pasted) return;
    const current = generation.current;
    setBusy(true);
    try {
      const value = await runtime.requestLocalMcpAuthentication(machineId, {
        requesterUserId: requesterUserId ?? '',
        action: 'complete',
        server: currentServer.current,
        attemptId,
        callbackUrl: pasted,
      });
      if (generation.current !== current) return;
      if (value.status === 'error' && value.reason === 'oauth_required') {
        setCallbackRejected(true);
        return;
      }
      setCallbackUrl('');
      setCallbackRejected(false);
      ownedAttempt.current = undefined;
      publish(currentServer.current, value);
      if (value.status === 'authorized') callbacks.current.onConnected(currentServer.current);
    } catch {
      if (generation.current === current) publishFailure();
    } finally {
      if (generation.current === current) setBusy(false);
    }
  };
  const check = async () => {
    if (!runtime || !machineId || !requesterUserId) return;
    const current = generation.current;
    setBusy(true);
    try {
      const target = currentServer.current;
      const toolsResult = await runtime
        .requestLocalMcpTools(machineId, target, requesterUserId)
        .catch(() => undefined);
      if (toolsResult && generation.current === current) {
        queryClient.setQueryData<McpToolProbe>(
          settingsMachineRpcKeys.mcpTools(
            workspaceId,
            machineId,
            requesterUserId,
            target.id,
            mcpConnectionFingerprint(target.connection)
          ),
          { status: 'success', tools: toolsResult.tools }
        );
      }
      const value = await runtime.requestLocalMcpAuthentication(machineId, {
        requesterUserId: requesterUserId ?? '',
        action: 'status',
        server: target,
      });
      if (generation.current === current) publish(target, value);
    } catch {
      if (generation.current === current) publishFailure();
    } finally {
      if (generation.current === current) setBusy(false);
    }
  };
  return (
    <McpAuthenticationView
      status={status}
      disabled={disabled}
      available={Boolean(runtime && machineId && requesterUserId)}
      busy={busy}
      httpControls={httpControls}
      {...(machineName ? { machineName } : {})}
      client={{ id: clientId, secret: clientSecret }}
      callback={
        canPasteCallback
          ? {
              value: callbackUrl,
              rejected: callbackRejected,
              onChange: (value: string) => {
                setCallbackUrl(value);
                setCallbackRejected(false);
              },
              onSubmit: () => void complete(),
            }
          : undefined
      }
      onClientChange={(value) => {
        setClientId(value.id);
        setClientSecret(value.secret);
      }}
      onAction={(action) => {
        if (action === 'authorize') void authorize();
        else if (action === 'check') void check();
        else void act(action);
      }}
    />
  );
}
