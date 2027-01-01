/* Presentation types and pairing choices. Provider availability comes from Sorbet. */

import { isDerivedSorbetProviderId, sorbetBaseProviderId } from '../settings/sorbet-provider-icon';
import type { Credential, CustomProvider, ProviderAccount } from './store';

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

export interface DerivedProviderAccount extends ProviderAccount {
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
  overriddenIds: string[] = [],
  accounts: readonly ProviderAccount[] = []
): Provider[] {
  const explicitAccountIds = new Set(accounts.map((account) => account.id));
  const knownBaseIds = new Set<string>();
  for (const method of methods) {
    if (
      !method.isCustom &&
      !explicitAccountIds.has(method.providerId) &&
      !isDerivedSorbetProviderId(method.providerId)
    ) {
      knownBaseIds.add(method.providerId);
    }
  }
  for (const account of accounts) {
    knownBaseIds.add(account.baseProviderId);
  }
  const isDerivedAccountId = (id: string): boolean =>
    explicitAccountIds.has(id) ||
    (isDerivedSorbetProviderId(id) &&
      (knownBaseIds.size === 0 || knownBaseIds.has(sorbetBaseProviderId(id))));

  const rows = new Map<string, Provider>();
  for (const method of methods) {
    if (method.isCustom || isDerivedAccountId(method.providerId)) continue;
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
    if (isDerivedAccountId(id)) {
      const baseId = sorbetBaseProviderId(id);
      if (!rows.has(baseId) && !custom.has(baseId)) {
        rows.set(baseId, { ...providerAppearance(baseId, baseId), kind: 'token', methods: [] });
      }
      continue;
    }
    if (!rows.has(id) && !custom.has(id)) {
      rows.set(id, { ...providerAppearance(id, id), kind: 'token', methods: [] });
    }
  }
  for (const account of accounts) {
    if (!rows.has(account.baseProviderId) && !custom.has(account.baseProviderId)) {
      rows.set(account.baseProviderId, {
        ...providerAppearance(account.baseProviderId, account.baseProviderId),
        kind: 'token',
        methods: [],
      });
    }
  }
  return [...rows.values()];
}

/**
 * Resolves derived official provider account sub-rows grouped directly beneath `parent`,
 * merging stored `accounts` with any derived `<baseProviderId>--<uuid>` entries seen in
 * `methods`, `connectedIds`, or `overriddenIds` so parallel query settlement never flashes.
 */
export function derivedAccountRows(
  parent: Provider,
  accounts: readonly ProviderAccount[],
  methods: readonly AuthenticationMethod[],
  connectedIds: readonly string[] = [],
  overriddenIds: readonly string[] = []
): DerivedProviderAccount[] {
  const byId = new Map<string, ProviderAccount>();
  for (const account of accounts) {
    if (account.baseProviderId === parent.id) {
      byId.set(account.id, account);
    }
  }
  for (const method of methods) {
    if (
      !method.isCustom &&
      !byId.has(method.providerId) &&
      isDerivedSorbetProviderId(method.providerId) &&
      sorbetBaseProviderId(method.providerId) === parent.id
    ) {
      byId.set(method.providerId, {
        id: method.providerId,
        baseProviderId: parent.id,
        name: method.providerName || method.providerId,
      });
    }
  }
  for (const id of [...connectedIds, ...overriddenIds]) {
    if (!byId.has(id) && isDerivedSorbetProviderId(id) && sorbetBaseProviderId(id) === parent.id) {
      byId.set(id, {
        id,
        baseProviderId: parent.id,
        name: id,
      });
    }
  }

  return [...byId.values()].map((account) => {
    const advertised = methods.filter(
      (method) => !method.isCustom && method.providerId === account.id
    );
    const resolvedMethods: AuthenticationMethod[] =
      advertised.length > 0
        ? advertised
        : parent.methods.map((method) => ({
            ...method,
            id: `sorbet:${account.id}:${method.type}`,
            providerId: account.id,
            providerName: account.name,
          }));
    return {
      ...account,
      mark: parent.mark,
      tint: parent.tint,
      kind: parent.kind,
      methods: resolvedMethods,
    };
  });
}

