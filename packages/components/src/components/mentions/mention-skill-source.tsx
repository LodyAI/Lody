import * as React from 'react';
import { useAtomValue } from 'jotai';
import {
  CODEX_USER_SKILL_DIR,
  MAGPIE_CODEX_SKILLS,
  compareProjectSkillScope,
  getRegisteredGlobalSkillDirs,
  getRegisteredSkillDirs,
  getRegisteredSystemSkillDirs,
  isRegisteredSkillAgentType,
  type AgentAccountKind,
  type AgentConfigCliType,
  type ProjectSkill,
  type ProjectSkillGroup,
  type ProjectSkillScope,
  type TextRewrite,
} from '@lody/shared';
import type { PreparedMention } from '@/ui/mention/index';
import { currentWorkspaceIdAtom } from '@/atoms';
import {
  useProjectSkills,
  type ProjectSkillsSource,
  type ProjectSkillsStatus,
} from '@/hooks/use-project-skills';
import type { MentionProjectSource } from '@/components/mentions/mention-project-file-source';
import {
  useMentionHydration,
  type HydratedMentions,
} from '@/components/mentions/mention-hydration';

/**
 * Skill mentions, reachable directly through `$` / `￥` / `¥` and through the `@` category
 * menu (phase 2 of docs/project-skills.md).
 *
 * Reuses the same discovery/SWR core as the Skills display tab via
 * `useProjectSkills`: the mention reads the CURRENT session project's skills
 * (local project root + that machine user's global skills over machine RPC, or
 * GitHub default branch over the API) and inserts a `$<token>` reference into
 * the composer text.
 *
 * What is typed: selecting a candidate inserts the literal text `$<token>` into
 * the composer (same model as `@file` / `#123`). Before send, known `$<token>`
 * references expand to `use /<token> [Skill Path](...)` so the agent receives
 * the provider-filtered skill path while the composer stays compact.
 */
export const SKILL_MENTION_TRIGGER = '$';
export const SKILL_MENTION_TRIGGER_ALIASES: readonly string[] = ['￥', '¥'];
const SKILL_MENTION_PROMPT_PREFIX = '/';
/** Label of the expanded `[Skill Path](...)` markdown link. The writer and the
   already-expanded detector both derive from this so they cannot drift. */
const SKILL_MENTION_PATH_LABEL = 'Skill Path';
const SKILL_MENTION_PATH_ANNOTATION_RE = new RegExp(`^\\s*\\[${SKILL_MENTION_PATH_LABEL}\\]\\(`);
export type SkillMentionAgent = {
  cliType: AgentConfigCliType;
  agentType: string;
  machineId?: string;
  magpieGatewayUrl?: string;
  accountKind?: AgentAccountKind;
};

export type SkillMentionItem = {
  /** The whitespace-free text inserted after `$`. */
  token: string;
  /** The skills directory this candidate came from (used to filter by the
     selected ACP provider's directories). */
  dir: string;
  scope: ProjectSkillScope;
  skill: ProjectSkill;
};

/**
 * The token inserted after `$`. Must be whitespace-free so the primitive's
 * trigger detection and the hydrator can scan `$<token>` up to the next space.
 * Prefers the frontmatter `name`; falls back to the skill directory basename
 * (always a path segment) when the name contains whitespace.
 */
export function getSkillMentionToken(skill: Pick<ProjectSkill, 'name' | 'relativePath'>): string {
  const name = skill.name.trim();
  if (name && /^\S+$/.test(name)) {
    return name;
  }
  const dir = skill.relativePath.replace(/\/SKILL\.md$/i, '');
  const base = dir.split('/').filter(Boolean).pop();
  return (base ?? name).replace(/\s+/g, '-');
}

export function buildSkillMentionItems(
  groups: ReadonlyArray<{
    scope: ProjectSkillScope;
    dir: string;
    sourceKind?: ProjectSkillGroup['sourceKind'];
    skills: readonly ProjectSkill[];
  }>
): SkillMentionItem[] {
  // One item per materialized skill (NOT deduped here — duplicates/symlinks are
  // kept so the provider filter and token dedup below run over the full set).
  // Read-only `skills-lock.json` entries are excluded because they are not on
  // disk in a fresh worktree unless Worktree setup installs them.
  const items: SkillMentionItem[] = [];
  for (const group of groups) {
    if (group.sourceKind === 'lockfile') {
      continue;
    }
    for (const skill of group.skills) {
      if (skill.lockfile) {
        continue;
      }
      const token = getSkillMentionToken(skill);
      if (!token) {
        continue;
      }
      items.push({ token, dir: group.dir, scope: group.scope, skill });
    }
  }
  return items.sort((left, right) => {
    if (left.token !== right.token) {
      return left.token.localeCompare(right.token);
    }
    if (left.scope !== right.scope) {
      return compareProjectSkillScope(left.scope, right.scope);
    }
    return left.dir.localeCompare(right.dir);
  });
}

