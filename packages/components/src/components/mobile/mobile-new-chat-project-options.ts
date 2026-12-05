import {
  DEFAULT_GITLAB_BASE_URL,
  remoteRepoKey,
  type GitHostRepositorySummary,
  type MachineId,
} from '@lody/shared';
import { compareUnifiedProjectOptions } from '../chat/chat-landing-derived';
import {
  getUnifiedProjectSelectionValue,
  type UnifiedProjectSelection,
} from '../chat/unified-project-selector';
import type { ChatLandingDefaults } from '@/lib/chat-landing-defaults';
import type {
  MobileProjectFolder,
  MobileProjectGroup,
  MobileProjectRepo,
} from './mobile-new-chat-project-sheet';

export function filterMobileProjectOptions({
  folders,
  repositories,
  groups,
  machineId,
  query,
}: {
  folders: ReadonlyArray<MobileProjectFolder>;
  repositories: ReadonlyArray<MobileProjectRepo>;
  groups: ReadonlyArray<MobileProjectGroup>;
  machineId: MachineId | null;
  query: string;
}): {
  folders: MobileProjectFolder[];
  repositories: MobileProjectRepo[];
  groups: MobileProjectGroup[];
} {
  const term = query.trim().toLocaleLowerCase();
  const matches = (value: string) => !term || value.toLocaleLowerCase().includes(term);
  const filteredFolders = folders
    .filter((folder) => folder.machineId === machineId)
    .filter((folder) => matches(`${folder.name} ${folder.rootPath}`))
    .sort(
      (left, right) =>
        (right.lastUsedAt ?? 0) - (left.lastUsedAt ?? 0) || left.name.localeCompare(right.name)
    );
  const filteredRepositories = repositories
    .filter((repo) => matches(`${repo.fullName} ${repo.description ?? ''}`))
    .sort(
      (left, right) =>
        (right.lastUsedAt ?? 0) - (left.lastUsedAt ?? 0) ||
        left.fullName.localeCompare(right.fullName)
    );
  const filteredGroups = groups
    .filter((group) => matches(group.name))
    .sort(
      (left, right) =>
        (right.lastUsedAt ?? 0) - (left.lastUsedAt ?? 0) || left.name.localeCompare(right.name)
    );
  return { folders: filteredFolders, repositories: filteredRepositories, groups: filteredGroups };
}

export type MobileProjectOption = {
  value: string;
  label: string;
  description?: string;
  searchText?: string;
  disabledReason?: string;
  lastUsedAt?: number;
  selection: Exclude<UnifiedProjectSelection, { kind: 'none' }>;
};

/** Remembered intent wins; older installs can recover from existing usage ranks. */
export function resolveMobileNewChatDefaultProject(
  remembered: ChatLandingDefaults['lastUsedProject'],
  options: readonly MobileProjectOption[]
): UnifiedProjectSelection {
  if (remembered?.kind === 'none') return remembered;
  const available = options.filter((option) => !option.disabledReason);
  const match = remembered
    ? available.find((option) => {
        const selection = option.selection;
        return (
          selection.kind === remembered.kind &&
          (selection.kind === 'github' && remembered.kind === 'github'
            ? selection.repoFullName === remembered.repoFullName
            : selection.kind === 'gitlab' && remembered.kind === 'gitlab'
              ? selection.machineId === remembered.machineId &&
                remoteRepoKey(selection.remoteRepo) === remoteRepoKey(remembered.remoteRepo)
              : selection.kind === 'local' && remembered.kind === 'local'
                ? selection.machineId === remembered.machineId &&
                  selection.localProjectId === remembered.localProjectId
                : selection.kind === 'group' && remembered.kind === 'group'
                  ? selection.projectId === remembered.projectId
                  : false)
        );
      })
    : [...available]
        .sort(compareUnifiedProjectOptions)
        .find((option) => option.lastUsedAt !== undefined);
  if (match) return match.selection;
  if (remembered?.kind === 'gitlab') {
    // Allow restoring a remembered GitLab repo even while the machine's repo list is still loading.
    return {
      kind: 'gitlab',
      machineId: remembered.machineId as MachineId,
      remoteRepo: remembered.remoteRepo,
      defaultBranch: remembered.defaultBranch,
    };
  }
  return { kind: 'none' };
}

/** One recent-first list across all sources, using the desktop tie breakers. */
export function getMobileProjectOptions(
  input: Parameters<typeof filterMobileProjectOptions>[0] & {
    gitlabRepositories?: ReadonlyArray<GitHostRepositorySummary>;
    gitlabMachineId?: MachineId | null;
    latestMessageAtByGitLabRepo?: ReadonlyMap<string, number>;
  }
): MobileProjectOption[] {
  const { folders, repositories, groups } = filterMobileProjectOptions(input);
  const term = input.query.trim().toLocaleLowerCase();
  const options: MobileProjectOption[] = [
    ...groups.map((group) => {
      const selection = { kind: 'group' as const, projectId: group.projectId };
      return {
        value: getUnifiedProjectSelectionValue(selection)!,
        label: group.name,
        description: group.availability,
        disabledReason: group.disabledReason,
        lastUsedAt: group.lastUsedAt,
        selection,
      };
    }),
    ...folders.map((folder) => {
      const selection = {
        kind: 'local' as const,
        machineId: folder.machineId,
        localProjectId: folder.localProjectId,
      };
      return {
        value: getUnifiedProjectSelectionValue(selection)!,
        label: folder.name,
        description: folder.rootPath,
        lastUsedAt: folder.lastUsedAt,
        selection,
      };
    }),
    ...repositories.map((repo) => {
      const selection = { kind: 'github' as const, repoFullName: repo.fullName };
      return {
        value: getUnifiedProjectSelectionValue(selection)!,
        label: repo.fullName,
        lastUsedAt: repo.lastUsedAt,
        selection,
      };
    }),
  ];
  if (input.gitlabMachineId && input.gitlabRepositories) {
    for (const repo of input.gitlabRepositories) {
      const searchText = `${repo.remoteRepo.repoPath} ${repo.remoteRepo.baseUrl} ${repo.name}`;
      if (term && !searchText.toLocaleLowerCase().includes(term)) continue;
      const selection: Exclude<UnifiedProjectSelection, { kind: 'none' }> = {
        kind: 'gitlab',
        machineId: input.gitlabMachineId,
        remoteRepo: repo.remoteRepo,
        defaultBranch: repo.defaultBranch ?? undefined,
      };
      const repoKey = remoteRepoKey(repo.remoteRepo);
      const sessionRecency = input.latestMessageAtByGitLabRepo?.get(repoKey);
      const activityRecency = repo.lastActivityAt
        ? Date.parse(repo.lastActivityAt) || undefined
        : undefined;
      options.push({
        value: getUnifiedProjectSelectionValue(selection)!,
        label: repo.remoteRepo.repoPath,
        description:
          repo.remoteRepo.baseUrl !== DEFAULT_GITLAB_BASE_URL
            ? repo.remoteRepo.baseUrl.replace(/^https?:\/\//i, '')
            : undefined,
        searchText,
        lastUsedAt:
          sessionRecency !== undefined && activityRecency !== undefined
            ? Math.max(sessionRecency, activityRecency)
            : (sessionRecency ?? activityRecency),
        selection,
      });
    }
  }
  return options.sort(compareUnifiedProjectOptions);
}
