import type { MentionPrepare } from '@/ui/mention/index';
import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { getAgentRoleEmoji, type AcpCommandSummary } from '@lody/shared';
import {
  rankSlashItems,
  rankSlashMatch,
  sortRankedSlashItems,
  type SlashMatchRank,
} from '@/lib/command-slash-search';
import {
  getSuggestions,
  type PathSuggestion,
  type FileSuggestionIndex,
} from './file-search/engine';
export { buildMentionFileIndex } from './file-search/engine';
export type { FileSuggestionIndex } from './file-search/engine';
import {
  getIssuePrSuggestions,
  type ItemSuggestion as IssuePrSuggestion,
} from '@/components/mentions/issue-pr-hash-mention';
import {
  SKILL_MENTION_TRIGGER,
  SKILL_MENTION_TRIGGER_ALIASES,
  selectSkillMentionCandidates,
  type SkillMentionItem,
} from '@/components/mentions/mention-skill-source';
import {
  selectSessionMentionCandidates,
  type SessionMentionItem,
} from '@/components/mentions/mention-session-source';
import {
  selectAgentRoleMentionCandidates,
  type AgentRoleMentionItem,
} from '@/components/mentions/mention-agent-role-source';
import {
  selectBotMentionCandidates,
  type BotMentionItem,
} from '@/components/mentions/mention-bot-source';
import {
  formatAttachmentMentionToken,
  selectAttachmentMentionCandidates,
  type ComposerAttachmentMentionItem,
} from '@/components/mentions/mention-attachment-source';
import { AGENT_ROLE_UNAVAILABLE_REASON_KEYS } from '@/lib/composer-agent-roles';
import type { AgentRoleDetailSubject } from '@/components/sessions/agent-role-detail-pane';
import { parseMentionNamespaceSearch } from '@/ui/mention/mention-trigger';
import type { MentionKind } from '@/ui/mention/index';
import { scoreMentionMatch } from './mention-rank';

/** The shared category-menu trigger. Skills and commands also retain their
 * direct `$` and `/` entry points. */
export const MENTION_TRIGGER = '@';

/** Per-category cap when one query is answered across every category. */
export const AGGREGATE_LIMIT_PER_CATEGORY = 4;
export const SLASH_MENU_LIMIT = 50;

export type MentionCategoryId =
  | 'attachment'
  | 'file'
  | 'issue'
  | 'pr'
  | 'skill'
  | 'command'
  | 'prompt_shortcut'
  | 'session'
  | 'agent_role'
  | 'bot';

export type MentionIcon =
  | 'attachment'
  | 'file'
  | 'dir'
  | 'issue'
  | 'pr'
  | 'skill'
  | 'command'
  | 'prompt_shortcut'
  | 'session'
  | 'agent_role'
  | 'bot';

export type MentionCategoryStatus = 'ready' | 'loading' | 'error' | 'disabled';

/**
 * Side-panel content for a highlighted candidate. Deliberately neutral: the
 * menu renders one pane for every category, so a source describes its detail in
 * plain fields rather than shipping its own component.
 */
export type MentionCandidateDetail = {
  /**
   * The pane's heading. The menu falls back to the row's title, so a pane is
   * never headed by its metadata; a Role's pane carries its own heading.
   */
  title?: string;
  /** Scope, version and the like: quiet facts the pane sets on one line. */
  meta?: string[];
  description?: string;
  rows?: Array<{ label: string; value: string; mono?: boolean }>;
  /**
   * An Agent Role reads through its own pane instead of these fields.
   *
   * A Role is the same object the composer's Role submenu previews, so it gets
   * the same pane; the neutral fields above stay for every candidate whose
   * description IS a title, a badge, and some rows.
   */
  agentRole?: AgentRoleDetailSubject;
};

export type MentionCandidate = {
  /** Payload recorded on the mention range; also the row key. */
  value: string;
  /** Diagnostic rows stay visible but cannot commit by pointer or keyboard. */
  disabled?: boolean;
  disabledReason?: string;
  onPrepare?: MentionPrepare;
  /** What the user can type to match exactly, driving Enter-on-exact-match. */
  label: string;
  /**
   * Literal text written into the composer. Carries its own marker because it
   * replaces everything from the trigger to the caret.
   */
  insertText: string;
  /** Set when selecting the candidate descends a level instead of committing. */
  navigateText?: string;
  kind: MentionKind;
  icon: MentionIcon;
  title: string;
  /**
   * Quiet words on the title's own line, after it: a file's folder, a
   * command's description. The row stays one line; they give way first.
   */
  hint?: string;
  /** Shared relevance for the direct command menu; never used to rank other mention types. */
  slashRank?: SlashMatchRank;
  /** A second line under the title, such as why a Role cannot be picked. */
  subtitle?: string;
  /** A problem the user can fix, not a passing state such as a machine being offline. */
  subtitleTone?: 'warning';
  trailing?: string;
  /**
   * When the thing was last touched, for a row whose recency is what tells two
   * of them apart (sessions). The menu renders it as a compact "2h" against a
   * shared clock, so the registry stays free of `Date.now()`.
   */
  activityAt?: number;
  /** Path an extension-aware icon derives its glyph from. */
  iconPath?: string;
  /**
   * The candidate's OWN mark, rendered instead of `icon`. An Agent Role is
   * picked by its emoji, and showing the category glyph beside it says only
   * what the category header already did.
   */
  iconEmoji?: string;
  /** Optional rounded thumbnail preview for image draft attachments. */
  iconThumbnailUrl?: string;
  /** Rendered in the desktop side panel while this candidate is highlighted. */
  detail?: MentionCandidateDetail;
};

