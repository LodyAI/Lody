/* Presentation types and pairing choices. Provider availability comes from Sorbet. */

/** The product the copy and shell name. */
export const BRAND = 'Lody';
export const CLI = 'lody';

export type DeviceKind = 'laptop' | 'desktop' | 'server' | 'cloud';
export type DeviceStatus = 'online' | 'idle' | 'offline';

/**
 * The drawn machine row. `id` is the machine's `MachineId` — the harness
 * store keys selection and per-device overrides by it. `MachineViewMeta`
 * carries no `arch`, so the drawn "System" fact is the OS label alone.
 */
export interface Device {
  id: string;
  name: string;
  kind: DeviceKind;
  os: string;
  host: string;
  version: string;
  status: DeviceStatus;
}

export type PairMethod = 'local' | 'remote' | 'cloud';

export const PAIR_METHODS: {
  id: PairMethod;
  title: string;
  body: string;
  tag?: string;
  kind: DeviceKind;
  /** Hidden methods keep their code but are not offered in the picker. */
  hidden?: boolean;
}[] = [
  {
    id: 'local',
    title: 'This computer',
    body: "Run agents next to your editor. Uses the desktop app that's already open.",
    tag: 'Detected',
    kind: 'laptop',
  },
  {
    id: 'remote',
    title: 'Remote machine',
    body: 'A workstation, homelab box or VM. Pair it with one terminal command.',
    kind: 'server',
  },
  // Hidden until there is a cloud-VM backend to call; CloudPair stays in pair.tsx.
  {
    id: 'cloud',
    title: 'Cloud sandbox',
    body: 'An isolated VM we host for you. Ready in about 20 seconds.',
    kind: 'cloud',
    hidden: true,
  },
];

export type AuthMethod = 'oauth' | 'key' | 'local';
export type AuthenticationMethod = NonNullable<
  import('@lody/shared/local-machine-rpc').SorbetCredentialsListResult['authenticationMethods']
>[number];
export type ProviderKind = 'subscription' | 'token' | 'local' | 'custom';
export interface Provider {
  id: string;
  name: string;
  mark: string;
  tint: string;
  kind: ProviderKind;
  methods: AuthenticationMethod[];
}

/** Presentation only: every advertised provider gets a row, including unknown ids. */
export function providerAppearance(id: string, name: string) {
  return { id, name, mark: name.slice(0, 1).toUpperCase() || '?', tint: '#64748b' };
}

export function providerRows(
  methods: AuthenticationMethod[],
  connectedIds: string[] = [],
  customIds: string[] = []
): Provider[] {
  const rows = new Map<string, Provider>();
  for (const method of methods) {
    if (method.isCustom) continue;
    let row = rows.get(method.providerId);
    if (!row) {
      row = {
        ...providerAppearance(method.providerId, method.providerName),
        kind: 'token',
        methods: [],
      };
      rows.set(method.providerId, row);
    }
    row.methods.push(method);
    if (method.type === 'oauth') row.kind = 'subscription';
  }
  const custom = new Set([
    ...customIds,
    ...methods.filter((method) => method.isCustom).map((method) => method.providerId),
  ]);
  for (const id of connectedIds) {
    if (!rows.has(id) && !custom.has(id)) {
      rows.set(id, { ...providerAppearance(id, id), kind: 'token', methods: [] });
    }
  }
  return [...rows.values()];
}

export type Autonomy = 'ask' | 'smart' | 'auto';

/**
 * The three cards are Sorbet's selectable permission modes (`ask`, `auto`,
 * `agent-full-access` on the wire; see `AUTONOMY_PERMISSION_MODE`), described as
 * Sorbet runs them.
 */
export const AUTONOMY: { id: Autonomy; title: string; body: string; example: string }[] = [
  {
    id: 'ask',
    title: 'Ask first',
    body: 'Every edit and command waits for you.',
    example: 'Best for a new repo or a production box.',
  },
  {
    id: 'smart',
    title: 'Automatic review',
    body: 'Runs inside the workspace sandbox; a reviewer model approves each action instead of you.',
    example: 'Hands-off without leaving the workspace.',
  },
  {
    id: 'auto',
    title: 'Full access',
    body: 'No approvals and no sandbox: the agent can do whatever you can on this machine.',
    example: 'For throwaway machines and long background jobs.',
  },
];

export type FsScope = 'workspace' | 'home' | 'full';
export type Network = 'off' | 'allowlist' | 'on';

export const GUARDED_ACTIONS: { id: string; label: string }[] = [
  { id: 'push', label: 'git push' },
  { id: 'delete', label: 'Delete files' },
  { id: 'install', label: 'Install packages' },
  { id: 'send', label: 'Send messages' },
  { id: 'spend', label: 'Spend money' },
  { id: 'deploy', label: 'Deploy' },
];

/**
 * The stored effort pick. The values an agent advertises are its own
 * (`minimal`..`max` on some, `low`..`ultra` on others), so this is any option
 * value — the classic ladder stays as the type's documentation.
 */
export type Effort = string;
