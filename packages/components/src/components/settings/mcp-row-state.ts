import type {
  McpAuthenticationResult,
  McpMachineReadiness,
  McpMachineReadinessState,
} from '@lody/shared';

export type McpToolSummary = { name: string; description?: string };

/** What this window last saw of one entry's tool listing on this machine. */
export type McpToolProbe =
  | { status: 'loading' | 'error' }
  | { status: 'success'; tools: McpToolSummary[] };

/** One entry on this machine, as one word or one action in its row. */
export type McpLocalState =
  | { kind: 'unavailable' }
  | { kind: 'unchecked' }
  | { kind: 'checking' }
  | { kind: 'ready'; toolCount: number; tools?: McpToolSummary[] }
  | { kind: 'authorization_required' }
  | { kind: 'waiting' }
  | { kind: 'failed' };

export type McpMachineState = {
  id: string;
  name: string;
  state: McpMachineReadinessState | 'unknown';
  toolCount?: number;
  /** The machine this window's daemon runs on. */
  local?: boolean;
  /** Whether new sessions on this machine select this server by default. */
  defaultEnabled?: boolean;
};

/** A sign-in the user can act on: missing, expired, or waiting for a client id. */
export function mcpAuthenticationNeedsSignIn(value?: McpAuthenticationResult): boolean {
  return (
    value?.reason === 'oauth_required' ||
    value?.reason === 'expired' ||
    value?.reason === 'client_required' ||
    (value?.status === 'required' && !value.hasCredentials)
  );
}

/**
 * This machine's state for one entry. What this window saw itself (a sign-in
 * in progress, a tool listing, a status reply) wins over the machine's
 * published observation, which may predate a sign-in made since.
 */
export function deriveMcpLocalState({
  probe,
  authentication,
  observed,
}: {
  probe?: McpToolProbe;
  authentication?: McpAuthenticationResult;
  observed?: McpMachineReadiness;
}): McpLocalState {
  if (authentication?.status === 'waiting') return { kind: 'waiting' };
  const needsSignIn = mcpAuthenticationNeedsSignIn(authentication);
  if (probe?.status === 'loading') return { kind: 'checking' };
  if (probe?.status === 'success')
    return { kind: 'ready', toolCount: probe.tools.length, tools: probe.tools };
  if (probe?.status === 'error' || needsSignIn)
    return needsSignIn ? { kind: 'authorization_required' } : { kind: 'failed' };
  if (observed?.state === 'ready') return { kind: 'ready', toolCount: observed.toolCount ?? 0 };
  if (observed?.state === 'authorization_required' && authentication?.status !== 'authorized')
    return { kind: 'authorization_required' };
  return { kind: 'unchecked' };
}

/** This machine's icon follows what this window just saw, ahead of its published row. */
export function liveMachineState(
  local: McpLocalState,
  authentication?: McpAuthenticationResult
): Pick<McpMachineState, 'state' | 'toolCount'> | undefined {
  switch (local.kind) {
    case 'ready':
      return { state: 'ready', toolCount: local.toolCount };
    case 'authorization_required':
      return { state: 'authorization_required' };
    case 'failed':
      return { state: 'unavailable' };
    default:
      return authentication?.status === 'authorized' ? { state: 'authorized' } : undefined;
  }
}