export type MentionCategoryActivation = {
  /**
   * Identifies the backing source. Categories fed by one source share a key, so
   * the menu starts that source's work once however many of them are queried.
   */
  sourceKey: MentionSourceKey;
  activate: () => void;
};

export type MentionCategoryAction = {
  label: string;
  ariaLabel: string;
  onAction: () => void;
};

export type MentionCategoryHeader = {
  ariaLabel: string;
  options: ReadonlyArray<{
    label: string;
    selected: boolean;
    onSelect: () => void;
  }>;
};

export type MentionCategoryEmptyState = {
  message: string;
  action?: MentionCategoryAction;
};

export type MentionCategory = {
  id: MentionCategoryId;
  /** The `<namespace>:` segment of the drill-down prefix. */
  namespace: string;
  /**
   * A trigger character that opens this category directly, bypassing the
   * category list. Skills retain `$` for compatibility and commands retain `/`
   * because a slash command must own the whole prompt.
   */
  directTrigger?: string;
  label: string;
  icon: MentionIcon;
  status: MentionCategoryStatus;
  /** Lazy work this category needs before it can answer. */
  activation?: MentionCategoryActivation;
  /** Rendered instead of rows: an error, or "select a repo first". */
  message?: string;
  /** Rendered above the rows, e.g. the truncated-file-list warning. */
  notice?: string;
  /** Optional second-level chrome supplied by the category, without menu id special-casing. */
  header?: MentionCategoryHeader;
  /** Optional actionable empty state supplied by the category. */
  emptyState?: MentionCategoryEmptyState;
  /** When true, bare `@` pins this in-memory category's top candidates above category rows. */
  pinOnRoot?: boolean;
  /**
   * When true, this category renders a side detail column on desktop and keeps
   * the split-frame width reserved during loading, empty, or filtered-empty states.
   */
  hasDetail?: boolean;
  /**
   * Candidates for a term inside this category. Lazy on purpose: ranking the
   * file index is the expensive one, and a query aimed at another category
   * must not pay for it. `limit` is passed down to the source so the aggregate
   * level, which shows a handful of rows per category, does not build a
   * candidate object for every ranked result it is about to drop.
   */
  getCandidates: (term: string, limit?: number) => MentionCandidate[];
};

export type MentionCandidateGroup = {
  category: MentionCategory;
  candidates: MentionCandidate[];
};

export type MentionPinnedRootGroup = {
  category: MentionCategory;
  candidates: MentionCandidate[];
  hasMore: boolean;
};

export type MentionMenuView =
  /** `@` — first level, nothing typed yet. */
  | {
      level: 'categories';
      categories: MentionCategory[];
      pinnedGroups?: MentionPinnedRootGroup[];
    }
  /** `@foo` — one query answered across every category. */
  | {
      level: 'aggregate';
      term: string;
      /** Categories whose own name matches, offered after ranked results. */
      categories: MentionCategory[];
      groups: MentionCandidateGroup[];
      /** Typed @, / and 、 searches share one ordered list across sources. */
      rankedCandidates?: Array<{ category: MentionCategory; candidate: MentionCandidate }>;
      /** Direct grouped triggers activate only their own sources, even while empty. */
      queriedCategories?: readonly MentionCategory[];
    }
  /** `@issue:foo` — second level, scoped to one category. */
  | {
      level: 'category';
      category: MentionCategory;
      term: string;
      candidates: MentionCandidate[];
    };

function findEnabledFileCategory(
  categories: readonly MentionCategory[]
): MentionCategory | undefined {
  return categories.find((entry) => entry.id === 'file' && entry.status !== 'disabled');
}

/**
 * Resolve the parent step for a slash-containing `@` file query (`@src/a/b` ->
 * `@src/a/` -> `@file:`, and `@file:src/a/b` -> `@src/a/` or `@file:`).
 * Non-file namespaces such as `@issue:ui/mention` return `null`.
 */
