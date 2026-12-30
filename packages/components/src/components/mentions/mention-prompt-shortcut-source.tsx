import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { compareSlashMatchRanks, rankSlashMatch } from '@/lib/command-slash-search';
import {
  resolveShortcutAvailability,
  type ShortcutAvailability,
} from '@lody/shared/prompt-shortcuts/model';
import type { PromptShortcutIndexEntry } from '@lody/shared/prompt-shortcuts/catalog';
import type { AgentRoleMentionItem } from './mention-agent-role-source';
import type { MentionCandidate, MentionCategorySources } from './mention-registry';
import { hasSkillMentionTarget, type SkillMentionItem } from './mention-skill-source';

export type ShortcutMentionContext = Parameters<typeof resolveShortcutAvailability>[0]['context'];
export type ShortcutDependencyResolver = Parameters<
  typeof resolveShortcutAvailability
>[0]['resolveDependency'];
export const unverifiedShortcutDependency: ShortcutDependencyResolver = () => ({
  kind: 'unknown',
  reason: 'dependencies_unverified',
});

export type ShortcutDependencyContext = {
  enableFileMentions: boolean;
  enableIssueMentions: boolean;
  issuePrUnavailable?: boolean;
  enableSkillMentions: boolean;
  skillStateStatus?: string;
  skillItems?: readonly SkillMentionItem[];
  allowedSkillDirs?: ReadonlySet<string> | null;
  agentRoleItems: readonly AgentRoleMentionItem[];
  /** Defaults to true so callers without a workspace catalog treat missing Roles as unavailable. */
  agentRolesSynced?: boolean;
};

/**
 * Resolves live dependency availability for a composer. Scope compatibility for
 * files, skills, issues and PRs is already verified by `resolveShortcutAvailability`;
 * lazy sources (files, issues/PRs) are not forced to load here, and a skills
 * catalog still preloading is assumed available.
 */
export function createShortcutDependencyResolver(
  context: ShortcutDependencyContext
): ShortcutDependencyResolver {
  const agentRolesByValue = new Map(context.agentRoleItems.map((item) => [item.value, item]));
  const agentRolesSynced = context.agentRolesSynced ?? true;
  return (target) => {
    switch (target.kind) {
      case 'file':
        return context.enableFileMentions
          ? { kind: 'available' }
          : { kind: 'unavailable', reason: 'dependency_missing' };
      case 'issue':
      case 'pull_request':
        if (context.enableIssueMentions) return { kind: 'available' };
        return {
          kind: 'unavailable',
          reason: context.issuePrUnavailable ? 'permission_denied' : 'dependency_missing',
        };
      case 'skill':
        if (!context.enableSkillMentions) {
          return { kind: 'unavailable', reason: 'dependency_missing' };
        }
        if (context.skillStateStatus === 'ready' && context.skillItems) {
          return hasSkillMentionTarget(context.skillItems, context.allowedSkillDirs ?? null, target)
            ? { kind: 'available' }
            : { kind: 'unavailable', reason: 'dependency_missing' };
        }
        return { kind: 'available' };
      case 'agent_role': {
        const item = agentRolesByValue.get(target.agentRoleId);
        if (!item) {
          return agentRolesSynced
            ? { kind: 'unavailable', reason: 'dependency_missing' }
            : { kind: 'unknown', reason: 'context_loading' };
        }
        if (item.availability.kind === 'available') return { kind: 'available' };
        if (item.availability.kind === 'unknown') {
          return { kind: 'unknown', reason: 'context_loading' };
        }
        if (item.availability.reason === 'machine_offline') {
          return { kind: 'unavailable', reason: 'machine_offline' };
        }
        if (item.availability.reason === 'machine_unknown') {
          return { kind: 'unavailable', reason: 'permission_denied' };
        }
        return { kind: 'unavailable', reason: item.availability.reason };
      }
    }
  };
}

