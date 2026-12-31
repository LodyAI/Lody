import { managementFailureKind } from './e2ee-actionable-failure';

/** Why a change to the team did not go through, as a locale key. `unconfirmed` is for a surface
 * that says the same whether the network or something else kept the answer away. */
export function teamChangeFailureKey(error: unknown, unconfirmed?: string): string {
  const kind = managementFailureKind(error);
  if (kind === 'unauthorized' || kind === 'conflict') return `e2ee.team.error.${kind}`;
  return (
    unconfirmed ??
    (kind === 'generic' ? 'e2ee.team.error.actionFailed' : 'e2ee.team.error.actionNetwork')
  );
}