export function resolveFilePathNavigateBack(
  categories: readonly MentionCategory[],
  trigger: string,
  search: string
): string | null {
  if (trigger !== MENTION_TRIGGER) return null;
  const fileCategory = findEnabledFileCategory(categories);
  if (!fileCategory) return null;
  const namespaced = parseMentionNamespaceSearch(search);
  if (namespaced !== null && namespaced.namespace !== fileCategory.namespace) return null;
  const pathTerm = namespaced ? namespaced.term : search;
  if (!pathTerm.includes('/')) return null;
  const trimmed = pathTerm.replace(/\/+$/, '');
  const lastSlash = trimmed.lastIndexOf('/');
  return lastSlash > 0
    ? `${trigger}${trimmed.slice(0, lastSlash + 1)}`
    : getCategoryNavigateText(fileCategory);
}

/** The drill-down text that opens a category's second level. */
export function getCategoryNavigateText(category: Pick<MentionCategory, 'namespace'>): string {
  return `${MENTION_TRIGGER}${category.namespace}:`;
}

/** Every candidate the view is currently showing, in display order. */
export function getMentionViewCandidates(view: MentionMenuView | null): MentionCandidate[] {
  if (!view) return [];
  if (view.level === 'categories') {
    return view.pinnedGroups ? view.pinnedGroups.flatMap((group) => group.candidates) : [];
  }
  if (view.level === 'category') return view.candidates;
  if (view.level === 'aggregate') {
    return view.rankedCandidates
      ? view.rankedCandidates.map(({ candidate }) => candidate)
      : view.groups.flatMap((group) => group.candidates);
  }
  return [];
}

/**
 * The lazy sources a view needs, one entry per source. A scoped view touches
 * its one category; an aggregate query asks every category, so it needs them
 * all; the first-level category index queries nothing and so activates nothing.
 */
export function selectMentionViewActivations(
  view: MentionMenuView | null,
  categories: readonly MentionCategory[]
): MentionCategoryActivation[] {
  const queried =
    view?.level === 'category'
      ? [view.category]
      : view?.level === 'aggregate'
        ? (view.queriedCategories ?? categories)
        : [];
  const bySource = new Map<MentionSourceKey, MentionCategoryActivation>();
  for (const category of queried) {
    if (category.status === 'disabled') continue;
    if (category.activation) bySource.set(category.activation.sourceKey, category.activation);
  }
  return [...bySource.values()];
}

function matchesCategoryName(category: MentionCategory, term: string): boolean {
  const query = term.toLowerCase();
  return category.namespace.startsWith(query) || category.label.toLowerCase().includes(query);
}

/**
 * Resolve what the menu should show for the text between the trigger and the
 * caret. Pure over the categories so the two-level contract can be tested
 * without rendering.
 */
export function selectMentionMenuView(
  categories: readonly MentionCategory[],
  search: string,
  options?: { aggregateLimitPerCategory?: number }
): MentionMenuView {
  const namespaced = parseMentionNamespaceSearch(search);
  if (namespaced) {
    const category = categories.find((entry) => entry.namespace === namespaced.namespace);
    if (category) {
      const { term } = namespaced;
      return {
        level: 'category',
        category,
        term,
        candidates: category.status === 'disabled' ? [] : category.getCandidates(term),
      };
    }
  }

  // A slash-delimited query (`@src/components/mentions/` or `@src/foo`) is a
  // file-path drill-down rather than a cross-category search: keep it in the
  // Files level so the back header stays visible and rows drop redundant labels.
  if (search.includes('/')) {
    const fileCategory = findEnabledFileCategory(categories);
    if (fileCategory) {
      return {
        level: 'category',
        category: fileCategory,
        term: search,
        candidates: fileCategory.getCandidates(search),
      };
    }
  }

  if (!search) {
    const pinnedGroups: MentionPinnedRootGroup[] = [];
    const fullyPinnedCategoryIds = new Set<MentionCategoryId>();
    for (const category of categories) {
      if (!category.pinOnRoot || category.status !== 'ready') continue;
      const all = category.getCandidates('');
      if (all.length === 0) continue;
      const candidates = all.slice(0, AGGREGATE_LIMIT_PER_CATEGORY);
      const hasMore = all.length > candidates.length;
      pinnedGroups.push({ category, candidates, hasMore });
      if (!hasMore) fullyPinnedCategoryIds.add(category.id);
    }
    return {
      level: 'categories',
      categories: categories.filter((category) => !fullyPinnedCategoryIds.has(category.id)),
      ...(pinnedGroups.length > 0 ? { pinnedGroups } : {}),
    };
  }

  const limit = options?.aggregateLimitPerCategory ?? AGGREGATE_LIMIT_PER_CATEGORY;
  const groups: MentionCandidateGroup[] = [];
  for (const category of categories) {
    if (category.status === 'disabled') continue;
    // `limit` is passed down so a source can stop early, and enforced here so
    // the cap holds whether or not it did.
    const candidates = category.getCandidates(search, limit).slice(0, limit);
    if (candidates.length > 0 || category.status === 'loading' || category.status === 'error') {
      groups.push({ category, candidates });
    }
  }

  return {
    level: 'aggregate',
    term: search,
    categories: categories.filter((category) => matchesCategoryName(category, search)),
    groups,
    rankedCandidates: groups
      .flatMap(({ category, candidates }) =>
        candidates.map((candidate) => ({
          category,
          candidate,
          score: Math.max(
            ...[candidate.label, candidate.title, candidate.detail?.agentRole?.role.name].map(
              (field) => (field ? (scoreMentionMatch(search, field) ?? 0) : 0)
            )
          ),
        }))
      )
      .sort(
        (left, right) =>
          Number(Boolean(left.candidate.disabled)) - Number(Boolean(right.candidate.disabled)) ||
          Number(right.category.id === 'agent_role') - Number(left.category.id === 'agent_role') ||
          right.score - left.score
      )
      .map(({ category, candidate }) => ({ category, candidate })),
  };
}

