import type { TFunction } from 'i18next';
import type { McpServerId, WorkspaceMcpServerMeta } from '@lody/shared';
import type { AttachmentAddMenuMcp } from '@/components/chat/attachment-add-menu';

export type BuildScheduleMcpMenuOptions = {
  /** `undefined` inherits defaults; `[]` disables all external MCPs; non-empty pins explicit servers. */
  value: readonly McpServerId[] | undefined;
  onChange: (next: McpServerId[] | undefined) => void;
  servers: readonly WorkspaceMcpServerMeta[];
  /** Effective default IDs when `value === undefined` for a fresh chat (`new_session` / uncreated `own_session`). */
  defaultIds: readonly McpServerId[];
  /** True when runs go into an existing chat, so `undefined` follows that chat's MCP selection. */
  inheritsChatSelection?: boolean;
  catalogLoaded: boolean;
  catalogSynced: boolean;
  catalogFailed?: boolean;
  disabled?: boolean;
  onManageMcp?: () => void;
  t: TFunction;
};

/** Selected IDs that no longer exist in the synced workspace catalog. */
export function getMissingScheduleMcpIds(
  value: readonly McpServerId[] | undefined,
  servers: readonly WorkspaceMcpServerMeta[],
  catalogSynced: boolean
): McpServerId[] {
  if (!value || !catalogSynced) return [];
  const available = new Set(servers.map((server) => server.id));
  return value.filter((id) => !available.has(id));
}

/**
 * Builds the `AttachmentAddMenuMcp` model for the schedule editor's composer "+"
 * menu, preserving the three-state persistence contract (`undefined` follow
 * default, `[]` disable external MCP, `[...ids]` explicit pin).
 */
export function buildScheduleMcpMenu({
  value,
  onChange,
  servers,
  defaultIds,
  inheritsChatSelection = false,
  catalogLoaded,
  catalogSynced,
  catalogFailed = false,
  disabled = false,
  onManageMcp,
  t,
}: BuildScheduleMcpMenuOptions): AttachmentAddMenuMcp | undefined {
  const missingServerIds = getMissingScheduleMcpIds(value, servers, catalogSynced);
  const isDefault = value === undefined;
  const isExplicitNone = value !== undefined && value.length === 0;

  if (servers.length === 0 && missingServerIds.length === 0 && isDefault) {
    return undefined;
  }

  const serverById = new Map(servers.map((server) => [server.id, server]));
  // When inheriting defaults, toggling any server starts from the effective
  // default list (or empty for an existing chat) and becomes an explicit pin.
  const selectedIds = value !== undefined ? value : inheritsChatSelection ? [] : defaultIds;

  const menuLabel = (() => {
    if (isDefault) {
      if (inheritsChatSelection) {
        return t('schedules.mcp.menuDefaultChat', 'MCP: Default (chat)');
      }
      if (!catalogLoaded && !catalogFailed) {
        return t('schedules.mcp.menuDefault', 'MCP: Default');
      }
      return defaultIds.length > 0
        ? t('schedules.mcp.menuDefaultCount', 'MCP: Default ({{count}})', {
            count: defaultIds.length,
          })
        : t('schedules.mcp.menuDefaultNone', 'MCP: Default (none)');
    }
    if (isExplicitNone) {
      return t('session.mcp.loadNone');
    }
    return t('session.mcp.loadCount', { count: value.length });
  })();

  const defaultDetail = inheritsChatSelection
    ? t('schedules.mcp.defaultChatDetail', 'Use this chat’s MCP selection')
    : !catalogLoaded && !catalogFailed
      ? t('schedules.mcp.loadingDefaults', 'Loading workspace defaults…')
      : catalogFailed
        ? t('schedules.mcp.catalogUnavailable', 'Workspace MCP catalog is unavailable')
        : defaultIds.length > 0
          ? defaultIds.map((id) => serverById.get(id)?.name ?? id).join(', ')
          : t('schedules.mcp.noDefaultServers', 'No default MCP servers');

  const footerHint =
    missingServerIds.length > 0
      ? t(
          'schedules.mcp.removedHint',
          'Some selected MCP servers were removed from this workspace. Uncheck them to clean up.'
        )
      : isDefault && inheritsChatSelection
        ? t('schedules.mcp.defaultChatHint', 'Runs inherit this chat’s current MCP selection.')
        : isExplicitNone
          ? t(
              'schedules.mcp.noneHint',
              'External workspace MCP servers are disabled for this task.'
            )
          : undefined;

  return {
    servers,
    selectedIds,
    missingServerIds,
    onSelectedIdsChange: (next) => onChange(next),
    menuLabel,
    followDefault: {
      active: isDefault,
      detail: defaultDetail,
      onSelect: () => onChange(undefined),
    },
    disableAll: {
      active: isExplicitNone,
      onSelect: () => onChange([]),
    },
    footerHint,
    onManageMcp,
    disabled,
  };
}
