import { z } from 'zod';
import { normalizeRemoteRepoRef, type RemoteRepoRef } from './git-host';
import type { MachineId } from './ids';
import type { LocalProjectId } from './project';
import type { LineChange } from './schema';
import { parsePullRequestUrl } from './pull-request-url';

export type ProjectId = string & { __brand: 'ProjectId' };
export type ProjectMemberId = string & { __brand: 'ProjectMemberId' };
export type ProjectMemberSource =
  | {
      kind: 'github';
      repoFullName: string;
      repoId?: number;
      baseBranch?: string;
      /**
       * A repository Member: the execution machine's own copy (a local project
       * whose GitHub remote is this repository) is used when it has one, and the
       * Member runs on any machine. Without it this is a managed GitHub clone.
       */
      preferLocal?: true;
    }
  | { kind: 'local'; machineId: MachineId; localProjectId: LocalProjectId; baseBranch?: string };
export type ProjectMemberPlacement =
  | { kind: 'root'; dir: string }
  | { kind: 'submodule'; parent: ProjectMemberId; path: string };
export type ProjectMember = {
  id: ProjectMemberId;
  source: ProjectMemberSource;
  placement: ProjectMemberPlacement;
};
export type WorkspaceProject = {
  v: 1;
  id: ProjectId;
  name: string;
  instructions?: string;
  ownerUserId: string;
  createdAtMs: number;
  revision: number;
  members: ProjectMember[];
};
export type SessionProjectMember = {
  /** Owner-daemon receipt; pins credentials and durable branch storage across restore. */
  repositoryCheckout?:
    | { kind: 'github' }
    | { kind: 'local'; machineId: MachineId; localProjectId: LocalProjectId };
  /** Written only by the owner daemon; re-evaluated on ACP startup. */
  access?: 'worktree' | 'additional' | 'link';
  /** Owner-observed GitHub identity, including local members with a GitHub remote. */
  repoFullName?: string;
  /** Owner-observed provider-neutral remote repository identity (GitHub or GitLab). */
  remoteRepo?: RemoteRepoRef;
  o: number;
  src: ProjectMemberSource;
  placement: ProjectMemberPlacement;
  path: string;
  base: string;
  branch?: string;
  dirty?: boolean;
  unpushed?: boolean;
  diff?: LineChange;
};
/** One atomic metadata value. Clients write the creation snapshot only.
 * Afterwards the owning daemon serializes all read-modify-write operations per session.
 * A second writer requires separate member rows; nested records do not merge.
 */
export type SessionProjectRun = {
  id: ProjectId;
  name: string;
  instructions?: string;
  root: string;
  members: Record<ProjectMemberId, SessionProjectMember>;
};

// Portable Git paths: reject Windows aliases as well as POSIX traversal.
export function isSafeProjectPath(value: string): boolean {
  return (
    value.length > 0 &&
    value
      .split('/')
      .every(
        (part) =>
          part.length > 0 &&
          part !== '.' &&
          part !== '..' &&
          !Array.from(part).some((char) => char.charCodeAt(0) < 32) &&
          !/[\\<>:"|?*]/.test(part) &&
          !/[. ]$/.test(part) &&
          !/^(?:\.git|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
      )
  );
}
const pathSchema = z.string().refine(isSafeProjectPath);
const segmentSchema = pathSchema.refine((value) => !value.includes('/'));
export const ProjectIdSchema = z
  .string()
  .uuid()
  .transform((value) => value as ProjectId);
export const ProjectMemberIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/)
  .refine((value) => !['__proto__', 'constructor', 'prototype'].includes(value))
  .transform((value) => value as ProjectMemberId);
export const ProjectMemberSourceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('github'),
    repoFullName: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    repoId: z.number().int().positive().optional(),
    baseBranch: z.string().min(1).optional(),
    preferLocal: z.literal(true).optional(),
  }),
  z.object({
    kind: z.literal('local'),
    machineId: z
      .string()
      .min(1)
      .transform((value) => value as MachineId),
    localProjectId: z
      .string()
      .min(1)
      .transform((value) => value as LocalProjectId),
    baseBranch: z.string().min(1).optional(),
  }),
]);
export const ProjectMemberPlacementSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('root'), dir: segmentSchema }),
  z.object({ kind: z.literal('submodule'), parent: ProjectMemberIdSchema, path: pathSchema }),
]);
export const ProjectMemberSchema = z.object({
  id: ProjectMemberIdSchema,
  source: ProjectMemberSourceSchema,
  placement: ProjectMemberPlacementSchema,
});

