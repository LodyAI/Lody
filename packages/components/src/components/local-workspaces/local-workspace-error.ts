import type { TFunction } from 'i18next';

const KEYS = {
  LOCAL_WORKSPACE_EXISTS: 'localWorkspace.error.exists',
  LOCAL_WORKSPACE_MISSING: 'localWorkspace.error.missing',
  LOCAL_WORKSPACE_IN_USE: 'localWorkspace.error.inUse',
  LOCAL_WORKSPACE_ALREADY_OPEN: 'localWorkspace.error.alreadyOpen',
  LOCAL_WORKSPACE_MOVED: 'localWorkspace.error.moved',
} as const;

/** The daemon puts a stable code in front of its message; IPC adds its own prefix. */
export function localWorkspaceErrorText(error: unknown, t: TFunction): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = (Object.keys(KEYS) as (keyof typeof KEYS)[]).find((item) =>
    new RegExp(`\\b${item}\\b`).test(message)
  );
  return code ? t(KEYS[code]) : t('localWorkspace.error.other', { detail: message });
}