export function isCommandMenuTrigger(trigger: string): boolean {
  return trigger === '/' || trigger === '、';
}

/**
 * The view for the active trigger. `@` runs the full two-level contract; a
 * category with a `directTrigger` opens straight into its own level.
 */
export function selectMentionMenuViewForTrigger(
  categories: readonly MentionCategory[],
  trigger: string,
  search: string,
  options?: { aggregateLimitPerCategory?: number }
): MentionMenuView | null {
  if (trigger === MENTION_TRIGGER) {
    return selectMentionMenuView(categories, search, options);
  }
  if (isCommandMenuTrigger(trigger)) {
    const directCategories = categories.filter((category) => category.directTrigger === '/');
    const groups = directCategories.map((category) => ({
      category,
      candidates:
        category.status === 'disabled' ? [] : category.getCandidates(search, SLASH_MENU_LIMIT),
    }));
    const rankedCandidates = search.trim()
      ? sortRankedSlashItems(
          groups.flatMap((group) =>
            group.candidates.flatMap((candidate) => {
              const rank =
                candidate.slashRank ??
                rankSlashMatch({ token: candidate.label, description: candidate.hint }, search);
              return rank
                ? [
                    {
                      category: group.category,
                      candidate,
                      rank,
                      disabled: candidate.disabled,
                      token: candidate.label,
                      id: candidate.value,
                    },
                  ]
                : [];
            })
          ),
          SLASH_MENU_LIMIT
        ).map(({ category, candidate }) => ({ category, candidate }))
      : undefined;
    return {
      level: 'aggregate',
      term: search,
      categories: [],
      queriedCategories: directCategories,
      groups,
      rankedCandidates,
    };
  }
  const canonicalTrigger = SKILL_MENTION_TRIGGER_ALIASES.includes(trigger)
    ? SKILL_MENTION_TRIGGER
    : trigger;
  const direct = categories.find((entry) => entry.directTrigger === canonicalTrigger);
  if (!direct) return null;
  return {
    level: 'category',
    category: direct,
    term: search,
    candidates: direct.status === 'disabled' ? [] : direct.getCandidates(search),
  };
}

/** Cut a ranked list down before it is mapped into candidate objects. */
function applyLimit<T>(ranked: T[], limit: number | undefined): T[] {
  return limit === undefined || ranked.length <= limit ? ranked : ranked.slice(0, limit);
}

/**
 * A path as a row reads it: the name, then the folder it sits in. The name is
 * what a person scans for; the folder tells two same-named files apart.
 */
function splitPathForRow(token: string, isDirectory: boolean): { name: string; folder?: string } {
  const trimmed = token.replace(/\/+$/, '');
  const slash = trimmed.lastIndexOf('/');
  const name = `${trimmed.slice(slash + 1)}${isDirectory ? '/' : ''}`;
  return slash > 0 ? { name, folder: trimmed.slice(0, slash) } : { name };
}

export function toFileCandidate(item: PathSuggestion): MentionCandidate {
  const isDirectory = item.kind === 'dir';
  const { name, folder } = splitPathForRow(item.token, isDirectory);
  return {
    value: item.token,
    label: item.token,
    // Committing a directory drops the trailing slash so the text reads
    // `@src/components`; selecting it descends into `@src/components/`.
    insertText: `${MENTION_TRIGGER}${isDirectory ? item.token.replace(/\/+$/, '') : item.token}`,
    navigateText: isDirectory ? `${MENTION_TRIGGER}${item.token}` : undefined,
    kind: isDirectory ? 'dir' : 'file',
    icon: isDirectory ? 'dir' : 'file',
    title: name,
    hint: folder,
    iconPath: item.path,
  };
}