/** Suggests a collision-free default display label (e.g. `OpenAI Codex · 2`) for a new derived account. */
export function defaultDerivedAccountName(
  parent: Pick<Provider, 'name' | 'id'>,
  existingDerived: readonly Pick<ProviderAccount, 'name'>[]
): string {
  const baseName = parent.name.trim() || parent.id;
  const taken = new Set(existingDerived.map((account) => account.name.trim().toLowerCase()));
  let index = existingDerived.length + 2;
  let candidate = `${baseName} · ${index}`;
  while (taken.has(candidate.toLowerCase())) {
    index += 1;
    candidate = `${baseName} · ${index}`;
  }
  return candidate;
}

/**
 * Applies Lody's provider Terms-of-Service policy to an account slot's available auth methods.
 * `kimi-coding` permits at most 1 connected `oauth` subscription across base + derived instances;
 * API key accounts remain available alongside that subscription.
 */
export function resolveAllowedAccountMethods(args: {
  baseProviderId: string;
  methods: readonly AuthenticationMethod[];
  credentials: Readonly<Record<string, Credential>>;
  accounts: readonly ProviderAccount[];
  targetProviderId?: string;
}): {
  allowedMethods: AuthenticationMethod[];
  kimiOauthBlocked: boolean;
} {
  const { baseProviderId, methods, credentials, accounts, targetProviderId } = args;
  if (baseProviderId !== 'kimi-coding') {
    return { allowedMethods: [...methods], kimiOauthBlocked: false };
  }
  const familyIds = new Set<string>([
    baseProviderId,
    ...accounts
      .filter((account) => account.baseProviderId === baseProviderId)
      .map((account) => account.id),
    ...Object.keys(credentials).filter(
      (id) =>
        id === baseProviderId ||
        (isDerivedSorbetProviderId(id) && sorbetBaseProviderId(id) === baseProviderId)
    ),
  ]);
  let otherSlotHasOauth = false;
  for (const id of familyIds) {
    if (id === targetProviderId) continue;
    if (credentials[id]?.method === 'oauth') {
      otherSlotHasOauth = true;
      break;
    }
  }
  if (!otherSlotHasOauth) {
    return { allowedMethods: [...methods], kimiOauthBlocked: false };
  }
  return {
    allowedMethods: methods.filter((method) => method.type !== 'oauth'),
    kimiOauthBlocked: methods.some((method) => method.type === 'oauth'),
  };
}

/**
 * Connected provider and endpoint display names for Setup Review, including
 * connected derived official provider accounts even when their base slot is disconnected.
 */
export function connectedProviderNames(args: {
  authenticationMethods: AuthenticationMethod[];
  credentials: Readonly<Record<string, Credential>>;
  customs: readonly CustomProvider[];
  accounts?: readonly ProviderAccount[];
  unnamedProviderLabel: string;
  unnamedEndpointLabel: string;
}): string[] {
  const {
    authenticationMethods,
    credentials,
    customs,
    accounts = [],
    unnamedProviderLabel,
    unnamedEndpointLabel,
  } = args;
  const connectedIds = Object.keys(credentials);
  const baseRows = providerRows(
    authenticationMethods,
    connectedIds,
    customs.map((custom) => custom.id),
    [],
    accounts
  );
  const names: string[] = [];
  for (const base of baseRows) {
    if (credentials[base.id]) {
      names.push(base.name.trim() || unnamedProviderLabel);
    }
    for (const derived of derivedAccountRows(
      base,
      accounts,
      authenticationMethods,
      connectedIds,
      []
    )) {
      if (credentials[derived.id]) {
        names.push(derived.name.trim() || unnamedProviderLabel);
      }
    }
  }
  for (const custom of customs) {
    if (credentials[custom.id]) {
      names.push(custom.name.trim() || unnamedEndpointLabel);
    }
  }
  return names;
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
