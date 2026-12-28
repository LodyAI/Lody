/* Presentation types and pairing choices. Provider availability comes from Sorbet. */

export type DeviceKind = 'laptop' | 'desktop' | 'server' | 'cloud';
export type DeviceStatus = 'online' | 'idle' | 'offline';

/**
 * The drawn machine row. `id` is the machine's `MachineId` — the harness
 * store keys selection and setup progress by it. `MachineViewMeta`
 * carries no `arch`, so the drawn "System" fact is the OS label alone.
 */
export interface Device {
  id: string;
  name: string;
  /** True when the underlying machine record has no custom name (`machine.name` is empty). */
  unnamed?: boolean;
  kind: DeviceKind;
  os: string;
  host: string;
  version: string;
  status: DeviceStatus;
}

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

const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

/** Extracts the first full Unicode grapheme cluster so emoji surrogate pairs never split into `""`. */
export function firstGrapheme(value: string, fallback = '?'): string {
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  if (graphemeSegmenter) {
    const first = graphemeSegmenter.segment(trimmed)[Symbol.iterator]().next().value;
    if (first?.segment) return first.segment;
  }
  return Array.from(trimmed)[0] ?? fallback;
}

/** Presentation only: every advertised provider gets a row, including unknown ids. */
export function providerAppearance(id: string, name: string) {
  return { id, name, mark: firstGrapheme(name, '?').toUpperCase(), tint: '#64748b' };
}

export function providerRows(
  methods: AuthenticationMethod[],
  connectedIds: string[] = [],
  customIds: string[] = [],
  overriddenIds: string[] = []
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
  for (const id of [...connectedIds, ...overriddenIds]) {
    if (!rows.has(id) && !custom.has(id)) {
      rows.set(id, { ...providerAppearance(id, id), kind: 'token', methods: [] });
    }
  }
  return [...rows.values()];
}

/**
 * Rows whose two auth methods are really two different backends, so their
 * method names cannot explain the choice. Absent ids keep the method summary.
 */
const PROVIDER_SUBTITLE_KEY: Readonly<Record<string, string | undefined>> = {
  openai: 'harness.providers.subtitle.openai',
  'openai-codex': 'harness.providers.subtitle.openaiCodex',
};

/** The i18n key that describes this row's sign-in choice, when one exists. */
export function providerSubtitleKey(providerId: string): string | undefined {
  return PROVIDER_SUBTITLE_KEY[providerId];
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

export const GUARDED_ACTIONS: { id: string; label: string }[] = [
  { id: 'push', label: 'git push' },
  { id: 'delete', label: 'Delete files' },
  { id: 'install', label: 'Install packages' },
  { id: 'send', label: 'Send messages' },
  { id: 'spend', label: 'Spend money' },
  { id: 'deploy', label: 'Deploy' },
];
