import { isLocalWorkspaceId } from '@lody/shared/platform-kind';
import { createStore } from '@lody/platform';
import { createContext, useContext } from 'react';
import { isLocalAppPlatform } from './app-platform';

/** Which provider tree the root route mounts. */
export type AppComposition = 'local' | 'cloud';

export const AppCompositionContext = createContext<AppComposition | null>(null);

/**
 * Whether this tree shows local workspaces. Not `usePlatform().kind`: product previews
 * nest another platform inside the tree that owns the workspaces.
 */
export function useIsLocalComposition(): boolean {
  const composition = useContext(AppCompositionContext);
  return composition === null ? isLocalAppPlatform() : composition === 'local';
}

/** The cloud desktop on the Rust engine opens local workspaces next to cloud ones. */
export function localWorkspacesSupported(): boolean {
  return typeof window !== 'undefined' && window.__LODY_LOCAL_WORKSPACES__ === true;
}

/**
 * Chosen from the page, not from the build: one app opens both kinds of workspace. A local
 * workspace's slug is its id. Pages without a workspace stay local until someone signs in,
 * so nothing reaches a server before that.
 */
export function resolveAppComposition(input: {
  pathname: string;
  signedIn: boolean;
  signInRequested: boolean;
  lastOpenedLocal: boolean;
}): AppComposition {
  const root = input.pathname.split('/')[1] ?? '';
  if (isLocalWorkspaceId(root)) return 'local';
  if (root === 'onboarding') return input.signedIn || input.signInRequested ? 'cloud' : 'local';
  if (root === '') return input.signedIn && !input.lastOpenedLocal ? 'cloud' : 'local';
  return 'cloud';
}

/** Set by the onboarding's sign-in button; the cloud login screen then starts right away. */
export const signInRequestStore = createStore<'none' | 'requested' | 'started'>('none');

const LAST_LOCAL_WORKSPACE_KEY = 'lody:lastLocalWorkspace';

export function readLastLocalWorkspace(): string | null {
  try {
    return localStorage.getItem(LAST_LOCAL_WORKSPACE_KEY);
  } catch {
    return null;
  }
}

/** `null` once a cloud workspace is opened or someone signs in. */
export function writeLastLocalWorkspace(workspaceId: string | null): void {
  try {
    if (workspaceId === null) localStorage.removeItem(LAST_LOCAL_WORKSPACE_KEY);
    else localStorage.setItem(LAST_LOCAL_WORKSPACE_KEY, workspaceId);
  } catch {
    // The app then opens its default workspace.
  }
}
