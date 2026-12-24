import * as stylex from '@stylexjs/stylex';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Dialog } from '@lody/ui/dialog';
import { Field } from '@lody/ui/field';
import { Input } from '@lody/ui/input';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { refreshLocalWorkspaces } from '../../providers/local-platform-provider';
import { localWorkspaceErrorText } from './local-workspace-error';
import { isSyncedFolder } from './synced-folder';

const styles = stylex.create({
  field: { display: 'flex', flexDirection: 'column', gap: space[2] },
  body: { display: 'flex', flexDirection: 'column', gap: space[4] },
  location: { display: 'flex', alignItems: 'center', gap: space[2] },
  path: {
    flexGrow: 1,
    minWidth: 0,
    overflowWrap: 'anywhere',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
  },
  hint: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  error: { color: colors.destructive },
});

/** Creates a workspace in a new folder. `onCreated` gets its id, which is also its slug. */
export function LocalWorkspaceCreateDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (workspaceId: string) => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [parent, setParent] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName('');
    setError(null);
    void getIpcServices()?.localWorkspaces.defaultParent().then(setParent);
  }, [open]);

  const create = async () => {
    const services = getIpcServices();
    if (!services || !name.trim() || creating) return;
    setCreating(true);
    setError(null);
    try {
      const workspace = await services.localWorkspaces.create({
        name: name.trim(),
        ...(parent ? { parent } : {}),
      });
      await refreshLocalWorkspaces();
      onOpenChange(false);
      onCreated(workspace.workspaceId);
    } catch (cause) {
      console.error('Failed to create a local workspace', cause);
      setError(localWorkspaceErrorText(cause, t));
    } finally {
      setCreating(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content data-testid="local-workspace-create">
        <Dialog.Header>
          <Dialog.Title>{t('localWorkspace.create.title')}</Dialog.Title>
          <Dialog.Description>{t('localWorkspace.create.description')}</Dialog.Description>
        </Dialog.Header>
        <div {...stylex.props(styles.body)}>
          <div {...stylex.props(styles.field)}>
            <Field.Label htmlFor="local-workspace-name">
              {t('organization.workspaceName')}
            </Field.Label>
            <Input
              id="local-workspace-name"
              value={name}
              maxLength={100}
              autoFocus
              disabled={creating}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) void create();
              }}
            />
          </div>
          <div {...stylex.props(styles.field)}>
            <Field.Label>{t('localWorkspace.create.location')}</Field.Label>
            <div {...stylex.props(styles.location)}>
              <span data-testid="local-workspace-parent" {...stylex.props(styles.path)}>
                {parent}
              </span>
              <Button
                size="small"
                variant="secondary"
                disabled={creating}
                onClick={() => {
                  void getIpcServices()
                    ?.localWorkspaces.chooseParent()
                    .then((chosen) => {
                      if (chosen) setParent(chosen);
                    });
                }}
              >
                {t('localWorkspace.create.choose')}
              </Button>
            </div>
            {parent && isSyncedFolder(parent) ? (
              <p role="status" {...stylex.props(styles.hint)}>
                {t('localWorkspace.create.syncedFolder')}
              </p>
            ) : null}
          </div>
          {error ? (
            <p role="alert" {...stylex.props(styles.hint, styles.error)}>
              {error}
            </p>
          ) : null}
        </div>
        <Dialog.Footer>
          <Button variant="secondary" disabled={creating} onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button disabled={creating || !name.trim()} onClick={() => void create()}>
            {creating ? t('common.creating') : t('localWorkspace.create.submit')}
          </Button>
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog.Root>
  );
}