export function shortcutAvailabilityMessage(
  availability: ShortcutAvailability,
  t: TFunction
): string {
  if (availability.kind === 'available') return '';
  if (availability.kind === 'unknown') {
    return availability.reason === 'dependencies_unverified'
      ? t('promptShortcut.unverified', 'Dependencies cannot be verified yet.')
      : t('promptShortcut.checking', 'Checking availability…');
  }
  switch (availability.reason) {
    case 'project_mismatch':
      return t('promptShortcut.projectMismatch', 'Requires a different project.');
    case 'machine_mismatch':
      return t('promptShortcut.machineMismatch', 'Requires a different machine.');
    case 'provider_mismatch':
      return t('promptShortcut.providerMismatch', 'Requires a different agent.');
    case 'machine_offline':
      return t('promptShortcut.machineOffline', 'Required machine is offline.');
    case 'missing_scope':
      return t('promptShortcut.missingScope', 'A reference requires an explicit scope.');
    case 'reference_out_of_scope':
    case 'scope_mismatch':
      return t('promptShortcut.scopeMismatch', 'A reference does not match the saved scope.');
    case 'permission_denied':
      return t('promptShortcut.permissionDenied', 'A required reference is no longer accessible.');
    default:
      return t('promptShortcut.dependencyMissing', 'A required reference is unavailable.');
  }
}

export type PromptShortcutSourceInput = {
  entries: readonly PromptShortcutIndexEntry[];
  context: ShortcutMentionContext | null;
  loading?: boolean;
  resolveDependency?: ShortcutDependencyResolver;
};

/** Index-only discovery. This boundary deliberately has no body loader or runtime. */
export function selectPromptShortcutCandidates(
  input: PromptShortcutSourceInput,
  term: string,
  t: TFunction,
  limit = 50
): MentionCandidate[] {
  const context = input.context;
  if (!context) return [];
  const query = term.trim().toLowerCase();
  return input.entries
    .flatMap((entry): MentionCandidate[] => {
      // Never turn a foreign workspace entry into a diagnostic disclosure.
      if (entry.workspaceId !== context.workspaceId) return [];
      const exact = query !== '' && (entry.slug === query || entry.name.toLowerCase() === query);
      const slashRank = rankSlashMatch(
        { token: entry.slug, name: entry.name, description: entry.description ?? undefined },
        term
      );
      if (!slashRank) return [];
      const availability = input.loading
        ? { kind: 'unknown' as const, reason: 'context_loading' }
        : resolveShortcutAvailability({
            shortcut: entry,
            dependencies: entry.dependencySummary,
            context,
            canRead: true,
            resolveDependency: input.resolveDependency ?? unverifiedShortcutDependency,
          });
      if (availability.kind !== 'available' && !exact) return [];
      return [
        {
          value: `prompt-shortcut:${entry.id}`,
          label: entry.slug,
          insertText: `/${entry.slug}`,
          kind: 'prompt_shortcut',
          icon: 'prompt_shortcut',
          title: `/${entry.slug}`,
          hint: entry.description,
          slashRank,
          disabled: availability.kind !== 'available',
          disabledReason: shortcutAvailabilityMessage(availability, t) || undefined,
        },
      ];
    })
    .sort(
      (a, b) =>
        Number(Boolean(a.disabled)) - Number(Boolean(b.disabled)) ||
        (query ? compareSlashMatchRanks(a.slashRank!, b.slashRank!) : 0) ||
        a.label.localeCompare(b.label)
    )
    .slice(0, limit);
}

export function usePromptShortcutMentionSource(
  input: PromptShortcutSourceInput
): NonNullable<MentionCategorySources['promptShortcut']> {
  const { t } = useTranslation();
  return useMemo(
    () => ({
      enabled: true,
      status: input.loading || !input.context ? 'loading' : 'ready',
      getCandidates: (term, limit) => selectPromptShortcutCandidates(input, term, t, limit),
    }),
    [input, t]
  );
}
