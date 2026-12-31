/// <reference types="vite/client" />

// Build-time constants injected by electron.vite.config.ts
declare const __BUILD_DATE__: string
declare const __GIT_COMMIT__: string
declare const __APP_VERSION__: string
declare const __LODY_REQUIRE_CANONICAL_WASM__: boolean | undefined

interface ImportMetaEnv {
  readonly VITE_SERVER_URL: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

// Read by the embedded Devframe Hub script when it opens its own connection.
declare var __DEVFRAME_CONNECTION_AUTH_TOKEN__: string | undefined
