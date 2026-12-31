import type { E2eeMemberReplies } from '@lody/cloud-api';
import { verifyMemberJoinRequestMac } from '@lody/e2ee-client/member';
import { joiningDeviceId } from './e2ee-joining-device';
import { readMemberInviteLinkSecret } from './e2ee-member-offer';

export type MemberJoinRequest = E2eeMemberReplies['pending']['items'][number];
type MemberJoinTrust = 'verified' | 'tampered' | 'unverified';

/** What this device can tell about a request. Only the device that made the link holds its
 * secret: there a request either came through the link or it did not. Every other device
 * cannot tell, and its owner compares the code of the joining device instead: without one,
 * nobody is let in. */
export function classifyMemberJoinTrust(
  workspaceId: string,
  request: MemberJoinRequest
): MemberJoinTrust {
  const { offer } = request;
  const linkSecret = offer?.token ? readMemberInviteLinkSecret(workspaceId, offer.token) : null;
  if (!linkSecret) return joiningDeviceId(request.keyPackageHex) ? 'unverified' : 'tampered';
  if (!offer.genesisHash) return 'tampered';
  return verifyMemberJoinRequestMac({
    linkSecret,
    workspaceId: request.workspaceId,
    genesisHash: offer.genesisHash,
    token: offer.token,
    keyPackageHex: request.keyPackageHex,
    requestMac: request.requestMac,
  })
    ? 'verified'
    : 'tampered';
}