/**
 * Picks the candidates shown in the `$` menu:
 *  1. Provider filter — when an ACP provider is selected, keep only skills from
 *     the directories that provider uses (`allowedDirs`); null = show all.
 *  2. Dedupe by token — the same `$<token>` surfaced from multiple dirs appears
 *     once (the inserted text is identical either way).
 *  3. Term filter + rank — prefix > substring > the skill's own folder.
 */
export function selectSkillMentionCandidates(
  items: readonly SkillMentionItem[],
  term: string,
  allowedDirs: ReadonlySet<string> | null
): SkillMentionItem[] {
  const scoped = allowedDirs
    ? items.filter((item) => isSkillMentionDirAllowed(item.dir, allowedDirs))
    : items;
  const seen = new Set<string>();
  const deduped: SkillMentionItem[] = [];
  for (const item of scoped) {
    if (seen.has(item.token)) {
      continue;
    }
    seen.add(item.token);
    deduped.push(item);
  }

  const query = term.trim().toLowerCase();
  if (!query) {
    return deduped;
  }
  return deduped
    .map((item) => {
      const token = item.token.toLowerCase();
      const name = item.skill.name.toLowerCase();
      const displayName = item.skill.displayName?.toLowerCase();
      const path = getSkillFolderPath(item).toLowerCase();
      let score = -1;
      if (token.startsWith(query) || name.startsWith(query) || displayName?.startsWith(query)) {
        score = 0;
      } else if (token.includes(query) || name.includes(query) || displayName?.includes(query)) {
        score = 1;
      } else if (path.includes(query)) {
        score = 2;
      } else if (item.skill.description?.toLowerCase().includes(query)) {
        score = 3;
      }
      return { item, score };
    })
    .filter((entry) => entry.score >= 0)
    .sort((a, b) => a.score - b.score || a.item.token.localeCompare(b.item.token))
    .map((entry) => entry.item);
}

/**
 * The part of a skill's path that is the skill's own: its folder under the
 * skills directory, without the directory or `SKILL.md`. Matching the whole
 * path matched the directory every skill shares — `sy` hit
 * `~/.codex/skills/.system/…` and `skill` hit every path — so a term that named
 * no skill still returned the whole list.
 */
function getSkillFolderPath(item: SkillMentionItem): string {
  const path = item.skill.relativePath.replace(/\/SKILL\.md$/i, '');
  const dir = item.dir.replace(/\/+$/, '');
  if (dir && path.startsWith(`${dir}/`)) return path.slice(dir.length + 1);
  return path.split('/').filter(Boolean).pop() ?? path;
}

function isSkillMentionDirAllowed(dir: string, allowedDirs: ReadonlySet<string>): boolean {
  if (allowedDirs.has(dir)) {
    return true;
  }
  for (const allowedDir of allowedDirs) {
    // The Codex root and gateway-specific entries have different owners.
    if (allowedDir !== CODEX_USER_SKILL_DIR && dir.startsWith(`${allowedDir}/`)) {
      return true;
    }
  }
  return false;
}

export function getAllowedSkillMentionDirs(
  skillAgent: Partial<SkillMentionAgent> | undefined
): ReadonlySet<string> | null {
  if (!skillAgent?.cliType || !skillAgent.agentType) {
    return null;
  }
  // Unregistered types have no known dirs; an empty whitelist would hide every
  // skill, so they get none. A registered one keeps its whitelist when empty.
  if (!isRegisteredSkillAgentType(skillAgent.agentType)) {
    return null;
  }
  const agent = { cliType: skillAgent.cliType, agentType: skillAgent.agentType };
  const isMagpieCodex =
    agent.cliType === 'builtin' &&
    agent.agentType === 'codex' &&
    (Boolean(skillAgent.magpieGatewayUrl) || skillAgent.accountKind === 'gateway');
  return new Set([
    ...(isMagpieCodex ? MAGPIE_CODEX_SKILLS.map((name) => `${CODEX_USER_SKILL_DIR}/${name}`) : []),
    ...getRegisteredSkillDirs([agent]),
    ...getRegisteredGlobalSkillDirs([agent]),
    ...getRegisteredSystemSkillDirs([agent]),
  ]);
}

