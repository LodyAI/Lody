import type { CloudMachineLifecycleState } from '@lody/cloud-api';
import type {
  AgentConfigMeta,
  AgentRole,
  AgentRoleId,
  LodyMachinePresenceResources,
  MachineId,
  StatusViewTier,
} from '@lody/shared';
import type { AttachmentAddMenuMcp } from '@/components/chat/attachment-add-menu';
import type { AcpSessionSelectOption } from '@/components/shared/acp-session-select';
import type { AgentSelection } from '@/components/shared/agent-selector';
import type { CloudMachineDisplayInfo, CloudMachineDisplayState } from '@/lib/cloud-machines';
import type { AgentQuotaSummary } from '@/lib/session-usage';

export type SlashHubMachineOption = {
  id: MachineId;
  name: string;
  selected: boolean;
  online: boolean;
  isLocal?: boolean;
  resources?: LodyMachinePresenceResources | null;
  cloud?: CloudMachineDisplayInfo | null;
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
  machineId: MachineId;
  machineName: string;
  machineResources?: LodyMachinePresenceResources | null;
  agentConfig?: Pick<AgentConfigMeta, 'id' | 'name' | 'cliType' | 'agentType'> | null;
  modelLabel?: string | null;
  reasoningLabel?: string | null;
  quotaSummary: AgentQuotaSummary | null;
  selectable: boolean;
  isCrossMachine: boolean;
  unavailableReason?: string | null;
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

export type SlashHubAiRenameAction =
  | { status: 'available'; onGenerate: () => void | Promise<void> }
  | { status: 'unavailable'; reason: string };

export type SlashHubAutoDeliveryAction =
  | { status: 'disabled'; enabled: boolean; reason?: string }
  | { status: 'off'; onStart: () => void }
  | { status: 'on'; onDisable: () => void | Promise<void> };

export type SlashHubSessionParentAction = {
  onOpenPicker: () => void;
  /** Present only when the conversation currently has a detachable logical parent. */
  onDetach?: () => void | Promise<void>;
};

export type SlashHubSessionActions =
  | {
      isArchived: true;
      onCopyMarkdown?: () => void | Promise<void>;
      onUnarchive?: () => void | Promise<void>;
    }
  | {
      isArchived: false;
      getStatusGroup: () => StatusViewTier;
      onSettle?: () => void | Promise<void>;
      onMoveToFocus?: () => void | Promise<void>;
      onSnooze?: (snoozedUntil: number) => void | Promise<void>;
      onOpenCustomSnooze?: () => void;
      parent?: SlashHubSessionParentAction;
      onCopyMarkdown?: () => void | Promise<void>;
      onArchive?: () => void | Promise<void>;
      onRename?: () => void;
      aiRename?: SlashHubAiRenameAction;
      autoDelivery?: SlashHubAutoDeliveryAction;
    };

export type SlashHubCloudMachinePower = {
  machineId: MachineId;
  machineName: string;
  displayState: CloudMachineDisplayState;
  lifecycleState: CloudMachineLifecycleState;
  canSleep: boolean;
  onWake: () => void | Promise<void>;
  onSleep: () => void | Promise<void>;
};

type SlashHubControllerBase = {
  currentMachineId: MachineId | null;
  currentMachineName?: string | null;
  currentMachineResources?: LodyMachinePresenceResources | null;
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
  cloudMachine?: SlashHubCloudMachinePower;
  onAttach?: () => void;
  onSchedule?: () => void;
  scheduleDisabledReason?: string;
  captureUndoSnapshot?: () => () => void;
};

export type SlashHubNewChatController = SlashHubControllerBase & {
  surface: 'new-chat';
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
};

export type SlashHubSessionController = SlashHubControllerBase & {
  surface: 'session';
  sessionActions?: SlashHubSessionActions;
};

export type SlashHubController = SlashHubNewChatController | SlashHubSessionController;
