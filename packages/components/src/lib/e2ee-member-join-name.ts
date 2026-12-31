import type { TFunction } from 'i18next';
import type { MemberJoinRequest } from './e2ee-member-join-trust';

/** The name the account gave itself. Only the check of the link says who really asks. */
export const memberJoinName = (t: TFunction, request: MemberJoinRequest): string =>
  request.applicantName || request.applicantEmail || t('e2ee.team.applicant');
