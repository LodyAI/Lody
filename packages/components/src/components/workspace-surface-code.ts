import { loadSettingsModal } from './settings/settings-code';

export function* workspaceSurfaceCode({
  mobile,
  electron,
}: {
  mobile: boolean;
  electron: boolean;
}): Iterable<() => Promise<unknown>> {
  yield () => import('./settings/emoji-picker-panel');
  yield () => import('./settings/open-source-attributions-content');
  yield () => import('./settings/usage-calendar-visualization');
  yield () => import('./settings/usage-share-image-dialog');
  yield () => import('./ai-gui/markdown-renderer');
  yield () => import('@lobehub/streamdown');
  yield () => import('./sessions/session-monaco-text-viewer');
  yield () => import('./sessions/session-file-docx-renderer');
  yield () => import('./sessions/session-file-xlsx-renderer');
  yield () => import('./sessions/session-file-pptx-renderer');
  yield () => import('./sessions/session-file-pdf-preview');
  if (mobile) {
    yield () => import('./mobile/mobile-workspace-layout');
    yield () => import('./mobile/mobile-workspace-stack');
    yield () => import('./files/mobile-project-file-browser');
  } else {
    yield loadSettingsModal;
    yield () => import('./today/today-pinned-column');
  }
  if (electron && !mobile) {
    yield () => import('./terminal/terminal-dock');
    yield () => import('./today/today-companion');
  }
}
