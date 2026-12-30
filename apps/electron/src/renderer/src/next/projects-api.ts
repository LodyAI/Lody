export interface ProjectCapabilities {
  projects: boolean
  createViaDialog: boolean
  remove: boolean
  archive: boolean
  enable: boolean
  stop: boolean
}

export interface ProjectRemoteRepo {
  provider: string
  baseUrl: string
  repoPath: string
}

export interface ProjectGitSummary {
  git: boolean
  currentBranch: string | null
  defaultBranch: string | null
  githubRepoFullName: string | null
  remoteRepo: ProjectRemoteRepo | null
  unmatchedRemoteHost: string | null
}

export interface ProjectSummary {
  projectId: string
  name: string
  gitSummary: ProjectGitSummary | null
}

export interface ProjectSubmoduleProbe {
  path: string
  url: string
  repoFullName: string | null
}

export interface ProjectMemberProbe {
  isGit: boolean
  repoFullName: string | null
  submodules: ProjectSubmoduleProbe[]
  submodulesTruncated: boolean
}

export interface ProjectBranchPage {
  git: boolean
  currentBranch: string | null
  defaultBranch: string | null
  pinnedBranches: string[]
  branches: string[]
  truncated: boolean
  nextCursor: string | null
  totalCount: number
}

export interface ProjectWorktreeItem {
  sessionId: string
  title: string
  message: string | null
}

export interface MachineStatusResult {
  machineId: string
  workspaceId: string
  daemonEnabled: boolean
  connected: boolean
  activeProfileId: string
  storageLeaseMode: string
  activeAgentTurns: number
  capabilities: ProjectCapabilities
}

export interface ProjectListResult {
  items: ProjectSummary[]
  next: string | null
  capabilities: ProjectCapabilities
}

export interface ProjectDetailResult {
  project: ProjectSummary
  gitSummary: ProjectGitSummary
  memberProbe: ProjectMemberProbe
  branches: ProjectBranchPage | null
  capabilities: ProjectCapabilities
}

export interface ProjectPreflightRemoveResult {
  projectId: string
  confirmToken: string
  linkedSessionCount: number
  cleanCount: number
  dirtyCount: number
  failedCount: number
  clean: ProjectWorktreeItem[]
  dirty: ProjectWorktreeItem[]
  failed: ProjectWorktreeItem[]
  truncated: boolean
}

export interface ProjectRemoveResult {
  removed: boolean
  projectId: string
  name: string
}

export type ProjectsRequest =
  | { action: 'machine' }
  | { action: 'list'; after?: string; limit?: number }
  | {
      action: 'detail'
      projectId: string
      includeBranches?: boolean
      branchQuery?: string
      branchCursor?: string
      branchLimit?: number
    }
  | { action: 'preflightRemove'; projectId: string }
  | { action: 'remove'; projectId: string; confirmToken: string }

export type ProjectsResult =
  | MachineStatusResult
  | ProjectListResult
  | ProjectDetailResult
  | ProjectPreflightRemoveResult
  | ProjectRemoveResult

export type ProjectsCall = <T>(action: string, data: unknown) => Promise<T>

export interface ProjectsApi {
  machine: () => Promise<MachineStatusResult>
  list: (params?: { after?: string; limit?: number }) => Promise<ProjectListResult>
  detail: (params: {
    projectId: string
    includeBranches?: boolean
    branchQuery?: string
    branchCursor?: string
    branchLimit?: number
  }) => Promise<ProjectDetailResult>
  preflightRemove: (projectId: string) => Promise<ProjectPreflightRemoveResult>
  remove: (projectId: string, confirmToken: string) => Promise<ProjectRemoveResult>
}

export function projectsApi(call: ProjectsCall): ProjectsApi {
  const send = <T extends ProjectsResult>(req: ProjectsRequest) => call<T>('nextProjects', req)
  return {
    machine: () => send<MachineStatusResult>({ action: 'machine' }),
    list: (params) => {
      const req: Extract<ProjectsRequest, { action: 'list' }> = { action: 'list' }
      if (params?.after !== undefined) req.after = params.after
      if (params?.limit !== undefined) req.limit = params.limit
      return send<ProjectListResult>(req)
    },
    detail: (params) => {
      const req: Extract<ProjectsRequest, { action: 'detail' }> = {
        action: 'detail',
        projectId: params.projectId
      }
      if (params.includeBranches !== undefined) req.includeBranches = params.includeBranches
      if (params.branchQuery !== undefined) req.branchQuery = params.branchQuery
      if (params.branchCursor !== undefined) req.branchCursor = params.branchCursor
      if (params.branchLimit !== undefined) req.branchLimit = params.branchLimit
      return send<ProjectDetailResult>(req)
    },
    preflightRemove: (projectId) =>
      send<ProjectPreflightRemoveResult>({ action: 'preflightRemove', projectId }),
    remove: (projectId, confirmToken) =>
      send<ProjectRemoveResult>({ action: 'remove', projectId, confirmToken })
  }
}
