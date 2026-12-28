import {
  MACHINE_PROTOCOL_CAPABILITIES,
  machineSupportsProtocolCapability,
  type McpAuthenticationResult,
  type McpMachineReadiness,
  type MachineProtocolCapabilityCarrier,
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
  state: McpAvailability;
  toolCount?: number;
  /** When the machine last listed this entry's tools, for "last available" hints. */
  observedAt?: number;
  /** The machine this window's daemon runs on. */
  local?: boolean;
  /** Whether new sessions on this machine select this server by default. */
  defaultEnabled?: boolean;
  /** The Lody version the machine registered, for explaining `not_reported`. */
  version?: string;
  /**
   * The exact command that signs this machine in, when the machine's own
   * daemon is known to accept it (`mcpRemoteSignInCommand`). Absent means no
   * command can be offered, never that sign-in is unnecessary.
   */
  signInCommand?: string;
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

/**
 * Whether one workspace MCP entry can be used on one execution machine, in the
 * words a person acts on. "available" is the only green state and requires that
 * this machine listed the entry's tools recently; holding credentials alone is
 * "signed_in". Unknown states (`unchecked`, `stale`, `not_reported`,
 * `offline`) never read as failures and never block a send.
 *
 * `not_reported` is a machine that publishes no MCP observations at all (the
 * Rust daemon today, or a Node CLI older than `mcpToolDiscovery`). It may well
 * mount the entry; Lody just cannot see. No machine capability proves that a
 * daemon cannot mount workspace MCP servers, so no state claims it.
 */
export type McpAvailability =
  | 'available'
  | 'checking'
  | 'waiting'
  | 'signed_in'
  | 'unchecked'
  | 'stale'
  | 'offline'
  | 'needs_sign_in'
  | 'expired'
  | 'identity_unverified'
  | 'not_reported'
  | 'connection_failed';

/** A tool listing older than this no longer proves the entry works on that machine. */
export const MCP_AVAILABILITY_FRESH_MS = 24 * 60 * 60 * 1000;

/** States that say, with evidence, that a selected entry will not mount on the target. */
const BLOCKING: ReadonlySet<McpAvailability> = new Set([
  'needs_sign_in',
  'expired',
  'connection_failed',
]);

export function isBlockingMcpAvailability(state: McpAvailability): boolean {
  return BLOCKING.has(state);
}

export type McpAvailabilityInput = {
  /** The machine's presence; `unknown` while this client has not synced presence. */
  online: 'online' | 'offline' | 'unknown';
  /**
   * Whether the viewer owns the machine's credential vault. A machine owned by
   * another account mounts that account's sign-ins, which Lody cannot verify
   * for this viewer, so its state is never claimed on the viewer's behalf.
   */
  viewerOwnsMachine: boolean;
  machine?: MachineProtocolCapabilityCarrier | null;
  /** The machine's published observation, already matched to the entry's current connection. */
  observed?: McpMachineReadiness;
  /** What this window saw from its own daemon; only for the machine it runs on. */
  local?: McpLocalState;
  authentication?: McpAuthenticationResult;
  now: number;
};

export function deriveMcpAvailability(input: McpAvailabilityInput): McpAvailability {
  const { local, authentication, observed } = input;
  switch (local?.kind) {
    case 'waiting':
      return 'waiting';
    case 'checking':
      return 'checking';
    case 'ready':
      // A tool listing this window just made needs no freshness check.
      if (!local.tools && observed?.state === 'ready') break;
      return 'available';
    case 'authorization_required':
      return authentication?.reason === 'expired' ? 'expired' : 'needs_sign_in';
    case 'failed':
      return 'connection_failed';
    default:
      break;
  }
  if (input.online === 'offline') return 'offline';
  if (!input.viewerOwnsMachine) return 'identity_unverified';
  if (observed) {
    switch (observed.state) {
      case 'ready':
        return input.now - observed.observedAt <= MCP_AVAILABILITY_FRESH_MS ? 'available' : 'stale';
      case 'authorized':
        return 'signed_in';
      case 'authorization_required':
        return authentication?.status === 'authorized' ? 'signed_in' : 'needs_sign_in';
      case 'unavailable':
        return 'connection_failed';
    }
  }
  if (authentication?.status === 'authorized') return 'signed_in';
  if (
    !machineSupportsProtocolCapability(
      input.machine,
      MACHINE_PROTOCOL_CAPABILITIES.mcpToolDiscovery
    )
  )
    return 'not_reported';
  return 'unchecked';
}

/**
 * `lody mcp auth login|token` shipped in the Node CLI together with
 * `mcpLocalAuthentication` v2 (#3584); a daemon advertising less, including
 * every Rust daemon so far, has no such command.
 */
export const MCP_SIGN_IN_COMMAND_PROTOCOL_VERSION = 2;

/**
 * Catalog ids and workspace ids are written by other workspace members, so
 * only a value that cannot change the meaning of a shell line is printed.
 */
const SHELL_SAFE_ARGUMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * The command a person runs on `machine` itself to sign that machine in, or
 * undefined when Lody cannot show one that is known to work there: the daemon
 * does not advertise the command's protocol, the entry is not an HTTP service
 * (stdio tokens need an environment variable name only its author knows), or
 * an id is not plainly safe to print. The workspace is named explicitly
 * because that machine may be signed in to several.
 */
export function mcpRemoteSignInCommand({
  machine,
  serverId,
  workspaceId,
  transport,
  signIn,
}: {
  machine: MachineProtocolCapabilityCarrier | null | undefined;
  serverId: string;
  workspaceId: string | undefined;
  transport: 'http' | 'stdio' | undefined;
  signIn: 'oauth' | 'token' | undefined;
}): string | undefined {
  if (!signIn || transport !== 'http' || !workspaceId) return undefined;
  if (
    !machineSupportsProtocolCapability(
      machine,
      MACHINE_PROTOCOL_CAPABILITIES.mcpLocalAuthentication,
      MCP_SIGN_IN_COMMAND_PROTOCOL_VERSION
    )
  )
    return undefined;
  if (!SHELL_SAFE_ARGUMENT.test(serverId) || !SHELL_SAFE_ARGUMENT.test(workspaceId))
    return undefined;
  return `lody mcp auth ${signIn === 'token' ? 'token' : 'login'} ${serverId} --workspace ${workspaceId}`;
}

export type McpSelectionIssue = {
  serverId: string;
  serverName: string;
  state: McpAvailability;
};

export type McpSelectionSummary = {
  selectedCount: number;
  /** Selected entries the target listed recently; never inferred from a checkbox. */
  availableCount: number;
  /** Selected entries the target cannot use, with evidence. */
  issues: McpSelectionIssue[];
  /**
   * Selected entries with neither proof: not reported, not checked, offline,
   * signed in but not listed. Never counted as failures; they never block.
   */
  unknownCount: number;
};

export function summarizeMcpSelection(
  servers: readonly { id: string; name: string }[],
  selectedIds: readonly string[],
  availability: ReadonlyMap<string, McpAvailability>
): McpSelectionSummary {
  const selected = new Set(selectedIds);
  const chosen = servers.filter((server) => selected.has(server.id));
  const issues: McpSelectionIssue[] = [];
  let availableCount = 0;
  for (const server of chosen) {
    const state = availability.get(server.id);
    if (state === 'available') availableCount += 1;
    else if (state && isBlockingMcpAvailability(state))
      issues.push({ serverId: server.id, serverName: server.name, state });
  }
  return {
    selectedCount: chosen.length,
    availableCount,
    issues,
    unknownCount: chosen.length - availableCount - issues.length,
  };
}