/** Resolves the frozen placement forest; rejects missing parents, cycles and overlapping siblings. */
export function resolveProjectMemberPaths(
  members: readonly ProjectMember[]
): Record<ProjectMemberId, string> {
  const byId = new Map(members.map((member) => [member.id, member]));
  if (byId.size !== members.length) throw new Error('Duplicate Project Member ID');
  const paths = Object.create(null) as Record<ProjectMemberId, string>;
  const visiting = new Set<ProjectMemberId>();
  const visit = (id: ProjectMemberId): string => {
    if (paths[id]) return paths[id];
    const member = byId.get(id);
    if (!member || visiting.has(id)) throw new Error('Invalid Project Member parent');
    visiting.add(id);
    const p = member.placement;
    const suffix = p.kind === 'root' ? p.dir : p.path;
    if (!isSafeProjectPath(suffix) || (p.kind === 'root' && suffix.includes('/')))
      throw new Error('Invalid Project Member path');
    const path = p.kind === 'root' ? suffix : `${visit(p.parent)}/${suffix}`;
    visiting.delete(id);
    paths[id] = path;
    return path;
  };
  for (const member of members) visit(member.id);
  for (let i = 0; i < members.length; i++)
    for (let j = i + 1; j < members.length; j++) {
      const a = members[i]!;
      const b = members[j]!;
      const ap = paths[a.id]!.toLowerCase();
      const bp = paths[b.id]!.toLowerCase();
      const ancestor = (parent: ProjectMemberId, child: ProjectMember): boolean => {
        let p = child.placement;
        while (p.kind === 'submodule') {
          if (p.parent === parent) return true;
          p = byId.get(p.parent)!.placement;
        }
        return false;
      };
      if (
        ap === bp ||
        (ap.startsWith(`${bp}/`) && !ancestor(b.id, a)) ||
        (bp.startsWith(`${ap}/`) && !ancestor(a.id, b))
      )
        throw new Error('Overlapping Project Member paths');
    }
  return paths;
}
function validMembers(members: ProjectMember[]): boolean {
  try {
    resolveProjectMemberPaths(members);
    return deduplicateProjectMembers(members).length === members.length;
  } catch {
    return false;
  }
}
export const WorkspaceProjectSchema = z.object({
  v: z.literal(1),
  id: ProjectIdSchema,
  name: z.string().trim().min(1),
  instructions: z.string().optional(),
  ownerUserId: z.string().min(1),
  createdAtMs: z.number().finite().nonnegative(),
  revision: z.number().int().positive(),
  members: z.array(ProjectMemberSchema).min(1).refine(validMembers),
});
export function normalizeWorkspaceProject(value: unknown): WorkspaceProject | undefined {
  const result = WorkspaceProjectSchema.safeParse(value);
  return result.success ? result.data : undefined;
}
export const SessionProjectMemberSchema = z.object({
  repositoryCheckout: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('github') }),
      ProjectMemberSourceSchema.options[1].omit({ baseBranch: true }),
    ])
    .optional(),
  access: z.enum(['worktree', 'additional', 'link']).optional(),
  repoFullName: z
    .string()
    .regex(/^[\w.-]+\/[\w.-]+$/)
    .optional(),
  remoteRepo: z
    .object({
      provider: z.enum(['github', 'gitlab']),
      baseUrl: z.string().min(1),
      repoPath: z.string().min(1),
    })
    .refine((value) => normalizeRemoteRepoRef(value) !== undefined)
    .optional(),
  o: z.number().int().nonnegative(),
  src: ProjectMemberSourceSchema,
  placement: ProjectMemberPlacementSchema,
  path: pathSchema,
  base: z.string().min(1),
  branch: z.string().min(1).optional(),
  dirty: z.boolean().optional(),
  unpushed: z.boolean().optional(),
  diff: z
    .object({
      add: z.number().int().nonnegative(),
      del: z.number().int().nonnegative(),
      files: z.number().int().nonnegative().optional(),
    })
    .optional(),
});
export const SessionProjectRunSchema = z
  .object({
    id: ProjectIdSchema,
    name: z.string().min(1),
    instructions: z.string().optional(),
    root: segmentSchema,
    members: z.record(ProjectMemberIdSchema, SessionProjectMemberSchema),
  })
  .refine((run) => {
    const members = Object.entries(run.members).map(([id, m]) => ({
      id: id as ProjectMemberId,
      source: m.src,
      placement: m.placement,
    }));
    if (members.length < 2 || !validMembers(members)) return false;
    const paths = resolveProjectMemberPaths(members);
    const orders = new Set<number>();
    for (const [id, m] of Object.entries(run.members)) {
      if (paths[id as ProjectMemberId] !== m.path || orders.has(m.o)) return false;
      orders.add(m.o);
    }
    return /^project-[a-z0-9-]+-/.test(run.root) && run.root.endsWith(`-${run.id}`);
  });
