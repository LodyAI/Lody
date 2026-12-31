import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  getLocalProjectFolderName,
  LOCAL_PROJECT_NAME_MAX_LENGTH,
  normalizeLocalProjectName,
  type LocalProjectMeta,
} from '@lody/shared';
import { Input } from '@lody/ui/input';
import { isImeComposingKeyboardEvent } from '@/lib/ime';
import { runConfirmedAction } from '@/lib/run-confirmed-action';

/**
 * A local project's display name. Enter or leaving the field saves it, Escape drops
 * the edit, and an emptied field goes back to the folder's name.
 */
export function LocalProjectNameField({
  project,
  disabled = false,
  onRename,
}: {
  readonly project: Pick<LocalProjectMeta, 'name' | 'rootPath'>;
  readonly disabled?: boolean;
  readonly onRename: (name: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  // What the field shows instead of the stored name: the edit, then the saved name
  // until its row arrives.
  const [draft, setDraft] = useState<string | null>(null);
  const discardRef = useRef(false);
  const folderName = getLocalProjectFolderName(project.rootPath);

  const commit = async () => {
    if (discardRef.current || draft === null) {
      discardRef.current = false;
      setDraft(null);
      return;
    }
    const name = normalizeLocalProjectName(draft) ?? folderName;
    if (name === project.name) {
      setDraft(null);
      return;
    }
    setDraft(name);
    await runConfirmedAction(t, () => onRename(name), {
      failureTitle: t('workspace.projects.renameFailed', "Couldn't rename the project"),
    });
    setDraft((current) => (current === name ? null : current));
  };

  return (
    <Input
      value={draft ?? project.name}
      maxLength={LOCAL_PROJECT_NAME_MAX_LENGTH}
      placeholder={folderName}
      disabled={disabled}
      aria-label={t('workspace.projects.name', 'Name')}
      data-local-project-name=""
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(event) => {
        if (isImeComposingKeyboardEvent(event)) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          event.currentTarget.blur();
        } else if (event.key === 'Escape' && draft !== null) {
          // The first Escape belongs to the edit, not to the settings window.
          event.preventDefault();
          event.stopPropagation();
          discardRef.current = true;
          event.currentTarget.blur();
        }
      }}
    />
  );
}