export function getSkillMentionReferencePath(item: SkillMentionItem): string {
  // Home-scoped skills (global + system) expand to their absolute SKILL.md path;
  // project skills use the project-relative path.
  if (item.scope !== 'project') {
    return item.skill.absolutePath ?? item.skill.relativePath;
  }
  return item.skill.relativePath;
}

export function hasSkillMentionTarget(
  items: readonly SkillMentionItem[],
  allowedDirs: ReadonlySet<string> | null,
  target: { source: ProjectSkillScope; path: string }
): boolean {
  return items.some(
    (item) =>
      item.scope === target.source &&
      getSkillMentionReferencePath(item) === target.path &&
      (!allowedDirs || isSkillMentionDirAllowed(item.dir, allowedDirs))
  );
}

function formatSkillPathMarkdownDestination(path: string): string {
  return path.replace(/\\/g, '\\\\').replace(/\)/g, '\\)');
}

/** Stable-target form, shared by ordinary skill mentions and frozen Shortcut semantics. */
export function formatSkillMentionPrompt(token: string, path: string): string {
  return `use ${SKILL_MENTION_PROMPT_PREFIX}${token} [${SKILL_MENTION_PATH_LABEL}](${formatSkillPathMarkdownDestination(path)})`;
}

function buildSkillMentionPathByToken(
  items: readonly SkillMentionItem[],
  allowedDirs: ReadonlySet<string> | null
): Map<string, string> {
  const pathByToken = new Map<string, string>();
  for (const item of selectSkillMentionCandidates(items, '', allowedDirs)) {
    pathByToken.set(item.token, getSkillMentionReferencePath(item));
  }
  return pathByToken;
}

/** Only undo an expansion the destination picker would send back unchanged. */
export function preparePastedSkillMentions(
  text: string,
  items: readonly SkillMentionItem[],
  allowedDirs: ReadonlySet<string> | null,
  followingText: string
): PreparedMention | null {
  if (!text.includes('use /') || items.length === 0) return null;

  const pathByToken = buildSkillMentionPathByToken(items, allowedDirs);
  const combined = text + followingText;
  const mentions: PreparedMention['mentions'] = [];
  let output = '';
  let cursor = 0;
  for (const match of text.matchAll(/(^|\s)use \/(\S+) /gu)) {
    const [, space, token] = match;
    const offset = match.index + space.length;
    const path = pathByToken.get(token);
    if (!path || offset < cursor) continue;

    // Compare the writer's exact spelling, including escaped path characters.
    const expanded = formatSkillMentionPrompt(token, path);
    if (!text.startsWith(expanded, offset)) continue;
    const end = offset + expanded.length;
    const tail = combined.slice(end);
    // A joined word or an existing path annotation would suppress re-expansion.
    if (tail && (!/^[ \t\n]/u.test(tail) || SKILL_MENTION_PATH_ANNOTATION_RE.test(tail))) continue;

    output += text.slice(cursor, offset);
    const start = output.length;
    output += SKILL_MENTION_TRIGGER + token;
    mentions.push({ kind: 'skill', value: token, start, end: output.length });
    cursor = end;
  }
  return mentions.length ? { text: output + text.slice(cursor), mentions } : null;
}

/** Walk every `$<token>` span in `text` (whitespace-free, the shared skill
   mention trigger rule). `visit` returns `true` once it has consumed the token
   so scanning resumes after it, or `false` to advance a single char (so a
   nested `$` inside an unmatched run can still be found). */
function forEachSkillMentionSpan(
  text: string,
  visit: (span: { token: string; start: number; tokenEnd: number }) => boolean
): void {
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== SKILL_MENTION_TRIGGER) {
      continue;
    }
    let tokenEnd = index + SKILL_MENTION_TRIGGER.length;
    while (tokenEnd < text.length) {
      const ch = text[tokenEnd];
      if (!ch || ch === ' ' || ch === '\n' || ch === '\t') {
        break;
      }
      tokenEnd += 1;
    }
    const token = text.slice(index + SKILL_MENTION_TRIGGER.length, tokenEnd);
    if (visit({ token, start: index, tokenEnd })) {
      index = tokenEnd - 1;
    }
  }
}

/**
 * The `$token` -> skill-instruction rewrites this text implies.
 *
 * Separate from applying them because the caller needs both halves: the agent
 * gets the instruction, and the transcript gets a span saying that region was
 * once `$token`. Rewrites are described against `text` and applied in one pass
 * with everything else — see `applyTextRewrites`.
 */
