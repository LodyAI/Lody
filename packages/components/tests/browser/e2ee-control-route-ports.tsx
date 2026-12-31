import { createContext, createElement, type ReactNode } from 'react';
import type { PlatformE2eeWorkspaces } from '@lody/platform';

/** Browser equivalent of the owning route suite's injected platform and display ports.
 * The route, retirement owner and signed-ledger verification remain production code. */
export const fixture = {
  workspaceId: 'control-reader-workspace',
  accountId: 'synthetic-account',
  genesisHash: '',
  port: undefined as PlatformE2eeWorkspaces | undefined,
  checkpoints: [] as number[],
  modes: [] as string[],
};
const noop = () => {};
export const desktopWindowId = () => '';
export const readEncryptedLocalIdentity = () => null;
export const isE2eeMemberRemoved = () => false;
export const e2eeAccessLoss = () => null;
export const retainEncryptedWorkspaceCleanup = noop;
export const resumeEncryptedWorkspaceCleanup = async () => {};
export const createFileRoute = () => (options: { component: () => ReactNode }) => ({
  options,
  useParams: () => ({ workspaceId: fixture.workspaceId }),
});
export const useNavigate = () => noop;
export const useSetAtom = () => noop;
// The recovery switch is off here, so the page offers no backup restore.
export const useAtomValue = () => false;
export const e2eeRecoveryVaultFeatureEnabledAtom = {};
export const getIpcServices = () => undefined;
// Matches the recovery switch above: no passkey recovery port.
export const useRecoveryPort = () => null;
export const useE2eeRecoverySection = () => undefined;
export const useE2eeDeviceNotes = () => new Map();
export const useBrowserRecovery = () => undefined;
export const useDocumentVisible = () => true;
export const useIsHandheldScanner = () => false;
export const useNameList = () => (items: readonly { name: string }[]) =>
  items.map(({ name }) => name).join(', ');
export const setE2eeWorkspaceAccess = noop;
export const useEncryptedWorkspaceAccess = () => ({ unopened: [] });
export const toast = { success: noop };
export const useLocalDeviceLabel = () => undefined;
export const isElectronRenderer = () => false;
export const lacksWasmCrypto = () => false;
export const isNativeAppShell = () => false;
export const setWorkspaceContextAtom = {};
export const mintAdmittedWorkspaceTicket = (input: {
  accountId: string;
  slug: string;
  workspaceId: string;
  hasDeviceCredential: boolean;
  hasCurrentKey: boolean;
}) =>
  input.hasDeviceCredential && input.hasCurrentKey
    ? {
        accountId: input.accountId,
        slug: input.slug,
        workspaceId: input.workspaceId,
      }
    : null;
export const runtimeInitializingAtom = {};
export const useE2eeAccountId = () => fixture.accountId;
export const usePlatform = () => ({ e2eeWorkspaces: fixture.port });
export const usePlatformSession = () => ({
  status: 'authenticated',
  user: { id: fixture.accountId },
});
export const usePlatformWorkspaces = () => ({ status: 'ready', workspaces: [] });
// No other workspace here, so "Workspaces" has no ordinary workspace to return to.
export const getPreferredOrdinaryWorkspaceSlug = () => null;
export const readPreferredWorkspaceSlug = () => null;
export const isNavigableWorkspaceSlug = () => false;
export const recordE2eeArrival = noop;
export const useTranslation = () => ({ t: (key: string) => key });
export const readWorkspaceModeEvidence = () => ({});
export const readE2eeGenesisPin = () => fixture.genesisHash;
export const readObservedLedgerTip = () => undefined;
export const recoverE2eeWorkspaceIdentity = async () => {};
export const repairUnreadableE2eeCaches = noop;
export const resetObservedLedgerProgress = noop;
export const retainEncryptedWorkspaceMode = (
  _storage: unknown,
  _account: string,
  mode: { genesisHash: string }
) => {
  fixture.modes.push(mode.genesisHash);
};
export const retainObservedLedgerTip = (
  _storage: unknown,
  _account: string,
  _workspace: string,
  history: { view: { length: number } }
) => {
  fixture.checkpoints.push(history.view.length);
  return true;
};
export const classifyE2eeControlFailure = () => ({ kind: 'network', code: 'synthetic' });
export const personalHostFailureCode = () => undefined;
export const e2eeControlDiagnostics = () => '{}';
export const E2eeWorkspaceControlPage = ({
  history,
  failure,
}: {
  history: { view: { length: number } } | null;
  failure: unknown;
}) =>
  createElement(
    'output',
    { 'data-control-state': true },
    failure ? 'failed' : (history?.view.length ?? 'loading')
  );
export const E2eeRemoteMachinePairing = () => null;
export const E2eeRemoteMachineDisclosure = ({
  children,
}: {
  children: (open: boolean) => ReactNode;
}) => children(true);
export const E2eeAddDeviceCard = () => null;
export const E2eeIdentityRecovery = () => null;
export const E2eeTeamSettingsHost = () => null;
export const E2eeAutomaticPairingPage = () => null;
// This host retains no invitation.
export const E2eeFinishJoining = ({ children }: { children: ReactNode }) => children;
export const E2eeAccountPairingKeyRetry = () => null;
// No hosted account here, so the lost-access page offers no workspace removal.
export const useE2eeWorkspaceRemoval = () => undefined;
// The approval guide replaces the full page only for devices that still need approval.
export const E2eeDeviceApprovalGuide = () =>
  createElement('output', { 'data-approval-guide': true });
export const E2eeLedgerAudit = () => null;
export const auditLedgerHistory = async () => {
  throw new Error('e2ee_audit_unavailable');
};
export const mergeAuditedLedgerHistory = <T,>(current: T): T => current;
export const RouteMessage = ({ testId }: { testId?: string }) =>
  createElement('output', { 'data-testid': testId });
export const RecoverySectionPlacementContext = createContext({});
// Places content in a section; the stub page above ignores sections.
export const E2eeConsoleSection = ({ children }: { children?: ReactNode }) => children;
