import type {
  AgentConfigMeta,
  AgentRole,
  AgentRoleId,
  LodyMachinePresenceResources,
  MachineId,
} from '@lody/shared';
import type { AttachmentAddMenuMcp } from '@/components/chat/attachment-add-menu';
import type { AcpSessionSelectOption } from '@/components/shared/acp-session-select';
import type { AgentSelection } from '@/components/shared/agent-selector';
import type { CloudMachineDisplayInfo } from '@/lib/cloud-machines';
import type { AgentQuotaSummary } from '@/lib/session-usage';

export type SlashHubMachineOption = {
  id: MachineId;
  name: string;
  selected: boolean;
  online: boolean;
  isLocal?: boolean;
  resources?: LodyMachinePresenceResources | null;
  cloud?: CloudMachineDisplayInfo | null;
  /** Short agent weekly quota snippets on this machine, e.g. `Claude 78% · Codex 14%`. */
  agentQuotaSummaryText?: string | null;
  offlineLabel?: string | null;
};

export type SlashHubAgentOption = {
  config: AgentConfigMeta;
  selected: boolean;
  machineName?: string | null;
  machineResources?: LodyMachinePresenceResources | null;
  quotaSummary: AgentQuotaSummary | null;
};

export type SlashHubRoleItem = {
  role: AgentRole;
  /** Bound machine id for this role target. */
  machineId: MachineId;
  machineName: string;
  machineResources?: LodyMachinePresenceResources | null;
  agentConfig?: Pick<AgentConfigMeta, 'id' | 'name' | 'cliType' | 'agentType'> | null;
  modelLabel?: string | null;
  reasoningLabel?: string | null;
  quotaSummary: AgentQuotaSummary | null;
  /** Whether this role can be activated as composer run-config here. */
  selectable: boolean;
  /** True when bound to another machine (allowed on new chat with cascade; disabled in existing sessions). */
  isCrossMachine: boolean;
  unavailableReason?: string | null;
  /** Token for `@role` dispatch via ⌥Enter. */
  mentionInsertText?: string | null;
  mentionValue?: string | null;
};

export type SlashHubProjectOption = {
  id: string;
  label: string;
  detail?: string;
  kind: 'none' | 'local' | 'github' | 'gitlab' | 'group';
  selected: boolean;
};

export type SlashHubBranchOption = {
  name: string;
  selected: boolean;
  detail?: string;
};

export type SlashHubDynamicSelect = {
  configId: string;
  label: string;
  currentValue: string | null;
  currentLabel: string | null;
  locked?: boolean;
  options: ReadonlyArray<AcpSessionSelectOption>;
  onSelect: (value: string) => void;
};

export type SlashHubDynamicToggle = {
  configId: string;
  label: string;
  enabled: boolean;
  onToggle: () => void;
};

export type SlashHubRoleSelectResult = {
  clearedLocalProject?: boolean;
  machineName?: string;
};

export type SlashHubController = {
  surface: 'new-chat' | 'session';
  currentMachineId: MachineId | null;
  currentMachineName?: string | null;
  currentMachineResources?: LodyMachinePresenceResources | null;

  machines?: {
    options: ReadonlyArray<SlashHubMachineOption>;
    onSelect: (machineId: MachineId) => void;
  };
  project?: {
    currentLabel: string | null;
    currentBranchLabel?: string | null;
    options: ReadonlyArray<SlashHubProjectOption>;
    onSelect: (optionId: string) => void;
  };
  branch?: {
    currentLabel: string | null;
    options: ReadonlyArray<SlashHubBranchOption>;
    onSelect: (branchName: string) => void;
  };
  agent?: {
    currentConfig: AgentConfigMeta | null;
    locked?: boolean;
    options: ReadonlyArray<SlashHubAgentOption>;
    onSelect: (selection: AgentSelection) => void;
  };
  model?: {
    currentId: string | null;
    currentLabel: string | null;
    options: ReadonlyArray<AcpSessionSelectOption>;
    onSelect: (modelId: string) => void;
  };
  reasoning?: {
    configId: string;
    label: string;
    currentValue: string | null;
    currentLabel: string | null;
    options: ReadonlyArray<AcpSessionSelectOption>;
    onSelect: (value: string) => void;
  };
  permission?: {
    currentValue: string | null;
    currentLabel: string | null;
    lockedByRole?: boolean;
    options: ReadonlyArray<AcpSessionSelectOption>;
    onSelect: (value: string) => void;
  };
  plan?: {
    enabled: boolean;
    onToggle: () => void;
  };
  fast?: {
    enabled: boolean;
    onToggle: () => void;
  };
  dynamicSelects?: ReadonlyArray<SlashHubDynamicSelect>;
  dynamicToggles?: ReadonlyArray<SlashHubDynamicToggle>;
  usage?: {
    summary: AgentQuotaSummary | null;
    contextUsedPercent?: number | null;
    onRefresh?: () => Promise<boolean>;
  };
  roles?: {
    activeRoleId: AgentRoleId | null;
    activeRoleName: string | null;
    items: ReadonlyArray<SlashHubRoleItem>;
    onSelectRole: (item: SlashHubRoleItem) => SlashHubRoleSelectResult | void;
  };
  mcp?: AttachmentAddMenuMcp;
  onAttach?: () => void;
  onSchedule?: () => void;
  scheduleDisabledReason?: string;
  /**
   * Captures a reversible snapshot of the composer's current configuration
   * before a Slash Hub mutation runs, returning a restore function for ⌘Z undo.
   */
  captureUndoSnapshot?: () => () => void;
};
