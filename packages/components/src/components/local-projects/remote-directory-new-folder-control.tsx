import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { FolderPlus } from 'lucide-react';
import { Button } from '@lody/ui/button';
import { Input, type InputProps } from '@lody/ui/input';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { Spinner } from '@/ui/spinner';
import {
  canAddProjectsToPickerMachine,
  describeCreateDirectoryError,
  type RemoteDirectoryPickerController,
} from './use-remote-directory-picker';

const styles = stylex.create({
  control: { display: 'flex', flexDirection: 'column', gap: space[2], marginBottom: space[2] },
  form: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space[2] },
  input: { flexGrow: 1, minWidth: '120px' },
  icon: { width: '16px', height: '16px', flexShrink: 0 },
  error: { margin: 0, color: colors.destructive, fontSize: text.footnoteSize },
  visuallyHidden: {
    position: 'absolute',
    width: '1px',
    height: '1px',
    padding: 0,
    margin: '-1px',
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
    borderWidth: 0,
  },
});

/** Compact, on-demand entry point for creating a directory in the current location. */
export function RemoteDirectoryNewFolderAction({
  controller: c,
}: {
  controller: RemoteDirectoryPickerController;
}) {
  const { t } = useTranslation();
  if (
    !canAddProjectsToPickerMachine(c.selectedMachine) ||
    !c.selectedMachine?.supportsCreateDirectory
  )
    return null;

  const label = t('localProjects.add.newFolder', 'New folder');
  return (
    <Button
      type="button"
      variant="ghost"
      size="small"
      icon
      title={label}
      aria-label={label}
      disabled={!c.canCreateFolder}
      onClick={c.startNewFolder}
    >
      <FolderPlus {...stylex.props(styles.icon)} />
      <span {...stylex.props(styles.visuallyHidden)}>{label}</span>
    </Button>
  );
}

/** The name being typed: Escape leaves it, and a failed creation keeps the text. */
export function NewFolderNameInput({
  controller: c,
  errorId,
  ...rest
}: {
  controller: RemoteDirectoryPickerController;
  errorId: string;
} & Pick<InputProps, 'size' | 'controlHeight' | 'xstyle'>) {
  const { t } = useTranslation();
  return (
    <Input
      {...rest}
      value={c.folderName}
      onChange={(event) => c.setFolderName(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          c.cancelNewFolder();
        }
      }}
      placeholder={t('localProjects.add.folderName', 'Folder name')}
      aria-label={t('localProjects.add.folderName', 'Folder name')}
      aria-invalid={!!c.createError}
      aria-describedby={c.createError ? errorId : undefined}
      autoFocus
      disabled={c.creating}
    />
  );
}

/** Mobile's creation form, shown only after the user invokes the compact action. */
export function RemoteDirectoryNewFolderControl({
  controller: c,
}: {
  controller: RemoteDirectoryPickerController;
}) {
  const { t } = useTranslation();
  const errorId = useId();
  if (
    !canAddProjectsToPickerMachine(c.selectedMachine) ||
    !c.selectedMachine?.supportsCreateDirectory
  )
    return null;
  if (!c.newFolderOpen) return null;

  return (
    <div {...stylex.props(styles.control)}>
      <form
        {...stylex.props(styles.form)}
        onSubmit={(event) => {
          event.preventDefault();
          void c.createFolder();
        }}
      >
        <div {...stylex.props(styles.input)}>
          <NewFolderNameInput controller={c} errorId={errorId} />
        </div>
        {/* No outer edge, which would stand it taller than the field and Create. */}
        <Button type="button" variant="ghost" onClick={c.cancelNewFolder} disabled={c.creating}>
          {t('common.cancel', 'Cancel')}
        </Button>
        <Button type="submit" disabled={!c.canCreateFolder || !c.folderName.trim()}>
          {c.creating ? <Spinner {...stylex.props(styles.icon)} /> : null}
          {t('localProjects.add.createFolder', 'Create')}
        </Button>
      </form>
      {c.createError ? (
        <p id={errorId} role="alert" {...stylex.props(styles.error)}>
          {describeCreateDirectoryError(c.createError.code, c.createError.message, t)}
        </p>
      ) : null}
    </div>
  );
}
