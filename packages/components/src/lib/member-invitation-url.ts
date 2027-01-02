import type { E2eeMemberOffer } from '@lody/cloud-api';
import { getAppShareUrl } from './app-location';
import { memberJoinPath } from './e2ee-member-offer';

export const memberInvitationUrl = (offer: E2eeMemberOffer, linkSecret?: string) =>
  getAppShareUrl(memberJoinPath(offer, linkSecret));
