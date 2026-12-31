import type { E2eeRuntimeStatus } from '@lody/platform';

/** Only a personal device of an owner or admin, still holding its credential, may read or
 * answer join requests and change members. The status comes from the host's verified ledger. */
export const mayManageMembers = <
  Status extends Pick<E2eeRuntimeStatus, 'deviceKind' | 'hasDeviceCredential' | 'memberRole'>,
>(
  status: Status
): status is Status & { memberRole: 'owner' | 'admin' } =>
  status.deviceKind === 'personal' &&
  status.hasDeviceCredential === true &&
  (status.memberRole === 'owner' || status.memberRole === 'admin');
