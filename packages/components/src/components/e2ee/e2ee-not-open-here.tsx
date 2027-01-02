import { useTranslation } from 'react-i18next';
import { useAllowedMemberJoin } from '@/hooks/use-allowed-member-join';

/** The line under a workspace of the switcher that is not open on this device: another device
 * has to let this one in first, unless it was allowed to join and only has to finish. */
export function E2eeNotOpenHere({
  workspaceId,
  device,
}: {
  workspaceId: string;
  device: 'phone' | 'computer';
}) {
  const { t } = useTranslation();
  const allowed = useAllowedMemberJoin(workspaceId);
  return t(`e2ee.notOpenHere.${allowed ? 'ready' : device}`);
}
