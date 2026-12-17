import { useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Check, Cloud, HardDrive, Pencil, Plus, RefreshCw, Search, Trash2 } from 'lucide-react';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Popover } from '@lody/ui/popover';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  LODY_MEMORY_PROVIDER_ID,
  MEMORY_PROVIDERS,
  getAgentRoleEmoji,
  getAgentRoleTarget,
  isMemoryAgentReminder,
  isMemoryIdentityMissing,
  isRoleScopedMemoryProvider,
  machineSupportsAccountMemoryProviders,
  machineSupportsMemoryProviderUninstall,
  machineSupportsMemoryProviders,
  machineSupportsMemoryRepos,
  type AgentRole,
  type MachineId,
  type MemoryAssociation,
  type MemoryBinding,
  type MemoryProviderDescriptor,
  type MemoryProviderResponse,
  type MemoryRepoDoc,
} from '@lody/shared';
import { getAgentConfigsByMachineAtomFamily } from '@/atoms/agents';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { AgentIcon } from '@/components/icons/agent-icon';
import { useMachineFlockAgentConfigsForMachineIds } from '@/hooks/use-machine-flock-agent-configs';
import { useMachineOnlineStatus, useOnlineMachineIds } from '@/hooks/use-machine-online-status';
import { useMemoryAssociations } from '@/hooks/use-memory-associations';
import { useMemoryRepos } from '@/hooks/use-memory-catalog';
import { useMemoryProvider } from '@/hooks/use-memory-provider';
import { useIsMobile } from '@/hooks/use-mobile';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useWorkspaceAgentRoles } from '@/hooks/use-workspace-agent-roles';
import { useAppCapability } from '@/lib/app-platform';
import type { MemoryConnectedAgent } from '@/lib/memory-agent-rows';
import { openExternalUrl } from '@/lib/native-browser';
import { withoutEncryptedSharedMachines } from '@/lib/visible-machine-index';
import { Tooltip } from '@/ui/armed-overlays';
import { SettingsEmptyList, settingsRecordsCard } from './compact-layout';
import { FormMessage } from './form-primitives';
import { LodyMemorySection } from './lody-memory-section';
import { MachinePills } from './machine-pills';
import { useRequestedMachineSelection } from './machine-selection-request';
import { MachineSettingsLink } from './machine-settings-link';
import { MemoryIdentityList, MemoryProviderDialog } from './memory-provider-dialog';
import { MemoryProviderLogo } from './memory-provider-logo';
import {
  buildMemoryListItems,
  filterMemoryListItems,
  resolveDisplayedMemory,
  useMemoryProviderController,
  type MemoryListItem,
  type MemoryProviderController,
} from './memory-provider-model';
import { SettingsLineTabs } from './settings-line-tabs';
import { SettingsPageActions, SettingsPageLead, useInSettingsPane } from './settings-page-header';
import { settingsCatalog as catalog, settingsSurface as surface } from './surface';
import { settingsType as type } from './type.stylex';

export { MemoryIdentityList, MemoryProviderDialog, MemoryProviderLogo };

type ProviderDefinition = Pick<
  MemoryProviderDescriptor,
  'id' | 'name' | 'installUrl' | 'createFields'
>;

const styles = stylex.create({
  stack: { display: 'flex', flexDirection: 'column', gap: space[4], minWidth: 0 },
  statusWithAction: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space[2],
    rowGap: space[1],
  },
  machineDot: {
    flexShrink: 0,
    width: '6px',
    height: '6px',
    borderRadius: '999px',
    backgroundColor: colors.tertiaryLabel,
  },
  machineDotOnline: { backgroundColor: colors.success },
  assignedRoles: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'nowrap',
    flexShrink: 0,
    gap: space[1],
  },
  hoverPair: { display: 'flex', alignItems: 'center', gap: space[1] },
  assignedLabel: { whiteSpace: 'nowrap' },
  assignedMore: { whiteSpace: 'nowrap' },
  recordActions: { minWidth: '208px', justifyContent: 'flex-end' },
  recordStep: { display: 'flex', flexGrow: 1, alignItems: 'center', justifyContent: 'flex-end' },
  unlinkRow: { display: 'flex', justifyContent: 'flex-end' },
  record: { position: 'relative', minHeight: '56px' },
  itemRowBody: {
    boxSizing: 'border-box',
    display: 'flex',
    flexGrow: 1,
    alignItems: 'center',
    gap: space[3],
    minWidth: 0,
    paddingInline: space[4],
    paddingBlock: space[2],
  },
  itemLogoBox: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    width: '32px',
    height: '32px',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 4%)`,
  },
  itemName: { fontWeight: type.headingWeight },
  itemProviderTag: {
    fontSize: text.captionSize,
    color: colors.tertiaryLabel,
    whiteSpace: 'nowrap',
    flexShrink: 0,
  },
  connectedAgents: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'nowrap',
    gap: space[1],
    flexShrink: 0,
  },
  connectedAgentBadge: {
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '26px',
    height: '26px',
    padding: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, transparent, ${colors.label} 10%)`,
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 3%)`,
    color: colors.label,
    cursor: 'default',
  },
  connectedAgentBadgeWarning: {
    borderColor: `color-mix(in oklab, transparent, ${colors.warning} 45%)`,
  },
  connectedAgentGlyph: { width: '14px', height: '14px' },
  connectedAgentWarnDot: {
    position: 'absolute',
    top: '-2px',
    right: '-2px',
    width: '6px',
    height: '6px',
    borderRadius: '999px',
    backgroundColor: colors.warning,
  },
  actions: {
    opacity: {
      default: 0,
      [stylex.when.ancestor(':hover')]: 1,
      [stylex.when.ancestor(':focus-within')]: 1,
      '@media (hover: none)': 1,
    },
    pointerEvents: {
      default: 'none',
      [stylex.when.ancestor(':hover')]: 'auto',
      [stylex.when.ancestor(':focus-within')]: 'auto',
      '@media (hover: none)': 'auto',
    },
  },
  description: {
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: 1,
    overflow: 'hidden',
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
    whiteSpace: 'pre-wrap',
  },
  installAction: { display: 'flex', flexDirection: 'column', paddingBlock: space[1] },
  emptyProviders: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[2],
    marginBottom: space[2],
  },
  providerChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[2],
    paddingInline: space[3],
    paddingBlock: space[1.5],
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, transparent, ${colors.label} 10%)`,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: {
      default: `color-mix(in oklab, transparent, ${colors.label} 3%)`,
      ':hover': `color-mix(in oklab, transparent, ${colors.label} 7%)`,
    },
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    color: colors.label,
    cursor: 'pointer',
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  providerChipDisabled: {
    cursor: 'default',
    opacity: 0.7,
    backgroundColor: {
      default: `color-mix(in oklab, transparent, ${colors.label} 3%)`,
      ':hover': `color-mix(in oklab, transparent, ${colors.label} 3%)`,
    },
  },
  badgeIcon: { width: '100%', height: '100%' },
});

