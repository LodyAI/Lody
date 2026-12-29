import { type ComponentProps, type ReactElement, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { tooltip as tooltipTokens } from '@lody/ui/tooltip/tooltip.tokens.stylex';
import { Copy, Folder, MessageSquarePlus, MessageSquareShare, PencilLine } from 'lucide-react';

import { WorktreeIcon } from '@/components/icons/worktree-icon';
import { Menu } from '@/ui/menu';
import { Tooltip } from '@/ui/armed-overlays';

const styles = stylex.create({
  descriptionTooltip: {
    [tooltipTokens.text]: 'var(--text-xs)',
    [tooltipTokens.leading]: 'var(--leading-snug)',
    [tooltipTokens.maxWidth]: 'calc(var(--spacing) * 64)',
  },
  pendingStatus: {
    fontSize: 'var(--text-xs)',
    lineHeight: 'var(--text-xs--line-height)',
    color: 'hsl(var(--muted-foreground) / 1)',
  },
});

export type SessionForkDestination = 'shared' | 'new-session' | 'new-worktree';

/** `hidden` means the project cannot offer a worktree fork. */
export type SessionForkWorktreeAvailability = 'hidden' | 'available' | 'checking';

type Translate = (key: string, fallback: string) => string;

export type SessionForkDestinationOption = {
  id: SessionForkDestination;
  label: string;
  /** What the destination does; shown in a hover tooltip, not inline. */
  description: string;
  /** Transient state shown inline (a disabled row cannot raise a tooltip). */
  status?: string;
  disabled: boolean;
};

// "Workspace" names the whole multi-session environment in Lody, so the
// same-directory destination is named for what it creates: a new tab.
export function getSessionForkDestinationOptions(
  t: Translate,
  worktreeAvailability: SessionForkWorktreeAvailability,
  destinationOptions?: { newSessionAvailable?: boolean }
): SessionForkDestinationOption[] {
  const options: SessionForkDestinationOption[] = [
    {
      id: 'shared',
      label: t('sessions.forkDestination.newTab', 'Fork to new tab'),
      description: t(
        'sessions.forkDestination.newTabHint',
        'Opens a new tab in this session that works in the same directory, sharing its files and uncommitted changes.'
      ),
      disabled: false,
    },
  ];
  if (destinationOptions?.newSessionAvailable) {
    options.push({
      id: 'new-session',
      label: t('sessions.forkDestination.newSession', 'Fork to new session'),
      description: t(
        'sessions.forkDestination.newSessionHint',
        'Starts a separate top-level session with the conversation history up to this point.'
      ),
      disabled: false,
    });
  }
  if (worktreeAvailability === 'hidden') return options;
  const checking = worktreeAvailability === 'checking';
  options.push({
    id: 'new-worktree',
    label: t('sessions.forkDestination.newWorktree', 'Fork to new worktree'),
    description: t(
      'sessions.forkDestination.newWorktreeHint',
      'Starts a new session in a separate Git worktree from the latest committed HEAD. Uncommitted changes stay here.'
    ),
    status: checking
      ? t('sessions.forkDestination.newWorktreeChecking', 'Checking Git status…')
      : undefined,
    disabled: checking,
  });
  return options;
}

/**
 * Explains a fork destination on hover, beside its row. Width-capped so a long
 * explanation wraps instead of stretching across the conversation.
 */
export function SessionForkOptionTooltip({
  description,
  side = 'right',
  children,
}: {
  description: string;
  side?: 'top' | 'bottom' | 'left' | 'right';
  children: ReactElement;
}) {
  return (
    <Tooltip.Provider>
      <Tooltip.Root>
        <Tooltip.Trigger delay={400} render={children} />
        <Tooltip.Content
          side={side}
          sideOffset={8}
          className={stylex.props(styles.descriptionTooltip).className}
        >
          {description}
        </Tooltip.Content>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

function DestinationRow({
  testId,
  icon,
  label,
  description,
  status,
  disabled,
  onSelect,
}: {
  testId?: string;
  icon: ComponentProps<typeof Menu.Item>['icon'];
  label: string;
  description: string;
  status?: string;
  disabled: boolean;
  onSelect: () => void;
}) {
  const row = (
    <Menu.Item
      data-testid={testId}
      icon={icon}
      disabled={disabled}
      endContent={
        status ? <span {...stylex.props(styles.pendingStatus)}>{status}</span> : undefined
      }
      onClick={onSelect}
    >
      {label}
    </Menu.Item>
  );
  return disabled ? (
    row
  ) : (
    <SessionForkOptionTooltip description={description}>{row}</SessionForkOptionTooltip>
  );
}

export function SessionForkDestinationList({
  worktreeAvailability,
  newSessionAvailable = false,
  onSelect,
  onForkAsText,
  onCopyContext,
  onEditInFork,
  nativeForkAvailable = true,
}: {
  onForkAsText?: () => void;
  onCopyContext?: () => void;
  onEditInFork?: () => void;
  nativeForkAvailable?: boolean;
  worktreeAvailability: SessionForkWorktreeAvailability;
  newSessionAvailable?: boolean;
  onSelect: (destination: SessionForkDestination) => void;
}) {
  const { t } = useTranslation();
  const options = getSessionForkDestinationOptions(t, worktreeAvailability, {
    newSessionAvailable,
  });
  return (
    <>
      {nativeForkAvailable &&
        options.map((option) => (
          <DestinationRow
            key={option.id}
            testId={`fork-destination-${option.id}`}
            icon={
              option.id === 'new-worktree'
                ? WorktreeIcon
                : option.id === 'new-session'
                  ? MessageSquarePlus
                  : Folder
            }
            label={option.label}
            description={option.description}
            status={option.status}
            disabled={option.disabled}
            onSelect={() => onSelect(option.id)}
          />
        ))}
      {onEditInFork && (
        <DestinationRow
          testId="fork-edit-draft"
          icon={PencilLine}
          label={t('sessions.forkDestination.editDraft', 'Edit in a new tab')}
          description={t(
            'sessions.forkDestination.editDraftHint',
            'Start after the previous reply with this text in a draft. The original conversation and files stay unchanged.'
          )}
          disabled={false}
          onSelect={onEditInFork}
        />
      )}
      {(onForkAsText || onCopyContext) && (nativeForkAvailable || onEditInFork) && (
        <Menu.Separator />
      )}
      {onForkAsText && (
        <DestinationRow
          testId="fork-as-text"
          icon={MessageSquareShare}
          label={t('sessions.forkAsText.action', 'Fork conversation as text')}
          description={t(
            'sessions.forkAsText.hint',
            'Starts a new conversation with the history through this message attached as text. You can switch project and agent. File changes aren’t carried over.'
          )}
          disabled={false}
          onSelect={onForkAsText}
        />
      )}
      {onCopyContext && (
        <DestinationRow
          testId="fork-copy-context"
          icon={Copy}
          label={t('sessions.copyContextMarkdown', 'Copy context as Markdown')}
          description={t(
            'sessions.copyContextMarkdownHint',
            'Copy the conversation through this message'
          )}
          disabled={false}
          onSelect={onCopyContext}
        />
      )}
    </>
  );
}

export function SessionForkDestinationMenu({
  children,
  open,
  onOpenChange,
  worktreeAvailability,
  newSessionAvailable = false,
  disabled = false,
  onSelect,
  tooltip,
  onForkAsText,
  onCopyContext,
  onEditInFork,
  nativeForkAvailable,
  side = 'top',
  align = 'start',
}: {
  children: ReactElement;
  onForkAsText?: () => void;
  onCopyContext?: () => void;
  onEditInFork?: () => void;
  nativeForkAvailable?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  worktreeAvailability: SessionForkWorktreeAvailability;
  newSessionAvailable?: boolean;
  disabled?: boolean;
  onSelect: (destination: SessionForkDestination) => void;
  tooltip?: string;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
}) {
  const { t } = useTranslation();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isControlled = open !== undefined;
  const resolvedOpen = isControlled ? open : uncontrolledOpen;
  const tooltipLabel = tooltip ?? t('sessions.forkSession', 'Fork session');

  const handleOpenChange = (next: boolean) => {
    if (disabled) return;
    if (!isControlled) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  return (
    <Menu.Root open={resolvedOpen} onOpenChange={handleOpenChange}>
      <Tooltip.Provider>
        <Tooltip.Root open={resolvedOpen ? false : undefined}>
          <Tooltip.Trigger
            delay={500}
            render={<Menu.Trigger render={children} disabled={disabled} />}
          />
          <Tooltip.Content>{tooltipLabel}</Tooltip.Content>
        </Tooltip.Root>
      </Tooltip.Provider>
      <Menu.Content align={align} side={side} sideOffset={6}>
        <SessionForkDestinationList
          worktreeAvailability={worktreeAvailability}
          newSessionAvailable={newSessionAvailable}
          nativeForkAvailable={nativeForkAvailable}
          onForkAsText={onForkAsText}
          onCopyContext={onCopyContext}
          onEditInFork={onEditInFork}
          onSelect={onSelect}
        />
      </Menu.Content>
    </Menu.Root>
  );
}
