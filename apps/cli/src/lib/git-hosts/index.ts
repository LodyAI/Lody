export {
  GitHostService,
  disposeDefaultGitHostService,
  getDefaultGitHostService,
  handleMachineGitHostControl,
  type GhTokenHarvestResult,
  type GitHostServiceDeps,
  type MachineGitHostControlContext,
} from './service';
export type { LocalProjectDiscoveryHint } from './discovery';
export type { GitLabConnectionTestResult, GitLabInstanceConfig } from './gitlab-protocol';
export type { UpsertGitHostInstanceInput } from './host-store';
