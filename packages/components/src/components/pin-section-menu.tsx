import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { FolderInput, FolderPlus } from 'lucide-react';
import {
  getServerNow,
  PIN_SECTION_NAME_MAX_LENGTH,
  type PinSection,
  type SessionMeta,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { colors as uiColors } from '@lody/ui/tokens/colors.stylex';
import { text as uiText } from '@lody/ui/tokens/scales.stylex';
import { ContextMenu } from '@/ui/armed-overlays';
import { Dialog } from '@/ui/dialog';
import { Menu } from '@/ui/menu';
import { isImeComposingKeyboardEvent } from '@/lib/ime';
import { resolveSessionStatusGroup } from '@/lib/sidebar-status-group';
import { toast } from '@/lib/toast';
import { themeSpace as appSpace } from '../style/theme-scale.stylex';
import { DEFAULT_PIN_SECTION_KEY } from './pinned-rows-dnd';

/** Row and header menu entries for moving a conversation into a pin section. */
export type SidebarPinSectionMenu = {
  /** Sections in display order; `null` is the default section. */
  sections: readonly { id: string | null; name: string }[];
  /** `null` = default "Pinned", `string` = custom section, `undefined` = not in any pin section. */
  currentSectionId?: string | null;
  onMove: (itemId: string, sectionId: string | null) => void;
  /** Absent when the viewer cannot create sections. */
  onCreate?: (itemId: string) => void;
  labels: { moveToSection: string; newSection: string };
};

export type PinSectionNameDialogTarget =
  | { kind: 'create'; moveItemId?: string }
  | { kind: 'rename'; sectionId: string; initialName: string };

/**
 * Resolve which pin section a conversation currently occupies:
 * `null` for the default "Pinned" section, the section ID for a known custom
 * section, or `undefined` when it is not in any pin section (unpinned, later,
 * settled, or pointing at a missing/deleted section).
 */
export function resolveSessionPinSectionId(
  session: Pick<
    SessionMeta,
    | 'lastMessageAt'
    | 'createdAt'
    | 'status'
    | 'snoozedUntil'
    | 'settledAt'
    | 'focusRestoredAt'
    | 'isPinned'
    | 'pinSectionId'
  >,
  sections: readonly Pick<PinSection, 'id'>[],
  nowMs: number = getServerNow()
): string | null | undefined {
  const group = resolveSessionStatusGroup(session, nowMs);
  if (session.isPinned !== true || (group !== 'focus' && group !== 'named')) {
    return undefined;
  }
  if (!session.pinSectionId) return null;
  return sections.some((section) => section.id === session.pinSectionId)
    ? session.pinSectionId
    : undefined;
}

export function SessionRowPinSectionSubmenu({
  itemId,
  menu,
  currentSectionId,
}: {
  itemId: string;
  menu: SidebarPinSectionMenu;
  currentSectionId: string | null | undefined;
}) {
  return (
    <ContextMenu.Submenu>
      <ContextMenu.SubmenuTrigger icon={FolderInput}>
        {menu.labels.moveToSection}
      </ContextMenu.SubmenuTrigger>
      <ContextMenu.SubmenuContent xstyle={styles.submenu}>
        {menu.sections.map((section) => (
          <ContextMenu.Item
            key={section.id ?? DEFAULT_PIN_SECTION_KEY}
            disabled={section.id === currentSectionId}
            onClick={() => menu.onMove(itemId, section.id)}
          >
            {section.name}
          </ContextMenu.Item>
        ))}
        {menu.onCreate ? (
          <>
            <ContextMenu.Separator />
            <ContextMenu.Item icon={FolderPlus} onClick={() => menu.onCreate?.(itemId)}>
              {menu.labels.newSection}
            </ContextMenu.Item>
          </>
        ) : null}
      </ContextMenu.SubmenuContent>
    </ContextMenu.Submenu>
  );
}

export function SessionHeaderPinSectionSubmenu({
  itemId,
  menu,
  currentSectionId,
  xstyle,
}: {
  itemId: string;
  menu: SidebarPinSectionMenu;
  currentSectionId: string | null | undefined;
  xstyle?: stylex.StyleXStyles;
}) {
  return (
    <Menu.Submenu>
      <Menu.SubmenuTrigger xstyle={xstyle} icon={FolderInput}>
        {menu.labels.moveToSection}
      </Menu.SubmenuTrigger>
      <Menu.Content minWidth={180}>
        {menu.sections.map((section) => (
          <Menu.Item
            key={section.id ?? DEFAULT_PIN_SECTION_KEY}
            disabled={section.id === currentSectionId}
            onClick={() => menu.onMove(itemId, section.id)}
          >
            {section.name}
          </Menu.Item>
        ))}
        {menu.onCreate ? (
          <>
            <Menu.Separator />
            <Menu.Item icon={FolderPlus} onClick={() => menu.onCreate?.(itemId)}>
              {menu.labels.newSection}
            </Menu.Item>
          </>
        ) : null}
      </Menu.Content>
    </Menu.Submenu>
  );
}

export function PinSectionNameDialog({
  target,
  onClose,
  onSubmit,
}: {
  target: PinSectionNameDialogTarget | null;
  onClose: () => void;
  onSubmit: (name: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const initialName = target?.kind === 'rename' ? target.initialName : '';
  const [draft, setDraft] = useState(initialName);
  const [saving, setSaving] = useState(false);
  const [openFor, setOpenFor] = useState<PinSectionNameDialogTarget | null>(null);
  if (target !== openFor) {
    // Reset the field whenever the dialog opens for a new target.
    setOpenFor(target);
    setDraft(initialName);
    setSaving(false);
  }
  const name = draft.trim();
  const submit = async () => {
    if (!name || saving) return;
    try {
      setSaving(true);
      await onSubmit(name);
      onClose();
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog.Root
      open={target !== null}
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <Dialog.Content xstyle={styles.nameDialog}>
        <Dialog.Header xstyle={styles.nameDialogHeader}>
          <Dialog.Title>
            {target?.kind === 'rename'
              ? t('sidebar.pinSections.renameTitle', 'Rename Section')
              : t('sidebar.pinSections.createTitle', 'New Section')}
          </Dialog.Title>
        </Dialog.Header>
        <div {...stylex.props(styles.nameDialogBody)}>
          <Input
            autoFocus
            value={draft}
            disabled={saving}
            maxLength={PIN_SECTION_NAME_MAX_LENGTH}
            placeholder={t('sidebar.pinSections.namePlaceholder', 'Section name')}
            aria-label={t('sidebar.pinSections.namePlaceholder', 'Section name')}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !isImeComposingKeyboardEvent(event)) {
                event.preventDefault();
                void submit();
              }
            }}
          />
        </div>
        <Dialog.Footer xstyle={styles.nameDialogFooter}>
          <Button variant="secondary" size="small" onClick={onClose} disabled={saving}>
            {t('common.cancel', 'Cancel')}
          </Button>
          <Button size="small" onClick={() => void submit()} disabled={saving || !name}>
            {t('common.save', 'Save')}
          </Button>
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog.Root>
  );
}

const styles = stylex.create({
  submenu: { minWidth: '180px' },
  nameDialog: {
    maxWidth: '24rem',
    gap: 0,
    overflow: 'hidden',
    padding: { default: 0, '@media (min-width: 640px)': 0 },
  },
  nameDialogHeader: {
    paddingInline: { default: appSpace[4], '@media (min-width: 640px)': appSpace[5] },
    paddingBlock: appSpace[4],
    paddingRight: { default: appSpace[12], '@media (min-width: 640px)': appSpace[12] },
    textAlign: 'start',
  },
  nameDialogTitle: { fontSize: uiText.bodySize, lineHeight: uiText.bodyLeading },
  nameDialogBody: {
    paddingInline: { default: appSpace[4], '@media (min-width: 640px)': appSpace[5] },
    paddingBlock: appSpace[4],
  },
  nameDialogFooter: {
    backgroundColor: uiColors.secondaryBackground,
    paddingInline: { default: appSpace[4], '@media (min-width: 640px)': appSpace[5] },
    paddingBlock: appSpace[3],
  },
});
