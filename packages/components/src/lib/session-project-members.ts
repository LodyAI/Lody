import {
  resolveSessionPullRequestViews,
  type SessionPullRequestLifecycleFields,
  type PrDisplayStatus,
  type ProjectMemberId,
  type RemoteRepoRef,
  type SessionMeta,
  type SessionProjectMember,
  type SessionPullRequestCiState,
  type MachineId,
  type LocalProjectId,
  type LocalProjectMeta,
  type LineChange,
} from '@lody/shared';

/** One repository of a multi-repository conversation, as the Info Bar lists it. */
export type SessionProjectMemberRow = {
  id: ProjectMemberId;
  /** Path under the conversation's main directory, e.g. `api/proto`. */
  path: string;
  /** Registered absolute directory on the owning machine, for in-place members. */
  localRootPath?: string;
  kind: 'github' | 'local';
  isSubmodule: boolean;
  /** Nesting depth in the placement forest; roots are 0. */
  depth: number;
  /**
   * How the member reached the agent. `additional` and `link` are local
   * directories used in place: no branch, no backup, no PR.
   */
  access?: 'worktree' | 'additional' | 'link';
  /** Remote repository (GitHub or GitLab), when known; local members learn it from their remote. */
  repoFullName?: string;
  remoteRepo?: RemoteRepoRef;
  branch?: string;
  /** Observed line changes for this Member, when the daemon has them. */
  diff?: LineChange;
  pr?: {
    url: string;
    number: number;
    status: PrDisplayStatus;
    ciState?: SessionPullRequestCiState;
  };
};

/**
 * The repository a member's PRs live in. A GitHub member names it in its
 * frozen source; a local member's comes from the remote its machine observed,
 * which the daemon publishes beside the other runtime fields.
 */
function getSessionProjectMemberRepository(member: SessionProjectMember): string | undefined {
  if (member.src.kind === 'github') return member.src.repoFullName;
  return member.remoteRepo?.repoPath ?? member.repoFullName;
}

/**
 * Rows in placement order — each root followed by its submodules, siblings in
 * snapshot order — so the panel can show the nesting the conversation has.
 * Each row also carries the current PR of its repository. "Current" is per
 * repository — the last PR recorded for it — so a conversation with three
 * repositories has up to three current PRs.
 */
export function buildSessionProjectMemberRows(
  meta: Pick<SessionMeta, 'projectRun' | 'pullRequests' | 'pullRequestState'> &
    SessionPullRequestLifecycleFields,
  localContext?: {
    machineId: MachineId;
    localProjects: Readonly<Record<LocalProjectId, LocalProjectMeta>>;
  }
): SessionProjectMemberRow[] {
  const run = meta.projectRun;
  if (!run) return [];
  const normalizeBase = (raw: string): string => raw.trim().replace(/\/+$/, '').toLowerCase();
  const currentByRemote = new Map<string, NonNullable<SessionProjectMemberRow['pr']>>();
  const currentByRepo = new Map<string, NonNullable<SessionProjectMemberRow['pr']>>();
  for (const view of resolveSessionPullRequestViews(meta)) {
    if (!view.current || !view.repoFullName || view.number === null) continue;
    const entry = {
      url: view.url,
      status: view.displayStatus,
      number: view.number,
      ...(view.ci ? { ciState: view.ci } : {}),
    };
    if (view.baseUrl) {
      currentByRemote.set(
        `${normalizeBase(view.baseUrl)}|${view.repoFullName.toLowerCase()}`,
        entry
      );
    } else {
      currentByRepo.set(view.repoFullName.toLowerCase(), entry);
    }
  }

  const entries = Object.entries(run.members).sort(([, left], [, right]) => left.o - right.o);
  const children = new Map<ProjectMemberId | null, Array<[string, SessionProjectMember]>>();
  for (const [id, member] of entries) {
    const parent = member.placement.kind === 'submodule' ? member.placement.parent : null;
    const siblings = children.get(parent) ?? [];
    siblings.push([id, member]);
    children.set(parent, siblings);
  }

  const rows: SessionProjectMemberRow[] = [];
  const visited = new Set<string>();
  const visit = ([id, member]: [string, SessionProjectMember], depth: number) => {
    if (visited.has(id)) return;
    visited.add(id);
    const memberId = id as ProjectMemberId;
    const repoFullName = getSessionProjectMemberRepository(member);
    const remoteRepo: RemoteRepoRef | undefined =
      member.remoteRepo ??
      (member.src.kind === 'github'
        ? { provider: 'github', baseUrl: 'https://github.com', repoPath: member.src.repoFullName }
        : member.repoFullName
          ? { provider: 'github', baseUrl: 'https://github.com', repoPath: member.repoFullName }
          : undefined);
    const pr = remoteRepo
      ? (currentByRemote.get(
          `${normalizeBase(remoteRepo.baseUrl)}|${remoteRepo.repoPath.toLowerCase()}`
        ) ?? currentByRepo.get(remoteRepo.repoPath.toLowerCase()))
      : repoFullName
        ? currentByRepo.get(repoFullName.toLowerCase())
        : undefined;
    const localRootPath =
      (member.access === 'additional' || member.access === 'link') &&
      member.src.kind === 'local' &&
      member.src.machineId === localContext?.machineId
        ? localContext.localProjects[member.src.localProjectId]?.rootPath
        : undefined;
    rows.push({
      id: memberId,
      path: member.path,
      ...(localRootPath ? { localRootPath } : {}),
      kind: member.src.kind,
      isSubmodule: member.placement.kind === 'submodule',
      depth,
      ...(member.access ? { access: member.access } : {}),
      ...(repoFullName ? { repoFullName } : {}),
      ...(remoteRepo ? { remoteRepo } : {}),
      ...(member.branch ? { branch: member.branch } : {}),
      ...(member.diff ? { diff: member.diff } : {}),
      ...(pr ? { pr } : {}),
    });
    for (const child of children.get(memberId) ?? []) visit(child, depth + 1);
  };

  // A malformed snapshot is rejected when it is written, but tolerate a parent
  // that is not present instead of dropping every orphan row.
  const roots = entries.filter(([, member]) => {
    if (member.placement.kind !== 'submodule') return true;
    return !run.members[member.placement.parent];
  });
  for (const root of roots) visit(root, 0);
  for (const entry of entries) visit(entry, 0);
  return rows;
}

/** The row a conversation should describe: the explicit selection, else the
 *  legacy first-Member projection, else the first row. */
export function resolveSessionProjectMemberRow(
  rows: readonly SessionProjectMemberRow[],
  selectedMemberId: ProjectMemberId | null | undefined,
  fallbackRepoFullName?: string | null
): SessionProjectMemberRow | null {
  return (
    rows.find((row) => row.id === selectedMemberId) ??
    (fallbackRepoFullName
      ? rows.find((row) => row.repoFullName?.toLowerCase() === fallbackRepoFullName.toLowerCase())
      : undefined) ??
    rows[0] ??
    null
  );
}