const SHOWN_ROLES = 2;
const SHOWN_AGENTS = 5;
const SETTINGS_MEMORY_SEARCH_THRESHOLD = 7;

function MemoryRoleAvatar({ role, machineId }: { role: AgentRole; machineId: MachineId }) {
  const mobile = useIsMobile();
  const { openSettings } = useOpenSettings();
  const trigger = (
    <Button
      type="button"
      variant="ghost"
      size="small"
      icon
      aria-label={role.name}
      onClick={() =>
        openSettings('agent-roles', {
          action: { kind: 'settings', tab: 'agent-roles', machineId, roleId: role.id },
        })
      }
    >
      <span aria-hidden="true">{getAgentRoleEmoji(role)}</span>
    </Button>
  );
  return mobile ? (
    <Popover.Root>
      <Popover.Trigger render={trigger} />
      <Popover.Content>{role.name}</Popover.Content>
    </Popover.Root>
  ) : (
    <Tooltip.Root>
      <Tooltip.Trigger render={trigger} />
      <Tooltip.Content>{role.name}</Tooltip.Content>
    </Tooltip.Root>
  );
}

function ConnectedAgentLogo({
  agent,
  providerId,
  providerName,
}: {
  agent: MemoryConnectedAgent;
  providerId: string;
  providerName: string;
}) {
  const { t } = useTranslation();
  const mobile = useIsMobile();
  const warning = Boolean(agent.notice && !isMemoryAgentReminder(agent.notice));
  const detailParts = [
    agent.displayName,
    t(`settings.memory.everme.integration.${agent.integration}`),
  ];
  if (agent.notice) {
    detailParts.push(
      t(
        [
          `settings.memory.everme.notice.${agent.notice}.${providerId}`,
          `settings.memory.everme.notice.${agent.notice}`,
        ],
        { provider: providerName }
      )
    );
  }
  const label = detailParts.join(' · ');
  const badge = (
    <button
      type="button"
      aria-label={label}
      {...stylex.props(styles.connectedAgentBadge, warning && styles.connectedAgentBadgeWarning)}
    >
      <AgentIcon
        cliType={agent.cliType}
        agentType={agent.agentType}
        brandId={agent.brandId}
        env={agent.env}
        className={stylex.props(styles.connectedAgentGlyph).className}
      />
      {warning ? <span aria-hidden="true" {...stylex.props(styles.connectedAgentWarnDot)} /> : null}
    </button>
  );
  return mobile ? (
    <Popover.Root>
      <Popover.Trigger render={badge} />
      <Popover.Content>{label}</Popover.Content>
    </Popover.Root>
  ) : (
    <Tooltip.Root>
      <Tooltip.Trigger render={badge} />
      <Tooltip.Content>{label}</Tooltip.Content>
    </Tooltip.Root>
  );
}

