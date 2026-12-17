import {
  LODY_MEMORY_PROVIDER_ID,
  isLodyMemoryBinding,
  type MachineId,
  type MemoryBinding,
  type MemoryRepoDoc,
} from '@lody/shared';
import { Badge, Button, Input, Spinner } from '@lody/ui';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import {
  control,
  corner,
  duration,
  ease,
  focus,
  radius,
  space,
  text,
} from '@lody/ui/tokens/scales.stylex';
import * as stylex from '@stylexjs/stylex';
import { Check, Cloud, HardDrive, Plus } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MemoryProviderLogo } from '@/components/settings/memory-provider-logo';
import { useMemoryRepos } from '@/hooks/use-memory-catalog';
import { useAppCapability } from '@/lib/app-platform';

export interface MemoryBindingPickerProps {
  readonly value: MemoryBinding | null | undefined;
  readonly onChange: (next: MemoryBinding | undefined) => void;
  readonly allowClear?: boolean;
  readonly machineId?: MachineId | null;
  readonly disabled?: boolean;
  readonly onCreateNew?: (name: string) => Promise<void>;
}

const RING = `inset 0 0 0 ${focus.ringWidth} ${colors.accent}`;

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    minWidth: 0,
  },
  list: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    overflow: 'hidden',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
  },
  row: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    width: '100%',
    minWidth: 0,
    margin: 0,
    paddingInline: space[3],
    paddingBlock: space[2],
    borderWidth: 0,
    borderStyle: 'none',
    backgroundColor: {
      default: 'transparent',
      ':hover': colors.hoverFill,
      ':disabled': 'transparent',
    },
    color: colors.label,
    fontFamily: 'inherit',
    textAlign: 'start',
    cursor: { default: 'pointer', ':disabled': 'default' },
    opacity: { default: 1, ':disabled': control.disabledOpacity },
    outlineStyle: 'none',
    boxShadow: { default: 'none', ':focus-visible': RING },
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  rowRuled: {
    boxShadow: {
      default: `inset 0 1px 0 ${colors.separator}`,
      ':focus-visible': RING,
    },
  },
  rowSelected: {
    backgroundColor: {
      default: colors.selectedFill,
      ':hover': colors.selectedFill,
    },
  },
  rowBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    flexGrow: 1,
    minWidth: 0,
  },
  titleLine: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
  },
  name: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0,
  },
  usage: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  checkSlot: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '16px',
    height: '16px',
    flexShrink: 0,
    color: colors.accent,
  },
  badgeIcon: {
    width: '100%',
    height: '100%',
  },
  note: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    margin: 0,
    paddingInline: space[3],
    paddingBlock: space[3],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  footer: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    minWidth: 0,
  },
  createForm: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
    flexGrow: 1,
  },
  createInput: {
    flexGrow: 1,
    minWidth: 0,
  },
  error: {
    margin: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.destructive,
  },
});

function sortReposForMachine(
  repos: readonly MemoryRepoDoc[],
  machineId: MachineId | null | undefined
): MemoryRepoDoc[] {
  if (!machineId) return repos.slice();
  const rank = (repo: MemoryRepoDoc): number => {
    if (repo.storage.kind === 'cloud') return 0;
    return repo.storage.machineId === machineId ? 0 : 1;
  };
  return repos.slice().sort((left, right) => {
    const diff = rank(left) - rank(right);
    return diff !== 0 ? diff : left.name.localeCompare(right.name);
  });
}

