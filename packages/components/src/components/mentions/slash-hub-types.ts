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
import type { SessionForkDestination } from '@/components/sessions/session-fork-destination-menu';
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

export type SlashHubSelectControl = {
  currentValue: string | null;
  currentLabel: string | null;
  options: ReadonlyArray<AcpSessionSelectOption>;
  onSelect: (value: string) => void;
};

export type SlashHubToggleControl = {
  enabled: boolean;
  onToggle: () => void | Promise<void>;
};

export type SlashHubDynamicSelect = SlashHubSelectControl & {
  configId: string;
  label: string;
  locked?: boolean;
};

export type SlashHubDynamicToggle = SlashHubToggleControl & {
  configId: string;
  label: string;
};

export type SlashHubRoleSelectResult = {
  clearedLocalProject?: boolean;
  machineName?: string;
};

export type SlashHubAvailabilityAction =
  | { status: 'available'; onRun: () => void | Promise<void> }
  | { status: 'unavailable'; reason: string };

export type SlashHubTeamShareAction =
  | { status: 'available'; label: string; onShare: () => void | Promise<void> }
  | { status: 'disabled'; label: string };

export type SlashHubAutoDeliveryAction =
  | { status: 'disabled'; enabled: boolean; reason?: string }
  | { status: 'off'; onStart: () => void }
  | { status: 'on'; onDisable: () => void | Promise<void> };

export type SlashHubSessionParentAction = {
  onOpenPicker: () => void;
  /** Present only when the conversation currently has a detachable logical parent. */
  onDetach?: () => void | Promise<void>;
};

export type SlashHubSessionForkOption = {
  id: SessionForkDestination;
  label: string;
  description?: string;
  disabled?: boolean;
  status?: string;
};

export type SlashHubSessionAutomationItem = {
  key: 'recoverCapacity' | 'archiveAfterMerge' | 'compactWhenIdle';
  label: string;
  description: string;
  enabled: boolean;
  disabledReason?: string;
  onToggle: (next: boolean) => void;
};

export type SlashHubSessionActions =
  | {
      isArchived: true;
      onCopyMarkdown?: () => void | Promise<void>;
      onUnarchive?: () => void | Promise<void>;
      onDelete?: () => void | Promise<void>;
    }
  | {
      isArchived: false;
      /** Must evaluate live status on each call so snooze expiry is never stale. */
      /** `named` is a pin section; `parent` is wherever the parent conversation stands. */
      getStatusGroup: () => StatusViewTier | 'named' | 'parent';
      onSettle?: () => void | Promise<void>;
      onMoveToFocus?: () => void | Promise<void>;
      snooze?: {
        onSnooze: (snoozedUntil: number) => void | Promise<void>;
        onOpenCustom?: () => void;
      };
      onOpenInfo?: () => void;
      fullWidth?: SlashHubToggleControl;
      pin?: SlashHubToggleControl;
      onMarkUnread?: () => void | Promise<void>;
      onOpenSearch?: () => void | Promise<void>;
      fork?: {
        isForking: boolean;
        options: ReadonlyArray<SlashHubSessionForkOption>;
        /** Called when entering the fork scope to probe worktree availability. */
        onPrepare?: () => void;
        onFork: (destination: SessionForkDestination) => void | Promise<void>;
      };
      automation?: {
        disabled: boolean;
        items: ReadonlyArray<SlashHubSessionAutomationItem>;
      };
      share?: {
        onPublicLink?: () => void;
        team?: SlashHubTeamShareAction;
        image?: SlashHubAvailabilityAction;
      };
      copy?: {
        onCopyMarkdown?: () => void | Promise<void>;
        path?: SlashHubAvailabilityAction;
        onCopyBaseBranch?: () => void;
        onCopyUrl?: () => void | Promise<void>;
        onCopyDeepLink?: () => void | Promise<void>;
      };
      openIn?: {
        ideOptions?: ReadonlyArray<{ id: string; label: string; onOpen: () => void }>;
        fileManager?: { label: string; onOpen: () => void };
      };
      relations?: {
        openedBy?: { title: string; onOpen?: () => void };
        opened?: ReadonlyArray<{ id: string; title: string; onOpen?: () => void }>;
      };
      parent?: SlashHubSessionParentAction;
      onArchive?: () => void | Promise<void>;
      onRename?: () => void;
      aiRename?: SlashHubAvailabilityAction;
      autoDelivery?: SlashHubAutoDeliveryAction;
    };

export type SlashHubCloudMachinePower = {
  machineId: MachineId;
  machineName: string;
  displayState: CloudMachineDisplayState;
  lifecycleState: CloudMachineLifecycleState;
  onWake: () => void | Promise<void>;
} & (
  | {
      canSleep: true;
      /** Shut down intentionally delegates to disk-preserving cloud machine sleep. */
      onSleep: () => void | Promise<void>;
    }
  | {
      canSleep: false;
      onSleep?: undefined;
    }
);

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
  reasoning?: SlashHubSelectControl & {
    configId: string;
    label: string;
  };
  permission?: SlashHubSelectControl & {
    lockedByRole?: boolean;
  };
  plan?: SlashHubToggleControl;
  fast?: SlashHubToggleControl;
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
  schedule?: SlashHubAvailabilityAction;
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
