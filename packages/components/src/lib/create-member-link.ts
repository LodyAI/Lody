import type { E2eeWorkspaceRuntime } from '@lody/platform';
import { generateMemberLinkSecret } from '@lody/e2ee-client/member';
import { saveMemberInviteLink } from './e2ee-member-offer';
import { memberInvitationUrl } from './member-invitation-url';

/** Makes a team link. Its secret stays on this device, which alone can check later that a
 * request really came through the link. */
export async function createMemberLink(
  runtime: Partial<Pick<E2eeWorkspaceRuntime, 'createMemberInvitation'>>,
  workspaceId: string
) {
  const offer = await runtime.createMemberInvitation!({ workspaceId, mode: 'link' });
  const linkSecret = generateMemberLinkSecret();
  saveMemberInviteLink(offer, linkSecret);
  return { offer, url: memberInvitationUrl(offer, linkSecret) };
}