/** Single-select picker for binding one Lody Memory repository to a Bot or Role. */
export function MemoryBindingPicker({
  value,
  onChange,
  allowClear = false,
  machineId,
  disabled = false,
  onCreateNew,
}: MemoryBindingPickerProps) {
  const { t } = useTranslation();
  const { repos, usageByRepoId, loaded } = useMemoryRepos();
  const cloudMemory = useAppCapability('cloudMemory');
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [creatingBusy, setCreatingBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const selectedId = isLodyMemoryBinding(value) ? value.memoryId : null;
  const orderedRepos = useMemo(() => sortReposForMachine(repos, machineId), [machineId, repos]);

  const formatUsage = (memoryId: string): string => {
    const usage = usageByRepoId.get(memoryId);
    const botCount = usage?.bots.length ?? 0;
    const roleCount = usage?.roles.length ?? 0;
    const parts: string[] = [];
    if (botCount > 0) {
      parts.push(
        botCount === 1
          ? t('memoryPicker.botSingle', '1 Bot')
          : t('memoryPicker.botPlural', '{{count}} Bots', { count: botCount })
      );
    }
    if (roleCount > 0) {
      parts.push(
        roleCount === 1
          ? t('memoryPicker.roleSingle', '1 Role')
          : t('memoryPicker.rolePlural', '{{count}} Roles', { count: roleCount })
      );
    }
    return parts.length > 0 ? parts.join(' · ') : t('memoryPicker.unused', 'Not linked');
  };

  const handleCreate = async () => {
    if (!onCreateNew || creatingBusy) return;
    const trimmed = newName.trim();
    if (!trimmed) return;
    setCreatingBusy(true);
    setCreateError(null);
    try {
      await onCreateNew(trimmed);
      setCreating(false);
      setNewName('');
    } catch (error) {
      setCreateError(
        error instanceof Error
          ? error.message
          : t('memoryPicker.createFailed', 'Could not create memory repository.')
      );
    } finally {
      setCreatingBusy(false);
    }
  };

  const showUnlink = allowClear && value != null;
  const showFooter = Boolean(onCreateNew) || showUnlink;

  return (
    <div data-memory-picker="" {...stylex.props(styles.root)}>
      <div
        role="radiogroup"
        aria-label={t('memoryPicker.label', 'Lody Memory repositories')}
        {...stylex.props(styles.list)}
      >
        {!loaded && orderedRepos.length === 0 ? (
          <div {...stylex.props(styles.note)}>
            <Spinner size="small" />
            <span>{t('common.loading', 'Loading...')}</span>
          </div>
        ) : orderedRepos.length === 0 ? (
          <p {...stylex.props(styles.note)}>
            {t('memoryPicker.empty', 'No Lody Memory repositories yet.')}
          </p>
        ) : (
          orderedRepos.map((repo, index) => {
            const selected = selectedId === repo.id;
            const isCloud = repo.storage.kind === 'cloud';
            const otherMachine =
              repo.storage.kind === 'local' &&
              Boolean(machineId) &&
              repo.storage.machineId !== machineId;
            return (
              <button
                key={repo.id}
                type="button"
                role="radio"
                aria-checked={selected}
                data-memory-option={repo.id}
                data-selected={selected ? '' : undefined}
                disabled={disabled}
                onClick={() => onChange({ providerId: LODY_MEMORY_PROVIDER_ID, memoryId: repo.id })}
                {...stylex.props(
                  styles.row,
                  index > 0 && styles.rowRuled,
                  selected && styles.rowSelected
                )}
              >
                <MemoryProviderLogo
                  providerId={LODY_MEMORY_PROVIDER_ID}
                  brandColor={selected}
                  decorative
                  size="small"
                />
                <span {...stylex.props(styles.rowBody)}>
                  <span {...stylex.props(styles.titleLine)}>
                    <span {...stylex.props(styles.name)}>{repo.name}</span>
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
                    {otherMachine ? (
                      <Badge tone="warning">
                        {t('memoryPicker.otherMachine', 'Other machine')}
                      </Badge>
                    ) : null}
                  </span>
                  <span {...stylex.props(styles.usage)}>{formatUsage(repo.id)}</span>
                </span>
                <span aria-hidden="true" {...stylex.props(styles.checkSlot)}>
                  {selected ? <Check size={14} /> : null}
                </span>
              </button>
            );
          })
        )}
      </div>

      {showFooter ? (
        <div {...stylex.props(styles.footer)}>
          {onCreateNew ? (
            creating ? (
              <div {...stylex.props(styles.createForm)}>
                <Input
                  size="small"
                  autoFocus
                  data-memory-new-repo-input=""
                  xstyle={styles.createInput}
                  value={newName}
                  disabled={disabled || creatingBusy}
                  placeholder={t('memoryPicker.newMemoryPlaceholder', 'Memory name')}
                  aria-label={t('memoryPicker.newMemory', 'New memory')}
                  onChange={(event) => setNewName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      void handleCreate();
                    } else if (event.key === 'Escape') {
                      setCreating(false);
                      setNewName('');
                      setCreateError(null);
                    }
                  }}
                />
                <Button
                  type="button"
                  size="small"
                  variant="primary"
                  data-memory-new-repo-submit=""
                  disabled={disabled || creatingBusy || !newName.trim()}
                  onClick={() => void handleCreate()}
                >
                  {t('common.create', 'Create')}
                </Button>
                <Button
                  type="button"
                  size="small"
                  variant="ghost"
                  disabled={creatingBusy}
                  onClick={() => {
                    setCreating(false);
                    setNewName('');
                    setCreateError(null);
                  }}
                >
                  {t('common.cancel', 'Cancel')}
                </Button>
              </div>
            ) : (
              <Button
                type="button"
                size="small"
                variant="ghost"
                data-memory-new-repo=""
                disabled={disabled}
                onClick={() => {
                  setCreating(true);
                  setCreateError(null);
                }}
              >
                <Plus size={14} />
                {t('memoryPicker.newMemory', 'New memory')}
              </Button>
            )
          ) : (
            <span />
          )}

          {showUnlink ? (
            <Button
              type="button"
              size="mini"
              variant="ghost"
              data-memory-unlink=""
              disabled={disabled || creatingBusy}
              onClick={() => onChange(undefined)}
            >
              {t('memoryPicker.unlink', 'Unlink')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {createError ? (
        <p role="alert" {...stylex.props(styles.error)}>
          {createError}
        </p>
      ) : null}
    </div>
  );
}