export function buildSkillMentionRewrites(
  text: string,
  items: readonly SkillMentionItem[],
  allowedDirs: ReadonlySet<string> | null
): TextRewrite[] {
  if (!text.includes(SKILL_MENTION_TRIGGER) || items.length === 0) {
    return [];
  }

  const pathByToken = buildSkillMentionPathByToken(items, allowedDirs);
  if (pathByToken.size === 0) {
    return [];
  }

  const rewrites: TextRewrite[] = [];
  forEachSkillMentionSpan(text, ({ token, start, tokenEnd }) => {
    const path = token ? pathByToken.get(token) : undefined;
    if (!path) {
      return false;
    }
    // Already expanded (idempotent re-send) — consume the token, rewrite nothing.
    if (SKILL_MENTION_PATH_ANNOTATION_RE.test(text.slice(tokenEnd))) {
      return true;
    }
    rewrites.push({
      start,
      end: tokenEnd,
      replacement: formatSkillMentionPrompt(token, path),
      span: { kind: 'skill', label: `${SKILL_MENTION_TRIGGER}${token}`, target: token },
    });
    return true;
  });

  return rewrites;
}

export function hasProjectSkillSource(source: MentionProjectSource | undefined): boolean {
  if (source?.kind === 'local') {
    return Boolean(source.localProjectId && source.workspaceId && source.machineId);
  }
  if (source?.kind === 'github') {
    return Boolean(source.repoFullName);
  }
  if (source?.kind === 'provider') {
    if (source.localProject) {
      return Boolean(
        source.localProject.localProjectId &&
        source.localProject.workspaceId &&
        source.localProject.machineId
      );
    }
    return Boolean(source.githubRepoFullName);
  }
  return false;
}

/** The skill rewrites for a given text, bound to the current project's skills. */
export function useSkillMentionRewrites(
  source: MentionProjectSource | undefined,
  skillAgent: SkillMentionAgent | undefined
): (text: string) => TextRewrite[] {
  const enableSkillMentions = hasProjectSkillSource(source) || Boolean(skillAgent?.machineId);
  // Preload alongside the composer so before-send expansion reads the shared
  // catalog instead of starting a second fetch once the draft contains `$`.
  const { skillItems } = useMentionProjectSkills(source, enableSkillMentions, skillAgent);
  const allowedDirs = React.useMemo(() => getAllowedSkillMentionDirs(skillAgent), [skillAgent]);

  return React.useCallback(
    (text: string) => buildSkillMentionRewrites(text, skillItems, allowedDirs),
    [allowedDirs, skillItems]
  );
}

export function hydrateSkillMentionsFromText(
  text: string,
  knownTokens: ReadonlySet<string>
): HydratedMentions {
  const mentions: HydratedMentions['mentions'] = [];
  const values = new Set<string>();
  forEachSkillMentionSpan(text, ({ token, start, tokenEnd }) => {
    if (!token || !knownTokens.has(token)) {
      return false;
    }
    mentions.push({ value: token, start, end: tokenEnd, kind: 'skill' });
    values.add(token);
    return true;
  });
  return { mentions, values: Array.from(values) };
}

/** Collapse the project + global SWR states into the single status/error the
   skill menu renders. `idle` (a disabled source — e.g. global skipped for a
   local chat, or project skipped for a plain-agent chat) is ignored so the
   menu reflects whichever scopes are actually fetching. */
export function mergeMentionSkillState(
  states: ReadonlyArray<{ status: ProjectSkillsStatus; error?: string }>
): { status: ProjectSkillsStatus; error?: string } {
  const active = states.filter((state) => state.status !== 'idle');
  if (active.length === 0) {
    return { status: 'idle' };
  }
  if (active.some((state) => state.status === 'loading')) {
    return { status: 'loading' };
  }
  if (active.some((state) => state.status === 'refreshing')) {
    return { status: 'refreshing' };
  }
  // A successful empty scope must not hide another scope's failure. The menu
  // decides below whether discovered items are sufficient to remain usable;
  // with zero items this error becomes an actionable message instead of the
  // misleading "No results" state.
  if (active.some((state) => state.status === 'error')) {
    return { status: 'error', error: active.find((state) => state.error)?.error };
  }
  return { status: 'ready' };
}