export function buildFileCandidates(
  index: FileSuggestionIndex | null,
  term: string,
  limit?: number
): MentionCandidate[] {
  if (!index) return [];
  return getSuggestions(index, term, limit).map(toFileCandidate);
}

export function toIssuePrCandidate(item: IssuePrSuggestion): MentionCandidate {
  return {
    value: item.token,
    label: item.label,
    // `#123` keeps its GitHub meaning in the prompt.
    insertText: item.token,
    kind: item.type,
    icon: item.type,
    title: item.title,
    trailing: item.token,
  };
}

/**
 * Issues and PRs share one cache but rank separately, so each category ranks
 * over its own slice — the shared ranking caps its result set, and ranking the
 * merged list first would let one type starve the other. `scoped` is that
 * slice, partitioned once by the caller rather than per keystroke.
 */
export function buildIssuePrCandidates(
  scoped: IssuePrSuggestion[],
  term: string,
  limit?: number
): MentionCandidate[] {
  return applyLimit(getIssuePrSuggestions(scoped, term), limit).map(toIssuePrCandidate);
}

/** i18n'd labels for the skill detail panel, supplied by `useMentionCategories`. */
export type SkillDetailLabels = {
  author: string;
  path: string;
  linksTo: string;
  symlink: string;
  /** Scope badge text, keyed by `SkillMentionItem['scope']`. */
  scope: Record<SkillMentionItem['scope'], string>;
};

export function toSkillCandidate(
  item: SkillMentionItem,
  labels: SkillDetailLabels
): MentionCandidate {
  const { skill } = item;
  const rows: NonNullable<MentionCandidateDetail['rows']> = [];
  if (skill.author) rows.push({ label: labels.author, value: skill.author });
  rows.push({ label: labels.path, value: skill.relativePath, mono: true });
  if (skill.symlinkTarget) {
    rows.push({ label: labels.linksTo, value: skill.symlinkTarget, mono: true });
  }
  return {
    value: item.token,
    label: item.token,
    // Expanded to `use /token [Skill Path](...)` before send.
    insertText: `${SKILL_MENTION_TRIGGER}${item.token}`,
    kind: 'skill',
    icon: 'skill',
    title: skill.displayName ?? item.token,
    detail: {
      title: skill.displayName ?? skill.name,
      meta: [
        labels.scope[item.scope],
        ...(skill.version ? [`v${skill.version}`] : []),
        ...(skill.isSymlink ? [labels.symlink] : []),
      ],
      description: skill.description,
      rows,
    },
  };
}

export function buildSkillCandidates(
  items: readonly SkillMentionItem[],
  term: string,
  allowedDirs: ReadonlySet<string> | null,
  labels: SkillDetailLabels,
  limit?: number
): MentionCandidate[] {
  return applyLimit(selectSkillMentionCandidates(items, term, allowedDirs), limit).map((item) =>
    toSkillCandidate(item, labels)
  );
}

export type SessionDetailLabels = {
  untitled: string;
};

export function toSessionCandidate(
  item: SessionMentionItem,
  labels: SessionDetailLabels
): MentionCandidate {
  return {
    // The range payload is the real id; the text only ever carries the slug.
    value: item.sessionId,
    label: item.slug,
    // No `session:` marker: the slug alone is what the user sees, and the
    // committed range is what carries the id to the before-send rewrite.
    insertText: `${MENTION_TRIGGER}${item.slug}`,
    kind: 'session',
    icon: 'session',
    title: item.title || labels.untitled,
    activityAt: item.activityAt > 0 ? item.activityAt : undefined,
  };
}

export function buildSessionCandidates(
  items: readonly SessionMentionItem[],
  term: string,
  labels: SessionDetailLabels,
  limit?: number
): MentionCandidate[] {
  return selectSessionMentionCandidates(items, term, limit).map((item) =>
    toSessionCandidate(item, labels)
  );
}

/**
 * A Role candidate shows the whole binding it would execute — agent, machine,
 * model, reasoning, permission, instruction — because accepting it authorizes
 * exactly that, and a Role never silently resolves to anything else.
 *
 * That reading is handed to `AgentRoleDetailPane`, the same pane the composer's
 * Role submenu renders, rather than restated as generic rows here: a Role is
 * one object, and describing it twice is how the two descriptions drift. The
 * generic rows had already drifted — they printed the stored ids raw and
 * labelled the permission mode "Reasoning".
 */