function MemorySearch({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const { t } = useTranslation();
  return (
    <Input
      size="small"
      type="search"
      leading={<Search size={14} aria-hidden="true" />}
      aria-label={t('settings.memory.search')}
      placeholder={t('settings.memory.search')}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

function filterMemories(
  entries: MemoryAssociation[],
  inventory: MemoryProviderResponse | undefined,
  query: string
) {
  const needle = query.trim().toLowerCase();
  if (!needle) return entries;
  return entries.filter((entry) => {
    const { name, description } = resolveDisplayedMemory(entry, inventory);
    return [name, entry.memoryId, description ?? ''].some((value) =>
      value.toLowerCase().includes(needle)
    );
  });
}

/**
 * Saved role-scoped memory associations list (used by RoleMemoryPicker and stories).
 */
export function MemoryAssociationList({
  machineId,
  entries,
  inventory,
  onEdit,
  onRemove,
  onSelect,
  selected,
  onAssociateRole,
  getAssignedRoles,
}: {
  machineId?: MachineId;
  onAssociateRole?: (entry: MemoryAssociation) => void;
  getAssignedRoles?: (entry: MemoryAssociation) => readonly AgentRole[];
  entries: MemoryAssociation[];
  inventory?: MemoryProviderResponse;
  onEdit?: (entry: MemoryAssociation) => void;
  onRemove?: (entry: MemoryAssociation) => void;
  onSelect?: (entry: MemoryAssociation) => void;
  selected?: MemoryBinding;
}) {
  const { t } = useTranslation();
  if (!entries.length)
    return <SettingsEmptyList>{t('settings.memory.emptyLinked')}</SettingsEmptyList>;
  return (
    <div {...stylex.props(settingsRecordsCard)}>
      {entries.map((entry, index) => {
        const assignedRoles = getAssignedRoles?.(entry) ?? [];
        const Main = onSelect ? 'button' : 'div';
        const missing = isMemoryIdentityMissing(entry, inventory);
        const shown = resolveDisplayedMemory(entry, inventory);
        const linked =
          selected?.providerId === entry.providerId && selected.memoryId === entry.memoryId;
        return (
          <div
            key={`${entry.providerId}:${entry.memoryId}`}
            {...stylex.props(
              stylex.defaultMarker(),
              catalog.row,
              styles.record,
              surface.line,
              linked && surface.listRowSelected,
              index > 0 && surface.lineRuled
            )}
          >
            <Main
              type={onSelect ? 'button' : undefined}
              disabled={onSelect ? missing && !linked : undefined}
              onClick={onSelect ? () => onSelect(entry) : undefined}
              aria-pressed={onSelect ? linked : undefined}
              {...stylex.props(catalog.rowMain)}
            >
              <MemoryProviderLogo providerId={entry.providerId} brandColor decorative />
              <div {...stylex.props(catalog.body)}>
                <div {...stylex.props(catalog.titleLine)}>
                  <span {...stylex.props(catalog.name)}>{shown.name}</span>
                </div>
                {shown.description ? (
                  <span {...stylex.props(styles.description)} title={shown.description}>
                    {shown.description}
                  </span>
                ) : null}
                {missing ? (
                  <FormMessage tone="warning">{t('settings.memory.missing')}</FormMessage>
                ) : null}
              </div>
            </Main>
            <div {...stylex.props(catalog.actions, !onSelect && styles.recordActions)}>
              <div {...stylex.props(!onSelect && styles.recordStep)}>
                {assignedRoles.length > 0 ? (
                  <div {...stylex.props(styles.assignedRoles)}>
                    <span {...stylex.props(catalog.meta, styles.assignedLabel)}>
                      {t('settings.memory.assignedRoles')}
                    </span>
                    {assignedRoles.slice(0, SHOWN_ROLES).map((role) => (
                      <MemoryRoleAvatar
                        key={role.id}
                        role={role}
                        machineId={machineId ?? role.machineId}
                      />
                    ))}
                    {assignedRoles.length > SHOWN_ROLES ? (
                      <span
                        {...stylex.props(catalog.meta, styles.assignedMore)}
                        title={assignedRoles
                          .slice(SHOWN_ROLES)
                          .map((role) => role.name)
                          .join(t('settings.memory.assignedSeparator'))}
                      >
                        {t('settings.memory.assignedMore', {
                          count: assignedRoles.length - SHOWN_ROLES,
                        })}
                      </span>
                    ) : null}
                  </div>
                ) : onAssociateRole && !onSelect ? (
                  <Button
                    type="button"
                    size="small"
                    variant="secondary"
                    onClick={() => onAssociateRole(entry)}
                  >
                    {t('settings.memory.associateRole')}
                  </Button>
                ) : null}
              </div>
              {onSelect ? (
                <Button
                  type="button"
                  size="small"
                  variant={linked ? 'secondary' : 'ghost'}
                  disabled={missing && !linked}
                  aria-pressed={linked}
                  onClick={() => onSelect(entry)}
                >
                  {linked ? <Check size={14} /> : null}
                  {t(linked ? 'settings.memory.linked' : 'settings.memory.link')}
                </Button>
              ) : (
                <div {...stylex.props(styles.hoverPair, styles.actions)}>
                  <Button
                    type="button"
                    size="small"
                    variant="ghost"
                    icon
                    aria-label={t('settings.memory.editName', { name: shown.name })}
                    onClick={() => onEdit?.(entry)}
                  >
                    <Pencil size={14} />
                  </Button>
                  <Button
                    type="button"
                    size="small"
                    variant="ghost"
                    icon
                    aria-label={t('settings.memory.deleteName', { name: shown.name })}
                    onClick={() => onRemove?.(entry)}
                  >
                    <Trash2 size={14} />
                  </Button>
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Empty state showcasing supported memory providers behind Add memory. */
export function MemoryEmptyState({
  probing = false,
  canAdd = true,
  canCreateLodyMemory = false,
  onCreateLodyMemory,
  onSelectProvider,
  onAdd,
}: {
  probing?: boolean;
  canAdd?: boolean;
  canCreateLodyMemory?: boolean;
  onCreateLodyMemory?: () => void;
  onSelectProvider: (providerId: string) => void;
  onAdd: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div {...stylex.props(settingsRecordsCard)}>
      <div {...stylex.props(surface.emptyState)}>
        <div
          {...stylex.props(styles.emptyProviders)}
          aria-label={t('settings.memory.supportedProviders')}
        >
          {onCreateLodyMemory ? (
            <button
              type="button"
              disabled={!canCreateLodyMemory}
              onClick={onCreateLodyMemory}
              {...stylex.props(
                styles.providerChip,
                !canCreateLodyMemory && styles.providerChipDisabled
              )}
            >
              <MemoryProviderLogo
                providerId={LODY_MEMORY_PROVIDER_ID}
                brandColor
                decorative
                size="small"
              />
              <span>{t('settings.memory.lodyMemory.title', 'Lody Memory')}</span>
            </button>
          ) : null}
          {EXTERNAL_MEMORY_PROVIDERS.map((provider) => (
            <button
              key={provider.id}
              type="button"
              disabled={!canAdd}
              onClick={() => onSelectProvider(provider.id)}
              {...stylex.props(styles.providerChip, !canAdd && styles.providerChipDisabled)}
            >
              <MemoryProviderLogo providerId={provider.id} brandColor decorative size="small" />
              <span>{provider.name}</span>
            </button>
          ))}
        </div>
        <p {...stylex.props(surface.emptyStateTitle)}>{t('settings.memory.emptyState.title')}</p>
        <p {...stylex.props(surface.emptyStateDescription)}>
          {probing
            ? t('settings.memory.everme.checking')
            : t('settings.memory.emptyState.description')}
        </p>
        <div {...stylex.props(surface.emptyStateAction)}>
          <Button type="button" size="small" variant="secondary" disabled={!canAdd} onClick={onAdd}>
            <Plus {...stylex.props(catalog.icon)} />
            {t('settings.memory.add')}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** Unified list of configured memories on a machine (Global items + Role-scoped items). */
export function MemoryConfiguredList({
  machineId,
  items,
  onManageGlobal,
  onEditRole,
  onRemoveRole,
  onAssociateRole,
}: {
  machineId: MachineId;
  items: readonly MemoryListItem[];
  onManageGlobal: (providerId: string) => void;
  onEditRole: (entry: MemoryAssociation) => void;
  onRemoveRole: (entry: MemoryAssociation) => void;
  onAssociateRole?: (entry: MemoryAssociation) => void;
}) {
  const { t } = useTranslation();
  return (
    <Tooltip.Provider delay={200}>
      <div {...stylex.props(settingsRecordsCard)}>
        {items.map((item, index) => (
          <div
            key={item.key}
            {...stylex.props(
              stylex.defaultMarker(),
              catalog.row,
              styles.record,
              surface.line,
              index > 0 && surface.lineRuled
            )}
          >
            <div {...stylex.props(styles.itemRowBody)}>
              <span {...stylex.props(styles.itemLogoBox)} aria-hidden="true">
                <MemoryProviderLogo providerId={item.provider.id} brandColor decorative />
              </span>
              <div {...stylex.props(catalog.body)}>
                <div {...stylex.props(catalog.titleLine)}>
                  <span {...stylex.props(catalog.name, styles.itemName)}>{item.name}</span>
                  {item.kind === 'global' ? (
                    <Badge>{t('settings.memory.scope.global')}</Badge>
                  ) : (
                    <span {...stylex.props(styles.itemProviderTag)}>{item.provider.name}</span>
                  )}
                </div>
                {item.kind === 'global' ? (
                  <>
                    <span {...stylex.props(styles.description)}>
                      {item.account
                        ? `${item.account} · ${t('settings.memory.connectedAgentsCount', {
                            count: item.connectedAgents.length,
                          })}`
                        : t('settings.memory.connectedAgentsCount', {
                            count: item.connectedAgents.length,
                          })}
                    </span>
                    {!item.ready ? (
                      <FormMessage tone="warning">
                        {t(
                          [
                            `settings.memory.status.${item.provider.id}.${item.stage.kind}`,
                            `settings.memory.status.${item.stage.kind}`,
                          ],
                          { provider: item.provider.name }
                        )}
                      </FormMessage>
                    ) : null}
                  </>
                ) : (
                  <>
                    {item.description ? (
                      <span {...stylex.props(styles.description)} title={item.description}>
                        {item.description}
                      </span>
                    ) : null}
                    {item.missing ? (
                      <FormMessage tone="warning">{t('settings.memory.missing')}</FormMessage>
                    ) : null}
                  </>
                )}
              </div>
            </div>

            <div {...stylex.props(catalog.actions, styles.recordActions)}>
              {item.kind === 'global' ? (
                <>
                  <div
                    {...stylex.props(styles.connectedAgents)}
                    aria-label={t('settings.memory.connectedAgents')}
                  >
                    {item.connectedAgents.slice(0, SHOWN_AGENTS).map((agent) => (
                      <ConnectedAgentLogo
                        key={agent.agentType}
                        agent={agent}
                        providerId={item.provider.id}
                        providerName={item.provider.name}
                      />
                    ))}
                    {item.connectedAgents.length > SHOWN_AGENTS ? (
                      <span
                        {...stylex.props(catalog.meta, styles.assignedMore)}
                        title={item.connectedAgents
                          .slice(SHOWN_AGENTS)
                          .map((agent) => agent.displayName)
                          .join(t('settings.memory.assignedSeparator'))}
                      >
                        {t('settings.memory.assignedMore', {
                          count: item.connectedAgents.length - SHOWN_AGENTS,
                        })}
                      </span>
                    ) : null}
                  </div>
                  <Button
                    type="button"
                    size="small"
                    variant="secondary"
                    aria-label={t('settings.memory.manageName', { name: item.name })}
                    onClick={() => onManageGlobal(item.provider.id)}
                  >
                    {t('settings.memory.manage')}
                  </Button>
                </>
              ) : (
                <>
                  <div {...stylex.props(styles.recordStep)}>
                    {item.assignedRoles.length > 0 ? (
                      <div {...stylex.props(styles.assignedRoles)}>
                        <span {...stylex.props(catalog.meta, styles.assignedLabel)}>
                          {t('settings.memory.assignedRoles')}
                        </span>
                        {item.assignedRoles.slice(0, SHOWN_ROLES).map((role) => (
                          <MemoryRoleAvatar
                            key={role.id}
                            role={role}
                            machineId={machineId ?? role.machineId}
                          />
                        ))}
                        {item.assignedRoles.length > SHOWN_ROLES ? (
                          <span
                            {...stylex.props(catalog.meta, styles.assignedMore)}
                            title={item.assignedRoles
                              .slice(SHOWN_ROLES)
                              .map((role) => role.name)
                              .join(t('settings.memory.assignedSeparator'))}
                          >
                            {t('settings.memory.assignedMore', {
                              count: item.assignedRoles.length - SHOWN_ROLES,
                            })}
                          </span>
                        ) : null}
                      </div>
                    ) : onAssociateRole ? (
                      <Button
                        type="button"
                        size="small"
                        variant="secondary"
                        onClick={() => onAssociateRole(item.association)}
                      >
                        {t('settings.memory.associateRole')}
                      </Button>
                    ) : null}
                  </div>
                  <div {...stylex.props(styles.hoverPair, styles.actions)}>
                    {item.provider.createFields.length > 0 ? (
                      <Button
                        type="button"
                        size="small"
                        variant="ghost"
                        icon
                        aria-label={t('settings.memory.editName', { name: item.name })}
                        onClick={() => onEditRole(item.association)}
                      >
                        <Pencil size={14} />
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      size="small"
                      variant="ghost"
                      icon
                      aria-label={t('settings.memory.deleteName', { name: item.name })}
                      onClick={() => onRemoveRole(item.association)}
                    >
                      <Trash2 size={14} />
                    </Button>
                  </div>
                </>
              )}
            </div>
          </div>
        ))}
      </div>
    </Tooltip.Provider>
  );
}

const EXTERNAL_MEMORY_PROVIDERS: readonly MemoryProviderDescriptor[] = MEMORY_PROVIDERS.filter(
  (provider: MemoryProviderDescriptor) => !provider.supportsContentBrowse
);

const getRequiredExternalMemoryProvider = (id: string): MemoryProviderDescriptor => {
  const provider = EXTERNAL_MEMORY_PROVIDERS.find((entry) => entry.id === id);
  if (!provider) {
    throw new Error(`Missing memory provider descriptor: ${id}`);
  }
  return provider;
};

const NOWLEDGE_PROVIDER = getRequiredExternalMemoryProvider('nowledge-mem');
const EVERME_PROVIDER = getRequiredExternalMemoryProvider('everme');
const POWERCONTEXT_PROVIDER = getRequiredExternalMemoryProvider('powercontext');

/**
 * Mounts one controller per registered provider in a fixed hook order so every
 * provider shares the same runtime interface.
 */
function useRegisteredMemoryProviderControllers(options: {
  machineId: MachineId;
  online: boolean;
  supported: boolean;
  accountSupported: boolean;
  uninstallSupported: boolean;
  isLocalMachine: boolean;
  refreshToken: number;
}): readonly MemoryProviderController[] {
  const nowledgeController = useMemoryProviderController({
    ...options,
    provider: NOWLEDGE_PROVIDER,
  });
  const evermeController = useMemoryProviderController({ ...options, provider: EVERME_PROVIDER });
  const powercontextController = useMemoryProviderController({
    ...options,
    provider: POWERCONTEXT_PROVIDER,
  });
  return [nowledgeController, evermeController, powercontextController];
}

export function MemorySetting() {
  const { t } = useTranslation();
  const visibleMachineIndex = useVisibleMachineMetas();
  const { accessByMachineId } = visibleMachineIndex;
  const machines = useMemo(
    () => withoutEncryptedSharedMachines(visibleMachineIndex.machines, visibleMachineIndex),
    [visibleMachineIndex]
  );
  const localId = useAtomValue(localMachineIdAtom);
  const onlineIds = useOnlineMachineIds();
  const remote = useAppCapability('remoteMachines');
  const inPane = useInSettingsPane();
  const [selected, setSelected] = useRequestedMachineSelection({
    available: (machineId) => machines.has(machineId),
    fallback: localId ?? machines.keys().next().value ?? null,
  });
  const machineId = remote ? selected : localId;
  const pills = useMemo(
    () =>
      [...machines.values()]
        .map((machine) => ({
          id: machine.id,
          label: machine.name || machine.id,
          online: onlineIds.has(machine.id),
          private: !(accessByMachineId.get(machine.id)?.sharedWithTeam ?? false),
        }))
        .sort(
          (a, b) =>
            Number(b.id === localId) - Number(a.id === localId) ||
            Number(b.online) - Number(a.online) ||
            a.label.localeCompare(b.label)
        ),
    [machines, onlineIds, accessByMachineId, localId]
  );
  return (
    <div {...stylex.props(surface.container, styles.stack)}>
      <SettingsPageLead>{t('settings.memory.description')}</SettingsPageLead>
      {remote && !inPane ? (
        <MachinePills
          pills={pills}
          selectedId={machineId}
          onSelect={(id) => setSelected(id as MachineId)}
        />
      ) : null}
      {remote && inPane && pills.length > 1 ? (
        <SettingsLineTabs
          tabs={pills.map((pill) => ({
            ...pill,
            leading: (
              <span
                aria-hidden="true"
                {...stylex.props(styles.machineDot, pill.online && styles.machineDotOnline)}
              />
            ),
          }))}
          current={machineId ?? ''}
          onChange={(id) => setSelected(id as MachineId)}
          label={t('settings.agent.machineTabs.machine', 'Machine')}
        />
      ) : null}
      {machineId ? (
        <MachineMemories
          key={machineId}
          machineId={machineId}
          supported={machineSupportsMemoryProviders(machines.get(machineId))}
          accountSupported={machineSupportsAccountMemoryProviders(machines.get(machineId))}
          uninstallSupported={machineSupportsMemoryProviderUninstall(machines.get(machineId))}
          memoryReposSupported={machineSupportsMemoryRepos(machines.get(machineId))}
        />
      ) : (
        <p>{t('settings.memory.noMachine')}</p>
      )}
    </div>
  );
}

type DialogState =
  | { readonly kind: 'add'; readonly providerId?: string }
  | { readonly kind: 'edit'; readonly entry: MemoryAssociation };

function MachineMemories({
  machineId,
  supported,
  accountSupported,
  uninstallSupported,
  memoryReposSupported,
}: {
  machineId: MachineId;
  supported: boolean;
  accountSupported: boolean;
  uninstallSupported: boolean;
  memoryReposSupported: boolean;
}) {
  const { t } = useTranslation();
  const localId = useAtomValue(localMachineIdAtom);
  const associations = useMemoryAssociations(machineId);
  const { repos: lodyRepos } = useMemoryRepos();
  const { roles, synced } = useWorkspaceAgentRoles();
  const { openSettings } = useOpenSettings();
  const online = useMachineOnlineStatus(machineId) === 'online';
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [error, setError] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);
  const [createLodyTrigger, setCreateLodyTrigger] = useState(0);
  const [query, setQuery] = useState('');

  const machineIds = useMemo(() => [machineId], [machineId]);
  useMachineFlockAgentConfigsForMachineIds(machineIds);
  const agentConfigs = useAtomValue(getAgentConfigsByMachineAtomFamily(machineId));

  const controllers = useRegisteredMemoryProviderControllers({
    machineId,
    online,
    supported,
    accountSupported,
    uninstallSupported,
    isLocalMachine: machineId === localId,
    refreshToken,
  });

  const getAssignedRoles = (entry: MemoryAssociation) =>
    roles.filter((role) => {
      const memory = getAgentRoleTarget(role, machineId)?.runConfig.memory;
      return memory?.providerId === entry.providerId && memory.memoryId === entry.memoryId;
    });

  const items = buildMemoryListItems({
    controllers,
    associations: associations.entries,
    agentConfigs,
    getAssignedRoles,
  });
  const searchable = items.length > SETTINGS_MEMORY_SEARCH_THRESHOLD;
  const shownItems = searchable ? filterMemoryListItems(items, query) : items;
  const probing = controllers.some((controller) => controller.stage.kind === 'loading');
  const canOpenDialog = online && supported;
  const canCreateLodyMemory = online && memoryReposSupported;
  const hasLodyRepos = lodyRepos.length > 0;
  const openCreateLodyMemory = () => setCreateLodyTrigger((value) => value + 1);

  const addButton = (
    <Button
      type="button"
      size="small"
      variant="secondary"
      disabled={!canOpenDialog}
      onClick={() => setDialog({ kind: 'add' })}
    >
      <Plus {...stylex.props(catalog.icon)} />
      {t('settings.memory.add')}
    </Button>
  );

  const externalList =
    shownItems.length === 0 ? (
      <p {...stylex.props(catalog.meta)}>{t('settings.memory.noSearchResults')}</p>
    ) : (
      <MemoryConfiguredList
        machineId={machineId}
        items={shownItems}
        onManageGlobal={(providerId) => setDialog({ kind: 'add', providerId })}
        onEditRole={(entry) => setDialog({ kind: 'edit', entry })}
        onRemoveRole={async (entry) => {
          setError(false);
          try {
            await associations.remove(entry);
          } catch {
            setError(true);
          }
        }}
        onAssociateRole={synced ? () => openSettings('agent-roles', { machineId }) : undefined}
      />
    );

  return (
    <>
      <SettingsPageActions>
        {items.length > 0 || hasLodyRepos ? addButton : null}
        <Button
          type="button"
          size="small"
          variant="ghost"
          icon
          disabled={!canOpenDialog && !canCreateLodyMemory}
          aria-label={t('settings.memory.refresh')}
          onClick={() => setRefreshToken((value) => value + 1)}
        >
          <RefreshCw size={14} />
        </Button>
      </SettingsPageActions>

      {!online || !supported ? (
        <div {...stylex.props(styles.statusWithAction)}>
          <span {...stylex.props(catalog.meta)}>
            {t(!online ? 'settings.memory.offline' : 'settings.memory.unsupported')}
          </span>
          <MachineSettingsLink machineId={machineId} />
        </div>
      ) : null}

      {error ? <FormMessage tone="error">{t('settings.memory.saveError')}</FormMessage> : null}

      <LodyMemorySection
        selectedMachineId={machineId}
        selectedMachineOnline={online}
        selectedMachineSupported={memoryReposSupported}
        refreshToken={refreshToken}
        openCreateTrigger={createLodyTrigger}
      />

      {items.length === 0 ? (
        hasLodyRepos ? null : (
          <MemoryEmptyState
            probing={probing}
            canAdd={canOpenDialog}
            canCreateLodyMemory={canCreateLodyMemory}
            onCreateLodyMemory={openCreateLodyMemory}
            onSelectProvider={(providerId) => setDialog({ kind: 'add', providerId })}
            onAdd={() => setDialog({ kind: 'add' })}
          />
        )
      ) : hasLodyRepos ? (
        <div {...stylex.props(catalog.group)}>
          <p {...stylex.props(catalog.groupHeading)}>{t('settings.memory.dialog.providers')}</p>
          {searchable ? <MemorySearch value={query} onChange={setQuery} /> : null}
          {externalList}
        </div>
      ) : (
        <>
          {searchable ? <MemorySearch value={query} onChange={setQuery} /> : null}
          {externalList}
        </>
      )}

      {dialog ? (
        <MemoryProviderDialog
          machineId={machineId}
          controllers={controllers}
          associations={associations.entries}
          agentConfigs={agentConfigs}
          initialProviderId={dialog.kind === 'edit' ? dialog.entry.providerId : dialog.providerId}
          entry={dialog.kind === 'edit' ? dialog.entry : undefined}
          onCreateLodyMemory={openCreateLodyMemory}
          lodyMemoryDisabled={!canCreateLodyMemory}
          lodyMemoryUnsupported={online && !memoryReposSupported}
          lodyMemoryActive={hasLodyRepos}
          onClose={() => setDialog(null)}
          onRefresh={() => setRefreshToken((value) => value + 1)}
          save={async (entry, edit) => {
            await (edit ? associations.edit : associations.link)(entry);
          }}
        />
      ) : null}
    </>
  );
}

export function MemoryProviderStatus({
  provider,
  online,
  supported,
  busy,
  result,
  machineId,
}: {
  provider: ProviderDefinition;
  online: boolean;
  supported: boolean;
  busy: boolean;
  result?: MemoryProviderResponse;
  machineId?: MachineId;
}) {
  const { t } = useTranslation();
  if (!online)
    return (
      <div {...stylex.props(styles.statusWithAction)}>
        <span {...stylex.props(catalog.meta)}>{t('settings.memory.offline')}</span>
        {machineId ? <MachineSettingsLink machineId={machineId} /> : null}
      </div>
    );
  if (!supported)
    return (
      <div {...stylex.props(styles.statusWithAction)}>
        <span {...stylex.props(catalog.meta)}>{t('settings.memory.unsupported')}</span>
        {machineId ? <MachineSettingsLink machineId={machineId} /> : null}
      </div>
    );
  if (busy) return <Spinner size="small" />;
  if (result?.status === 'ready') return null;
  return (
    <div {...stylex.props(styles.stack)}>
      <span {...stylex.props(catalog.meta)}>
        {t(
          [
            `settings.memory.status.${provider.id}.${result?.status ?? 'error'}`,
            `settings.memory.status.${result?.status ?? 'error'}`,
          ],
          { provider: provider.name }
        )}
      </span>
      {result?.status === 'not_installed' && provider.installUrl ? (
        <span {...stylex.props(styles.installAction)}>
          <Button
            type="button"
            variant="secondary"
            onClick={() => void openExternalUrl(provider.installUrl!)}
          >
            {t([`settings.memory.install.${provider.id}`, 'settings.memory.install'])}
          </Button>
        </span>
      ) : null}
    </div>
  );
}

const ROLE_MEMORY_SEARCH_THRESHOLD = 6;
function isSameMemory(entry: MemoryBinding, value: MemoryBinding) {
  return entry.providerId === value.providerId && entry.memoryId === value.memoryId;
}

export function RoleMemoryPicker({
  machineId,
  value,
  onChange,
  onAddMemory,
}: {
  machineId: MachineId;
  value?: MemoryBinding;
  onChange: (value?: MemoryBinding) => void;
  onAddMemory?: () => void;
}) {
  const { t } = useTranslation();
  const { entries: saved } = useMemoryAssociations(machineId);
  const { repos } = useMemoryRepos();
  const { machines } = useVisibleMachineMetas();
  const supported = machineSupportsMemoryProviders(machines.get(machineId));
  const [query, setQuery] = useState('');
  const [pinned] = useState(value);
  const reachableRepos = useMemo(() => {
    const matching = repos.filter(
      (repo) =>
        repo.storage.kind === 'cloud' ||
        (repo.storage.kind === 'local' && repo.storage.machineId === machineId)
    );
    if (!pinned || pinned.providerId !== LODY_MEMORY_PROVIDER_ID) return matching;
    return [
      ...matching.filter((repo) => repo.id === pinned.memoryId),
      ...matching.filter((repo) => repo.id !== pinned.memoryId),
    ];
  }, [repos, machineId, pinned]);
  const entries = useMemo(
    () =>
      pinned
        ? [
            ...saved.filter((entry) => isSameMemory(entry, pinned)),
            ...saved.filter((entry) => !isSameMemory(entry, pinned)),
          ]
        : saved,
    [saved, pinned]
  );
  const totalCount = reachableRepos.length + entries.length;
  const activeQuery = totalCount > ROLE_MEMORY_SEARCH_THRESHOLD ? query : '';
  const shownRepos = useMemo(() => {
    const needle = activeQuery.trim().toLowerCase();
    if (!needle) return reachableRepos;
    return reachableRepos.filter((repo) =>
      [repo.name, repo.id, repo.description ?? ''].some((field) =>
        field.toLowerCase().includes(needle)
      )
    );
  }, [reachableRepos, activeQuery]);
  const roleProviders = useMemo(
    () =>
      EXTERNAL_MEMORY_PROVIDERS.filter(
        (provider) =>
          isRoleScopedMemoryProvider(provider.id) &&
          entries.some((entry) => entry.providerId === provider.id)
      ),
    [entries]
  );
  return (
    <div {...stylex.props(styles.stack)}>
      <span {...stylex.props(catalog.meta)}>{t('settings.memory.rolePromptHint')}</span>
      {value ? (
        <div {...stylex.props(styles.unlinkRow)}>
          <Button type="button" size="small" variant="ghost" onClick={() => onChange(undefined)}>
            {t('settings.memory.unlink')}
          </Button>
        </div>
      ) : null}
      {totalCount > ROLE_MEMORY_SEARCH_THRESHOLD ? (
        <MemorySearch value={query} onChange={setQuery} />
      ) : null}
      {totalCount === 0 ? (
        <div {...stylex.props(styles.stack)}>
          <p {...stylex.props(catalog.meta)}>{t('settings.memory.emptyRole')}</p>
          {onAddMemory ? (
            <Button type="button" size="small" variant="secondary" onClick={onAddMemory}>
              {t('settings.memory.addMemory', 'Add a memory')}
            </Button>
          ) : null}
        </div>
      ) : (
        <>
          {shownRepos.length > 0 ? (
            <RoleLodyMemoryList
              repos={shownRepos}
              selected={value}
              onSelect={(repo) =>
                onChange(
                  value &&
                    value.providerId === LODY_MEMORY_PROVIDER_ID &&
                    value.memoryId === repo.id
                    ? undefined
                    : { providerId: LODY_MEMORY_PROVIDER_ID, memoryId: repo.id }
                )
              }
            />
          ) : roleProviders.length === 0 ? (
            <p {...stylex.props(catalog.meta)}>{t('settings.memory.noSearchResults')}</p>
          ) : null}
          {roleProviders.map((provider) => (
            <RoleProviderMemories
              key={provider.id}
              machineId={machineId}
              provider={provider}
              entries={entries.filter((entry) => entry.providerId === provider.id)}
              supported={supported}
              query={activeQuery}
              suppressEmptySearch={shownRepos.length > 0}
              value={value}
              onChange={onChange}
            />
          ))}
        </>
      )}
    </div>
  );
}

function RoleLodyMemoryList({
  repos,
  selected,
  onSelect,
}: {
  repos: readonly MemoryRepoDoc[];
  selected?: MemoryBinding;
  onSelect: (repo: MemoryRepoDoc) => void;
}) {
  const { t } = useTranslation();
  const cloudMemory = useAppCapability('cloudMemory');
  return (
    <div {...stylex.props(settingsRecordsCard)}>
      {repos.map((repo, index) => {
        const linked =
          selected?.providerId === LODY_MEMORY_PROVIDER_ID && selected.memoryId === repo.id;
        const isCloud = repo.storage.kind === 'cloud';
        return (
          <div
            key={repo.id}
            {...stylex.props(
              catalog.row,
              styles.record,
              surface.line,
              linked && surface.listRowSelected,
              index > 0 && surface.lineRuled
            )}
          >
            <button
              type="button"
              data-lody-memory-option={repo.id}
              aria-pressed={linked}
              onClick={() => onSelect(repo)}
              {...stylex.props(catalog.rowMain)}
            >
              <MemoryProviderLogo providerId={LODY_MEMORY_PROVIDER_ID} brandColor decorative />
              <div {...stylex.props(catalog.body)}>
                <div {...stylex.props(catalog.titleLine)}>
                  <span {...stylex.props(catalog.name)}>{repo.name}</span>
                  {cloudMemory || isCloud ? (
                    <Badge
                      icon={
                        isCloud ? (
                          <Cloud {...stylex.props(styles.badgeIcon)} />
                        ) : (
                          <HardDrive {...stylex.props(styles.badgeIcon)} />
                        )
                      }
                    >
                      {isCloud
                        ? t('memoryPicker.storageCloud', 'Cloud')
                        : t('memoryPicker.storageLocal', 'Local')}
                    </Badge>
                  ) : null}
                </div>
                {repo.description ? (
                  <span {...stylex.props(styles.description)} title={repo.description}>
                    {repo.description}
                  </span>
                ) : null}
              </div>
            </button>
            <div {...stylex.props(catalog.actions)}>
              <Button
                type="button"
                size="small"
                variant={linked ? 'secondary' : 'ghost'}
                aria-pressed={linked}
                onClick={() => onSelect(repo)}
              >
                {linked ? <Check size={14} /> : null}
                {t(linked ? 'settings.memory.linked' : 'settings.memory.link')}
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function RoleProviderMemories({
  machineId,
  provider,
  entries,
  supported,
  query,
  suppressEmptySearch = false,
  value,
  onChange,
}: {
  machineId: MachineId;
  provider: ProviderDefinition;
  entries: MemoryAssociation[];
  supported: boolean;
  query: string;
  suppressEmptySearch?: boolean;
  value?: MemoryBinding;
  onChange: (value?: MemoryBinding) => void;
}) {
  const { t } = useTranslation();
  const online = useMachineOnlineStatus(machineId) === 'online';
  const state = useMemoryProvider(machineId, provider.id, online && supported);
  const shown = filterMemories(entries, state.result, query);
  return (
    <>
      {!online || !supported || (state.result && state.result.status !== 'ready') ? (
        <MemoryProviderStatus
          provider={provider}
          online={online}
          supported={supported}
          busy={false}
          result={state.result}
        />
      ) : null}
      {entries.length && !shown.length ? (
        suppressEmptySearch ? null : (
          <p {...stylex.props(catalog.meta)}>{t('settings.memory.noSearchResults')}</p>
        )
      ) : (
        <MemoryAssociationList
          entries={shown}
          inventory={state.result}
          selected={value}
          onSelect={(entry) =>
            onChange(
              value && isSameMemory(entry, value)
                ? undefined
                : { providerId: entry.providerId, memoryId: entry.memoryId }
            )
          }
        />
      )}
    </>
  );
}
