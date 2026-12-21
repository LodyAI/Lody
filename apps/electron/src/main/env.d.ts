interface ImportMetaEnv {
  readonly VITE_LODY_RELEASE_CHANNEL?: string
  readonly VITE_CONVEX_SITE_URL?: string
  readonly VITE_CONVEX_DEPLOY_URL?: string
  readonly VITE_SERVER_URL?: string
  readonly VITE_SITE_URL?: string
  readonly VITE_ELECTRON_UPDATE_URL?: string
  readonly VITE_ELECTRON_UPDATE_CHANNEL?: string
  readonly VITE_PUBLIC_POSTHOG_KEY?: string
  readonly VITE_PUBLIC_POSTHOG_HOST?: string
  readonly VITE_LODY_ENV?: string
  readonly VITE_LODY_PLATFORM?: string
  readonly VITE_LORO_STREAMS_BASE_URL?: string
  readonly VITE_LORO_STREAMS_WS_ENABLED?: string
  readonly VITE_LODY_STREAMS_PILOT?: string
  readonly VITE_IROH_RELAYS?: string
  readonly VITE_IROH_RELAY_TOKEN?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