/**
 * Resolves the current chat's skills for the mention.
 *
 * - Project scope: the local project root (machine RPC) or the GitHub default
 *   branch (API), from the mention `source`.
 * - Global scope: the skills of the machine the chat runs on (`globalMachineId`,
 *   e.g. `session.machineId` / the selected agent's machine). Surfaced for ALL
 *   chat kinds so a GitHub-project or plain-agent chat still offers the machine's
 *   global skills — not just local-project chats. For a `local` source we skip
 *   the separate global fetch because its own scan already includes that
 *   machine's globals (avoids double-listing).
 *
 * Preloads whenever `enabled` and a source are available: the composer starts
 * the scan when it mounts, before the user opens the skill menu. `useProjectSkills`
 * shares one in-flight load per cache key and seeds from its memory cache, so
 * the mention, rewrite, and settings consumers do not each scan.
 */
export function useMentionProjectSkills(
  source: MentionProjectSource | undefined,
  enabled: boolean,
  skillAgent?: SkillMentionAgent
) {
  const globalMachineId = skillAgent?.machineId;
  const gateway =
    skillAgent?.cliType === 'builtin' && skillAgent.agentType === 'codex'
      ? skillAgent.magpieGatewayUrl
      : undefined;
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const localProject =
    source?.kind === 'local'
      ? source
      : source?.kind === 'provider'
        ? source.localProject
        : undefined;
  const localWorkspaceId = localProject?.workspaceId;
  const machineId = localProject?.machineId;
  const localProjectId = localProject?.localProjectId;
  const repoFullName =
    source?.kind === 'github'
      ? source.repoFullName
      : source?.kind === 'provider' && !source.localProject
        ? source.githubRepoFullName
        : undefined;

  const skillsSource = React.useMemo<ProjectSkillsSource | null>(() => {
    if (!enabled) {
      return null;
    }
    if (localProject) {
      if (!localWorkspaceId || !machineId || !localProjectId) {
        return null;
      }
      return { kind: 'local', workspaceId: localWorkspaceId, machineId, localProjectId };
    }
    if (!repoFullName || !workspaceId) {
      return null;
    }
    return { kind: 'github', workspaceId, repoFullName };
  }, [
    enabled,
    localProject,
    localWorkspaceId,
    machineId,
    localProjectId,
    repoFullName,
    workspaceId,
  ]);

  const globalSkillsSource = React.useMemo<ProjectSkillsSource | null>(() => {
    if (!enabled) {
      return null;
    }
    // A local source's own scan already lists its machine's global skills.
    if (localProject && (!gateway || machineId === globalMachineId)) {
      return null;
    }
    const normalizedMachineId = globalMachineId?.trim();
    if (!normalizedMachineId || !workspaceId) {
      return null;
    }
    return { kind: 'global', workspaceId, machineId: normalizedMachineId };
  }, [enabled, localProject, machineId, gateway, globalMachineId, workspaceId]);

  const projectSkillState = useProjectSkills(
    skillsSource,
    machineId === globalMachineId ? gateway : undefined
  );
  const globalSkillState = useProjectSkills(globalSkillsSource, gateway);

  const groups = React.useMemo(
    () => [
      ...projectSkillState.groups.filter(
        (group) =>
          group.sourceKind !== 'lockfile' &&
          (!localProject || !globalSkillsSource || group.scope === 'project')
      ),
      ...globalSkillState.groups.filter((group) => group.sourceKind !== 'lockfile'),
    ],
    [localProject, globalSkillsSource, projectSkillState.groups, globalSkillState.groups]
  );
  const skillState = React.useMemo(
    () => mergeMentionSkillState([projectSkillState, globalSkillState]),
    [projectSkillState, globalSkillState]
  );
  const skillItems = React.useMemo(() => buildSkillMentionItems(groups), [groups]);
  // All tokens (provider-agnostic) so hydration keeps an inserted `$token`
  // highlighted even after switching to a provider that wouldn't offer it.
  const knownSkillTokens = React.useMemo(
    () => new Set(skillItems.map((item) => item.token)),
    [skillItems]
  );
  return { skillState, skillItems, knownSkillTokens };
}

export function SkillMentionHydrator({
  text,
  knownTokens,
  enabled,
}: {
  text: string;
  knownTokens: ReadonlySet<string>;
  enabled: boolean;
}) {
  const hydrate = React.useCallback(
    (value: string) =>
      knownTokens.size === 0 ? null : hydrateSkillMentionsFromText(value, knownTokens),
    [knownTokens]
  );
  useMentionHydration('SkillMentionHydrator', { text, enabled, hydrate });

  return null;
}