export function toAgentRoleCandidate(
  item: AgentRoleMentionItem,
  availabilityText?: string
): MentionCandidate {
  const { role } = item;
  // The emoji REPLACES the category glyph on the row: the category header above
  // already says these are Agent Roles, so a second generic glyph only crowds
  // out the Role's own mark. Every Role has one, defaulted, so rows stay aligned.
  const emoji = getAgentRoleEmoji(role);
  const { availability } = item;
  const needsEdit =
    availability.kind === 'unavailable' &&
    (availability.reason === 'model_unavailable' || availability.reason === 'mode_unavailable');
  return {
    // The range payload is the stable Role id; the text only carries the token
    // derived from the name, which its owner may rename at any time.
    value: item.value,
    label: item.slug,
    insertText: `${MENTION_TRIGGER}${item.slug}`,
    kind: 'agent_role',
    icon: 'agent_role',
    iconEmoji: emoji,
    title: item.label,
    // Who does the work and where: two Roles named alike on two machines are
    // told apart here without opening the pane.
    hint: [item.agentConfig?.name, item.machine?.name].filter(Boolean).join(' · ') || undefined,
    disabled: item.availability.kind !== 'available',
    subtitle: availabilityText,
    ...(needsEdit ? { subtitleTone: 'warning' as const } : {}),
    detail: {
      // No `title` and no meta: the pane heads itself with the Role's own
      // mark and name, and visibility is deliberately absent — every Role the menu
      // lists is one this user may read, so private-vs-workspace changes
      // nothing about accepting it. It is a Settings concern.
      agentRole: {
        role,
        agentConfig: item.agentConfig,
        machine: item.machine,
        // Named here, unlike the composer's list: this menu offers Roles from
        // every machine the user may reach, so which one a Role binds to is
        // part of what accepting it authorizes.
        machineLabel: item.machine?.name,
        availability,
      },
    },
  };
}

export function buildAgentRoleCandidates(
  items: readonly AgentRoleMentionItem[],
  term: string,
  limit?: number,
  availabilityText?: (item: AgentRoleMentionItem) => string | undefined
): MentionCandidate[] {
  return selectAgentRoleMentionCandidates(items, term, limit).map((item) =>
    toAgentRoleCandidate(item, availabilityText?.(item))
  );
}

export function buildBotCandidates(
  items: readonly BotMentionItem[],
  term: string,
  labels: {
    personalAssistantHint: (ownerName: string) => string;
    teamBotHint: (ownerName?: string) => string;
    myBotHint: string;
    requiresApproval: string;
    directChatAvailable: string;
    ownerRowLabel: string;
    botNameRowLabel: string;
  },
  limit?: number
): MentionCandidate[] {
  return selectBotMentionCandidates(items, term, limit).map((item) => {
    const hint = item.isColleaguePrimary
      ? labels.personalAssistantHint(item.ownerName ?? item.label)
      : item.isSharedSpecialist
        ? labels.teamBotHint(item.ownerName)
        : labels.myBotHint;
    const rows: Array<{ label: string; value: string }> = [];
    if (item.ownerName) {
      rows.push({ label: labels.ownerRowLabel, value: item.ownerName });
    }
    if (item.isColleaguePrimary && item.bot.name && item.bot.name !== item.label) {
      rows.push({ label: labels.botNameRowLabel, value: item.bot.name });
    }
    return {
      value: item.value,
      label: item.slug,
      insertText: `${MENTION_TRIGGER}${item.slug}`,
      kind: 'bot',
      icon: 'bot',
      title: item.label,
      hint,
      detail: {
        title: item.label,
        meta: [
          item.isColleaguePrimary
            ? labels.requiresApproval
            : item.isSharedSpecialist
              ? labels.directChatAvailable
              : labels.myBotHint,
        ],
        ...(item.bot.description ? { description: item.bot.description } : {}),
        ...(rows.length > 0 ? { rows } : {}),
      },
    };
  });
}

export function toCommandCandidate(
  command: AcpCommandSummary,
  slashRank?: SlashMatchRank
): MentionCandidate {
  return {
    value: `acp-command:${command.name}`,
    label: command.name,
    // A slash command already owns the whole prompt: its `/` trigger only fires
    // on a slash-only composer, so the trigger span *is* the prompt.
    insertText: `/${command.name}`,
    kind: 'command',
    icon: 'command',
    title: `/${command.name}`,
    hint: command.description,
    slashRank,
  };
}

export function buildCommandCandidates(
  commands: readonly AcpCommandSummary[],
  term: string,
  limit?: number
): MentionCandidate[] {
  return rankSlashItems(
    commands,
    term,
    (command) => ({ token: command.name, description: command.description }),
    limit ?? commands.length
  ).map(({ item, rank }) => toCommandCandidate(item, rank));
}

