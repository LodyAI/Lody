import { Command } from 'commander';
import { getCliPlatformKind } from '@/lib/cli-platform';
import { getOrCreateMachineId } from '@/lib/machine-identity';
import { getLogger } from '@/utils/logger';
import type { FatalPairingCode, RetryablePairingCode } from '@/lib/e2ee/remote-pairing';

const PAIRING_ERROR_MESSAGES: Record<FatalPairingCode | RetryablePairingCode, string> = {
  e2ee_waiting_for_key:
    'This machine is approved, but no desktop has delivered the current workspace key yet. Open the encrypted workspace on an approved desktop, then retry the same command.',
  e2ee_pairing_claimed_by_another_machine:
    'This pairing command was already used by another machine. Cancel it in the Lody app if it is still shown, then create a new command there. Retrying this command will not help.',
  e2ee_pairing_expired_create_new_command:
    'This pairing command has expired. Create a new pairing command in the Lody app and run it here.',
  e2ee_pairing_cancelled_create_new_command:
    'This pairing command was cancelled in the Lody app. Create a new pairing command there and run it here.',
  e2ee_pairing_conflict_create_new_command:
    'This pairing command conflicted with another pairing session. Create a new pairing command in the Lody app and run it here.',
  e2ee_pairing_conflict:
    'This pairing command conflicted with another pairing session. Create a new pairing command in the Lody app and run it here.',
  e2ee_pairing_superseded_create_new_command:
    'This pairing command was superseded by a newer pairing attempt on this machine. Create a new pairing command in the Lody app and run it here.',
  e2ee_pairing_invalid_command:
    'This pairing command is invalid or corrupted. Copy a fresh pairing command from the Lody app and run it again.',
  e2ee_binding_conflict:
    'This workspace has a conflicting local encryption binding on this machine. Check that you selected the right workspace or reset its local binding, then create a new pairing command in the Lody app.',
  e2ee_member_removed:
    'This account was removed from the encrypted workspace. Ask a workspace owner to re-invite you before pairing this machine.',
  e2ee_pairing_unavailable_retry_same_command:
    'Pairing has not completed due to a temporary connection or service error. Retry the same command to resume.',
};

const PAIRING_STEPS: Record<string, string> = {
  connecting: 'Contacting Lody.',
  retrying:
    'The pairing request did not go through. Retrying automatically; this command stops by itself if it keeps failing.',
  claimed:
    'Next: in the Lody app, compare the summary above with the one shown there, and authorize this machine only if they match. If the app does not show this machine yet, check the connection there.',
  admitting: 'The Lody app is recording your approval.',
  admitted: 'Approved. Installing the workspace key.',
  'waiting-for-key':
    'Approved. Waiting for the workspace key. Keep the encrypted workspace open in the Lody app.',
};

/** Names the account and workspace before the claim, so a person handed someone else's
 * command can stop before their machine joins it. The names come from the Lody service. */
export function formatPairingDestination(
  offer: { accountId: string; workspaceId: string },
  description: { accountEmail: string | null; workspaceName: string | null } | null
): string {
  if (!description)
    return [
      'Could not confirm the account and workspace names with the Lody server.',
      'This machine will join:',
      `  Account ID: ${offer.accountId}`,
      `  Workspace ID: ${offer.workspaceId}`,
      'Continue only if you created this pairing command yourself; otherwise press Ctrl+C now.',
    ].join('\n');
  const name = (value: string | null, id: string) => value || `unknown (ID ${id})`;
  return [
    'This machine will join (names reported by the Lody server):',
    `  Account: ${name(description.accountEmail, offer.accountId)} (created this pairing command)`,
    `  Workspace: ${name(description.workspaceName, offer.workspaceId)}`,
    'If this is not your own account and workspace, press Ctrl+C now.',
  ].join('\n');
}

export function formatMachinePairingError(code: string): string {
  return (
    PAIRING_ERROR_MESSAGES[code as keyof typeof PAIRING_ERROR_MESSAGES] ??
    PAIRING_ERROR_MESSAGES.e2ee_pairing_unavailable_retry_same_command
  );
}

/** Keep custody/core outside the ordinary CLI entry graph. */
export const machinePairCommand = new Command('pair')
  .description('Pair this machine with one encrypted workspace using a desktop command')
  .requiredOption('--offer <command>', 'Signed, expiring desktop pairing offer')
  .action(async (args: { offer: string }) => {
    process.exitCode = await pairMachineWithOffer(args.offer);
  });

/** Pairs, then runs the workspace as the managed service. Returns the exit code. */
export async function pairMachineWithOffer(encodedOffer: string): Promise<number> {
  if (getCliPlatformKind() !== 'cloud')
    throw new Error('Remote pairing requires the Lody Cloud CLI.');
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGINT', abort);
  let result: Awaited<
    ReturnType<(typeof import('@/lib/e2ee/remote-pairing'))['pairRemoteMachineLegacy']>
  >;
  try {
    const { pairRemoteMachineLegacy, decodeRemoteMachineOffer, describeRemoteMachineCommand } =
      await import('@/lib/e2ee/remote-pairing');
    const offer = await decodeRemoteMachineOffer(encodedOffer);
    const {
      createCloudE2eePort,
      createCloudRemoteMachinePairingClaim,
      createCloudRemoteMachinePairingDescribe,
    } = await import('@/lib/cloud-cli-port');
    const logger = getLogger('e2ee-machine-pairing');
    const description = await describeRemoteMachineCommand(
      offer,
      createCloudRemoteMachinePairingDescribe({ ingressUrl: offer.ingressUrl, logger }),
      controller.signal
    );
    console.log(formatPairingDestination(offer, description));
    let detailsShown = false;
    let shownLocation = '';
    let shownStatus = '';
    result = await pairRemoteMachineLegacy({
      encodedOffer,
      machineId: getOrCreateMachineId(),
      cloud: createCloudE2eePort({
        authBaseUrl: offer.deploymentUrl,
        authSiteUrl: offer.ingressUrl,
        logger,
      }),
      signal: controller.signal,
      claim: createCloudRemoteMachinePairingClaim({ ingressUrl: offer.ingressUrl, logger }),
      show: (value) => {
        if (!detailsShown) {
          detailsShown = true;
          console.log(
            `Workspace ID: ${offer.workspaceId}\nSummary: ${value.summary}\nKey protection: ${value.protection}`
          );
        }
        const location = [value.location?.city, value.location?.region, value.location?.country]
          .filter((part, index, parts) => part && parts.indexOf(part) === index)
          .join(', ');
        if (location && location !== shownLocation) {
          shownLocation = location;
          console.log(`Location (estimated; VPN may differ): ${location}`);
        }
        if (value.status === shownStatus) return;
        shownStatus = value.status;
        const step = PAIRING_STEPS[value.status];
        console.log(`Pairing: ${value.status}${step ? `\n${step}` : ''}`);
      },
    });
    console.log(`Paired. Current workspace key installed: ${result.workspaceId}`);
  } catch (error) {
    // Never print SDK errors, the command, credentials, or public proof blobs.
    const code = error instanceof Error ? error.message : '';
    console.error(formatMachinePairingError(code));
    return 1;
  } finally {
    process.removeListener('SIGINT', abort);
  }
  const { startPairedWorkspaceService } = await import('./paired-workspace-service');
  return startPairedWorkspaceService(result.reference);
}
