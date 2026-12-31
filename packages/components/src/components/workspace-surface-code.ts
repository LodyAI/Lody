import { loadSettingsModal, settingsPanelLoaders } from './settings/settings-code';
import { preloadTodayPinnedColumn } from './today/today-pinned-column-code';

export function* workspaceSurfaceCode({
  mobile,
  electron,
}: {
  mobile: boolean;
  electron: boolean;
}): Iterable<() => Promise<unknown>> {
  if (mobile) {
    yield () => import('./mobile/mobile-workspace-layout');
    yield () => import('./mobile/mobile-workspace-stack');
    yield () => import('./files/mobile-project-file-browser');
  } else {
    yield loadSettingsModal;
    yield preloadTodayPinnedColumn;
    yield* settingsPanelLoaders;
  }
  if (electron && !mobile) {
    yield () => import('./terminal/terminal-dock');
    yield () => import('./today/today-companion');
  }
  yield () => import('./ai-gui/markdown-renderer');
  // Narrow to Streamdown so Rollup can tree-shake unused LaTeX helpers containing Safari < 16.4 lookbehind regexes.
  yield () => import('@lobehub/streamdown').then(({ Streamdown }) => Streamdown);
  yield () => import('./settings/emoji-picker-panel');
  yield () => import('./settings/open-source-attributions-content');
  yield () => import('./settings/usage-calendar-visualization');
  yield () => import('./settings/usage-share-image-dialog');
  // Electron can load bundled viewers from disk on first use. Keep their code
  // out of chat-only renderers for the lifetime of each workspace window.
  if (!electron) {
    yield () => import('./sessions/session-monaco-text-viewer');
    yield () => import('./sessions/session-file-docx-renderer');
    yield () => import('./sessions/session-file-xlsx-renderer');
    yield () => import('./sessions/session-file-pptx-renderer');
    yield () => import('./sessions/session-file-pdf-preview');
  }
}