type SourceState = {
  enabled: boolean;
  status?: MentionCategoryStatus;
  message?: string;
  /** Starts this source's lazy work. Shared by every category it feeds. */
  onActivate?: () => void;
};

/**
 * The fields a category copies verbatim from its source. Spread at every
 * `categories.push` so a new `SourceState` field reaches all of them at once —
 * forgetting one is invisible until that single category misbehaves.
 */
function sourceCategoryFields(sourceKey: MentionSourceKey, source: SourceState) {
  return {
    status: source.status ?? 'ready',
    message: source.message,
    activation:
      source.status !== 'disabled' && source.onActivate
        ? { sourceKey, activate: source.onActivate }
        : undefined,
  };
}

export type MentionCategorySources = {
  attachment?: SourceState & {
    items: readonly ComposerAttachmentMentionItem[];
    referencedIds: ReadonlySet<string>;
    pinOnRoot?: boolean;
  };
  file?: SourceState & {
    getCandidates: MentionCategory['getCandidates'];
    notice?: string;
  };
  issuePr?: SourceState & {
    suggestions: readonly IssuePrSuggestion[];
  };
  skill?: SourceState & {
    items: readonly SkillMentionItem[];
    allowedDirs: ReadonlySet<string> | null;
  };
  command?: SourceState & {
    commands: readonly AcpCommandSummary[];
  };
  promptShortcut?: SourceState & {
    getCandidates: MentionCategory['getCandidates'];
  };
  session?: SourceState & {
    items: readonly SessionMentionItem[];
    header?: MentionCategoryHeader;
    emptyState?: MentionCategoryEmptyState;
  };
  agentRole?: SourceState & {
    items: readonly AgentRoleMentionItem[];
  };
  bot?: SourceState & {
    items: readonly BotMentionItem[];
  };
};

export type MentionSourceKey = keyof MentionCategorySources;

/**
 * The enabled mention categories, in first-level display order. Files lead
 * because selecting a file is by far the most common reason to open the menu.
 */
