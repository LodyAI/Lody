import { useAtomValue } from 'jotai';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useProtectedMemberRole } from './use-protected-member-role';

/** Whether to offer inviting people to the open workspace. An encrypted one refuses all but
 * its owner and admins; a role that is not known yet hides nothing. */
export function useMayInvite(): boolean {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const verified = useProtectedMemberRole(runtime?.protectedMemberRole);
  return verified !== 'member' && verified !== 'guest';
}
