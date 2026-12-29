/// <reference types="vite/client" />

declare const __BUILD_DATE__: string;
declare const __GIT_COMMIT__: string;
declare const __APP_VERSION__: string;

interface ImportMetaEnv {
  readonly VITE_LODY_PLATFORM: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