export function useMentionCategories(sources: MentionCategorySources): MentionCategory[] {
  const { t } = useTranslation();
  const { attachment, file, issuePr, skill, command, promptShortcut, session, agentRole, bot } =
    sources;

  // Partitioned once: the cache holds both types, and re-splitting it inside
  // `getCandidates` would walk the whole list twice on every keystroke.
  const issueSuggestions = React.useMemo(
    () =>
      issuePr?.enabled && issuePr.status !== 'disabled'
        ? issuePr.suggestions.filter((item) => item.type === 'issue')
        : [],
    [issuePr]
  );
  const prSuggestions = React.useMemo(
    () =>
      issuePr?.enabled && issuePr.status !== 'disabled'
        ? issuePr.suggestions.filter((item) => item.type === 'pr')
        : [],
    [issuePr]
  );
  return React.useMemo(() => {
    const categories: MentionCategory[] = [];

    if (attachment?.enabled && attachment.items.length > 0) {
      categories.push({
        id: 'attachment',
        namespace: 'attachment',
        label: t('mention.category.attachment.label', 'Current attachments'),
        icon: 'attachment',
        pinOnRoot: attachment.pinOnRoot,
        ...sourceCategoryFields('attachment', attachment),
        getCandidates: (term, limit) =>
          selectAttachmentMentionCandidates({
            items: attachment.items,
            referencedIds: attachment.referencedIds,
            term,
            limit,
          }).map(({ item }) => ({
            value: item.id,
            label: item.name,
            insertText: formatAttachmentMentionToken(item.name),
            kind: 'attachment',
            icon: item.kind === 'file' ? 'file' : 'attachment',
            iconPath: item.kind === 'file' ? item.name : undefined,
            iconThumbnailUrl: item.kind === 'image' ? item.previewUrl : undefined,
            title: item.name,
            trailing: item.sizeLabel,
          })),
      });
    }

    if (file?.enabled) {
      categories.push({
        id: 'file',
        namespace: 'file',
        label: t('mention.category.file.label', 'Files'),
        icon: 'file',
        ...sourceCategoryFields('file', file),
        notice: file.notice,
        getCandidates: file.getCandidates,
      });
    }

    if (issuePr?.enabled) {
      categories.push({
        id: 'issue',
        namespace: 'issue',
        label: t('mention.category.issue.label', 'Issues'),
        icon: 'issue',
        ...sourceCategoryFields('issuePr', issuePr),
        getCandidates: (term, limit) => buildIssuePrCandidates(issueSuggestions, term, limit),
      });
      categories.push({
        id: 'pr',
        namespace: 'pr',
        label: t('mention.category.pr.label', 'Pull Requests'),
        icon: 'pr',
        ...sourceCategoryFields('issuePr', issuePr),
        getCandidates: (term, limit) => buildIssuePrCandidates(prSuggestions, term, limit),
      });
    }

    if (skill?.enabled) {
      categories.push({
        id: 'skill',
        namespace: 'skill',
        directTrigger: SKILL_MENTION_TRIGGER,
        label: t('mention.category.skill.label', 'Skills'),
        icon: 'skill',
        hasDetail: true,
        ...sourceCategoryFields('skill', skill),
        getCandidates: (term, limit) =>
          buildSkillCandidates(
            skill.items,
            term,
            skill.allowedDirs,
            {
              author: t('workspace.projects.skills.mention.detailAuthor', 'Author'),
              path: t('workspace.projects.skills.mention.detailPath', 'Path'),
              linksTo: t('workspace.projects.skills.mention.detailLinksTo', 'Links to'),
              symlink: t('workspace.projects.skills.mention.detailSymlink', 'symlink'),
              // Same keys as the Skills tab's scope badge — the pane must not
              // fall back to the raw enum value.
              scope: {
                project: t('workspace.projects.skills.scopeProject', 'Project'),
                global: t('workspace.projects.skills.scopeGlobal', 'Global'),
                system: t('workspace.projects.skills.scopeSystem', 'System'),
              },
            },
            limit
          ),
      });
    }

    if (session?.enabled) {
      categories.push({
        id: 'session',
        namespace: 'session',
        label: t('mention.category.session.label', 'Sessions'),
        icon: 'session',
        ...sourceCategoryFields('session', session),
        header: session.header,
        emptyState: session.emptyState,
        getCandidates: (term, limit) =>
          buildSessionCandidates(
            session.items,
            term,
            { untitled: t('mention.session.untitled', 'Untitled session') },
            limit
          ),
      });
    }

    if (agentRole?.enabled) {
      categories.push({
        id: 'agent_role',
        namespace: 'role',
        label: t('mention.category.agentRole.label', 'Agent Roles'),
        icon: 'agent_role',
        hasDetail: true,
        ...sourceCategoryFields('agentRole', agentRole),
        getCandidates: (term, limit) =>
          buildAgentRoleCandidates(agentRole.items, term, limit, (item) => {
            const { availability } = item;
            if (availability.kind === 'available') return undefined;
            if (availability.kind === 'unknown') return t('settings.agentRoles.status.checking');
            const reason = t(AGENT_ROLE_UNAVAILABLE_REASON_KEYS[availability.reason]);
            return t('settings.agentRoles.unavailable.label', { reason });
          }),
      });
    }

    if (bot?.enabled) {
      categories.push({
        id: 'bot',
        namespace: 'bot',
        label: t('mention.category.bot.label', 'Bots'),
        icon: 'bot',
        ...sourceCategoryFields('bot', bot),
        getCandidates: (term, limit) =>
          buildBotCandidates(
            bot.items,
            term,
            {
              personalAssistantHint: (ownerName) =>
                t('mention.bot.personalAssistantHint', '{{name}}’s assistant', {
                  name: ownerName,
                }),
              teamBotHint: (ownerName) =>
                ownerName
                  ? t('mention.bot.teamBotByOwnerHint', 'Team Bot · by {{name}}', {
                      name: ownerName,
                    })
                  : t('mention.bot.teamBotHint', 'Team Bot'),
              myBotHint: t('mention.bot.myBotHint', 'My Bot'),
              requiresApproval: t('mention.bot.requiresApproval', 'Notify or request help'),
              directChatAvailable: t('mention.bot.directChatAvailable', 'Team shared'),
              ownerRowLabel: t('mention.bot.ownerLabel', 'Owner'),
              botNameRowLabel: t('mention.bot.botNameLabel', 'Assistant'),
            },
            limit
          ),
      });
    }

    if (promptShortcut?.enabled) {
      categories.push({
        id: 'prompt_shortcut',
        namespace: 'shortcut',
        directTrigger: '/',
        label: t('mention.category.promptShortcut.label', 'Prompts'),
        icon: 'prompt_shortcut',
        ...sourceCategoryFields('promptShortcut', promptShortcut),
        getCandidates: promptShortcut.getCandidates,
      });
    }

    if (command?.enabled) {
      categories.push({
        id: 'command',
        namespace: 'cmd',
        directTrigger: '/',
        label: t('mention.category.command.label', 'Agent Commands'),
        icon: 'command',
        ...sourceCategoryFields('command', command),
        getCandidates: (term, limit) => buildCommandCandidates(command.commands, term, limit),
      });
    }

    return categories;
  }, [
    attachment,
    agentRole,
    bot,
    command,
    promptShortcut,
    file,
    issuePr,
    issueSuggestions,
    prSuggestions,
    session,
    skill,
    t,
  ]);
}