export function getProjectRunRoot(project: Pick<WorkspaceProject, 'id' | 'name'>): string {
  const slug =
    project.name
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'project';
  return `project-${slug}-${project.id}`;
}

export type ProjectRepositoryIdentity = { repoFullName: string; repoId?: number };
export type ResolveLocalProjectRepository = (
  source: Extract<ProjectMemberSource, { kind: 'local' }>
) => ProjectRepositoryIdentity | undefined;
/** Local identity resolution is supplied by the owning machine; no host paths enter synced data. */
export function deduplicateProjectMembers(
  members: readonly ProjectMember[],
  resolveLocal?: ResolveLocalProjectRepository
): ProjectMember[] {
  const identities = members.map((m) =>
    m.source.kind === 'github' ? m.source : resolveLocal?.(m.source)
  );
  const knownIds = new Map<string, Set<number>>();
  for (const repo of identities)
    if (repo?.repoId !== undefined) {
      const name = repo.repoFullName.toLowerCase();
      const ids = knownIds.get(name) ?? new Set<number>();
      ids.add(repo.repoId);
      knownIds.set(name, ids);
    }
  const seen = new Set<string>();
  return members.filter((m, i) => {
    const repo = identities[i];
    const name = repo?.repoFullName.toLowerCase();
    const ids = name ? knownIds.get(name) : undefined;
    const repoId = repo?.repoId ?? (ids?.size === 1 ? [...ids][0] : undefined);
    const key = repo
      ? repoId !== undefined
        ? `github-id:${repoId}`
        : `github:${name}`
      : m.source.kind === 'local'
        ? JSON.stringify(['local', m.source.machineId, m.source.localProjectId])
        : '';
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
/** Last valid PR per repository, retaining the input order of those last occurrences. */
export function getCurrentPullRequestsByRepository<T extends { url: string }>(
  prs: readonly T[]
): T[] {
  const current = new Map<string, T>();
  for (const pr of prs) {
    const parsed = parsePullRequestUrl(pr.url);
    if (!parsed) continue;
    const repo = `${parsed.baseUrl.toLowerCase()}|${parsed.repoFullName.toLowerCase()}`;
    current.delete(repo);
    current.set(repo, pr);
  }
  return [...current.values()];
}

/** Remove a deselected member and all its descendants, preserving definition order. */
export function selectProjectMembers(
  members: readonly ProjectMember[],
  selectedMemberIds: Iterable<ProjectMemberId>
): ProjectMember[] {
  resolveProjectMemberPaths(members);
  const selected = new Set(selectedMemberIds);
  const byId = new Map(members.map((member) => [member.id, member]));
  for (const id of selected) if (!byId.has(id)) throw new Error('Unknown project group member');
  const included = (member: ProjectMember): boolean =>
    selected.has(member.id) &&
    (member.placement.kind === 'root' || included(byId.get(member.placement.parent)!));
  return members.filter(included);
}

export const PROJECT_SUBMODULE_BASE = 'gitlink';
/** Undefined means use the existing single-repository flow (or disable Create for zero members). */
export function buildSessionProjectRun(
  project: WorkspaceProject,
  selectedMemberIds: Iterable<ProjectMemberId>
): SessionProjectRun | undefined {
  const frozen = WorkspaceProjectSchema.parse(project);
  const members = selectProjectMembers(frozen.members, selectedMemberIds);
  if (members.length < 2) return undefined;
  const paths = resolveProjectMemberPaths(members);
  return SessionProjectRunSchema.parse({
    id: frozen.id,
    name: frozen.name,
    instructions: frozen.instructions,
    root: getProjectRunRoot(frozen),
    members: Object.fromEntries(
      members.map((member, o) => [
        member.id,
        {
          o,
          src: member.source,
          placement: member.placement,
          path: paths[member.id],
          base:
            member.placement.kind === 'submodule'
              ? PROJECT_SUBMODULE_BASE
              : (member.source.baseBranch ?? 'HEAD'),
        },
      ])
    ),
  });
}

/** Git remote spellings, including .gitmodules URLs relative to a GitHub parent remote. */
export function getProjectRepositoryFullName(
  url: string,
  parentRepoFullName?: string
): string | undefined {
  let value = url.trim();
  if (/^\.\.?\//.test(value)) {
    if (!parentRepoFullName || !/^[\w.-]+\/[\w.-]+$/.test(parentRepoFullName)) return undefined;
    value = new URL(value, `https://github.com/${parentRepoFullName}/`).href;
  }
  const match =
    /^(?:https?:\/\/github\.com\/|ssh:\/\/(?:git@)?github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+)\/?$/i.exec(
      value
    );
  if (!match) return undefined;
  const owner = match[1]!;
  const repo = match[2]!.replace(/\.git$/i, '');
  if (!repo || [owner, repo].some((part) => part === '.' || part === '..')) return undefined;
  return `${owner}/${repo}`;
}

export function projectRepositoryUrlIdentity(url: string): string {
  const name = getProjectRepositoryFullName(url);
  return name ? `github:${name.toLowerCase()}` : url.replace(/\/$/, '');
}

/** Ambiguous/unknown identities do not establish a submodule relationship. */
export function matchProjectSubmoduleMember(
  submodule: { url: string; repoFullName?: string },
  members: readonly ProjectMember[],
  resolveLocal?: ResolveLocalProjectRepository,
  parentRepoFullName?: string
): ProjectMember | undefined {
  const name =
    submodule.repoFullName ?? getProjectRepositoryFullName(submodule.url, parentRepoFullName);
  if (!name) return undefined;
  const matches = members.filter((member) => {
    const identity =
      member.source.kind === 'github' ? member.source : resolveLocal?.(member.source);
    return identity?.repoFullName.toLowerCase() === name.toLowerCase();
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export const ProjectLocalMemberProbeSchema = z
  .object({
    // Older probes accepted Git repositories only.
    isGit: z.boolean().default(true),
    repoFullName: z
      .string()
      .regex(/^[\w.-]+\/[\w.-]+$/)
      .optional(),
    submodules: z.array(
      z
        .object({
          path: pathSchema,
          /** Empty when a machine-local URL was redacted; absolute host paths never cross RPC. */
          url: z.string(),
          repoFullName: z
            .string()
            .regex(/^[\w.-]+\/[\w.-]+$/)
            .optional(),
        })
        .strict()
    ),
  })
  .strict();
export type ProjectLocalMemberProbe = z.infer<typeof ProjectLocalMemberProbeSchema>;

/**
 * The one machine a Project group must run on, from its machine-bound Members
 * (local sources). `null` when it has none and may run anywhere; `conflict`
 * when they are on different machines, which the editor never saves.
 */
export function getProjectBoundMachineId(
  members: readonly Pick<ProjectMember, 'source'>[]
): MachineId | null | 'conflict' {
  let machineId: MachineId | null = null;
  for (const { source } of members) {
    if (source.kind !== 'local') continue;
    if (machineId !== null && machineId !== source.machineId) return 'conflict';
    machineId = source.machineId;
  }
  return machineId;
}

/**
 * The local project a repository Member uses on one machine: among that
 * machine's projects publishing this GitHub remote, the most recently opened.
 * Clients use it to preview availability; the daemon re-observes the remote.
 */
export function pickProjectRepositoryLocalCopy<
  T extends {
    id: LocalProjectId;
    githubRepoFullName?: string;
    lastOpenedAtMs?: number;
    createdAtMs: number;
  },
>(repoFullName: string, projects: Iterable<T>): T | undefined {
  const name = repoFullName.toLowerCase();
  let best: T | undefined;
  for (const project of projects) {
    if (project.githubRepoFullName?.toLowerCase() !== name) continue;
    const rank = project.lastOpenedAtMs ?? project.createdAtMs;
    const bestRank = best ? (best.lastOpenedAtMs ?? best.createdAtMs) : -Infinity;
    if (!best || rank > bestRank || (rank === bestRank && project.id < best.id)) best = project;
  }
  return best;
}

/**
 * Where a Project group's preparation is, carried as the `detail` of the
 * `initializing` / `git-clone` presence phase so clients can say it in their
 * own language. Presence is a liveness channel: the daemon publishes this at
 * lifecycle steps only (start, each member done, submodules, each setup
 * script), never per Git output line, and every field is bounded.
 */
export type ProjectPreparationProgress =
  | { step: 'resolve' }
  | { step: 'member'; done: number; total: number; path: string }
  | { step: 'submodules' }
  | { step: 'setup'; path: string };

const PROJECT_PREPARATION_PREFIX = 'lody-project-prep:';
const PROJECT_PREPARATION_PATH_MAX = 160;
const ProjectPreparationProgressSchema = z.discriminatedUnion('step', [
  z.object({ step: z.literal('resolve') }),
  z.object({
    step: z.literal('member'),
    done: z.number().int().nonnegative(),
    total: z.number().int().positive(),
    path: z.string().max(PROJECT_PREPARATION_PATH_MAX),
  }),
  z.object({ step: z.literal('submodules') }),
  z.object({ step: z.literal('setup'), path: z.string().max(PROJECT_PREPARATION_PATH_MAX) }),
]);

export function encodeProjectPreparationProgress(progress: ProjectPreparationProgress): string {
  const bounded =
    'path' in progress
      ? { ...progress, path: progress.path.slice(0, PROJECT_PREPARATION_PATH_MAX) }
      : progress;
  return `${PROJECT_PREPARATION_PREFIX}${JSON.stringify(bounded)}`;
}

/** `undefined` for any other detail, including plain text from older daemons. */
export function decodeProjectPreparationProgress(
  detail: string | undefined
): ProjectPreparationProgress | undefined {
  if (!detail?.startsWith(PROJECT_PREPARATION_PREFIX)) return undefined;
  try {
    const parsed = ProjectPreparationProgressSchema.safeParse(
      JSON.parse(detail.slice(PROJECT_PREPARATION_PREFIX.length))
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
