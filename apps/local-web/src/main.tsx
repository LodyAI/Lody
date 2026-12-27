import { createRoot } from 'react-dom/client';
import { RouterProvider } from '@tanstack/react-router';
import { Provider } from 'jotai';
import { configureLoroWasmBudget } from '@lody/shared/loro-wasm-budget';
import { createRouter } from '@lody/components/router';
import { preloadMainLayout } from '@lody/components/components/preloaded-main-layout';
import {
  detectBrowserLanguage,
  fallbackLanguage,
  initI18n,
  readStoredLanguagePreference,
} from '@lody/components/i18n';
import { languageAtom } from '@lody/components/atoms/settings';
import { jotaiStore } from '@lody/components/lib';
import { renderBootFailure } from '@lody/components/lib/boot-failure';
import { installClientLog } from '@lody/components/lib/client-log';
import { installResizeObserverLoopErrorHandler } from '@lody/components/lib/resize-observer';
import { ErrorBoundary } from '@/components/error-boundary';
import '@lody/components/style/index.css';
import { localAuthClient } from './local-auth';
import { installWebIpcBridge } from './web-ipc-bridge';

const stopClientDiagnostics = installClientLog();
import.meta.hot?.dispose(stopClientDiagnostics);
installResizeObserverLoopErrorHandler();

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Missing #root element.');
}

const buildInfo: Record<string, string> = {
  Runtime: 'local-web',
  Build: typeof __GIT_COMMIT__ === 'string' ? __GIT_COMMIT__ : 'unknown',
  BuildDate: typeof __BUILD_DATE__ === 'string' ? __BUILD_DATE__ : 'unknown',
};

let appMounted = false;
let bootFailureShown = false;

function showBootFailure(error: unknown): void {
  if (bootFailureShown) return;
  bootFailureShown = true;
  renderBootFailure(rootElement!, error, {
    buildInfo,
    onReload: () => window.location.reload(),
  });
}

window.addEventListener('error', (event) => {
  if (!appMounted) {
    showBootFailure(event.error ?? new Error(event.message || 'Uncaught boot error'));
  }
});

window.addEventListener('unhandledrejection', (event) => {
  if (!appMounted) {
    showBootFailure(event.reason ?? new Error('Unhandled boot promise rejection'));
  }
});

async function bootstrap(): Promise<void> {
  configureLoroWasmBudget();
  const bridge = await installWebIpcBridge();
  window.addEventListener('beforeunload', () => bridge.dispose(), { once: true });
  import.meta.hot?.dispose(() => bridge.dispose());

  const storedLanguage = readStoredLanguagePreference();
  const detectedLanguage = storedLanguage ?? detectBrowserLanguage();
  const bootLanguage = detectedLanguage ?? fallbackLanguage;

  void preloadMainLayout().catch((error) => {
    console.warn('[Lody Local Web] Workspace layout preload failed', error);
  });

  await initI18n(bootLanguage);
  if (!storedLanguage && detectedLanguage) {
    jotaiStore.set(languageAtom, detectedLanguage);
  }

  const router = createRouter({
    authClient: localAuthClient,
  });

  appMounted = true;
  createRoot(rootElement!).render(
    <ErrorBoundary name="AppRoot" variant="page" showErrorDetails>
      <Provider store={jotaiStore}>
        <RouterProvider router={router} />
      </Provider>
    </ErrorBoundary>
  );
}

void bootstrap().catch(showBootFailure);
