import i18next from 'i18next';
import { isMacOSElectronRenderer } from './electron';
import { getIpcServices } from './electron-ipc-client';
import { toast } from './toast';

/**
 * Tells the user which dropped files could not be read and what restores
 * access. On macOS the lasting fix is the per-app data toggle under Privacy &
 * Security › Files & Folders, which macOS adds after the first refusal and
 * never offers as a prompt, so the toast links straight to that pane.
 */
export function reportUnreadableDroppedFiles(files: readonly File[]): void {
  if (files.length === 0) return;
  const ipc = isMacOSElectronRenderer() ? getIpcServices() : null;
  const names = files.map((file) => file.name).join(', ');
  toast.error(i18next.t('sessions.droppedFileUnreadable', "Couldn't read {{names}}", { names }), {
    description: ipc
      ? i18next.t(
          'sessions.droppedFileUnreadableMacHint',
          "macOS blocked access to another app's data. Drag it in again, paste it instead, or allow Lody under Privacy & Security › Files & Folders."
        )
      : i18next.t(
          'sessions.droppedFileUnreadableHint',
          'The source app did not allow reading it. Drag it in again or paste it instead.'
        ),
    action: ipc
      ? {
          label: i18next.t('sessions.droppedFileOpenSettings', 'Open System Settings'),
          onClick: () => void ipc.app.openFilesAndFoldersSettings(),
        }
      : undefined,
  });
}
