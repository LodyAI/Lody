import { atom } from 'jotai';

/** The agents that were allowed on this computer but do not run the workspace yet: `late` once
 * nothing checks for them by itself any more. Written only by the mounted offer, after the host
 * confirmed the admission, so it tells what to wait for and never grants anything. */
export const localAgentStartAtom = atom<{
  workspaceId: string;
  state: 'starting' | 'late';
} | null>(null);
