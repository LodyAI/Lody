import { Command } from 'commander';
import ora, { type Ora } from 'ora';
import { getCliPlatformKind } from '@/lib/cli-platform';
import { getOrCreateMachineId } from '@/lib/machine-identity';
import { getLogger } from '@/utils/logger';
import type { FatalPairingCode, RetryablePairingCode } from '@/lib/e2ee/remote-pairing';
import {
  formatPairingCard,
  formatPairingErrorBlock,
  formatPairingLocation,
  formatPairingStatusLine,
  formatPairingTarget,
  shouldUsePairingColor,
  type PairingErrorDisplay,
} from './machine-pair-format';

const PAIRING_ERRORS: Record<FatalPairingCode | RetryablePairingCode, PairingErrorDisplay> = {
  e2ee_waiting_for_key: {
    title: 'Waiting for workspace key',
    detail:
      'This machine is approved, but no desktop has delivered the current workspace key yet.\nOpen the encrypted workspace on an approved desktop; Lody keeps waiting in the background.',
  },
  e2ee_pairing_claimed_by_another_machine: {
    title: 'Pairing command already used',
    detail:
      'This pairing command was already used by another machine.\nCancel it in the Lody app if it is still shown, then create a new command there.',
  },
  e2ee_pairing_expired_create_new_command: {
    title: 'Pairing command expired',
    detail:
      'This pairing command has expired.\nCreate a new pairing command in the Lody app and run it here.',
  },
  e2ee_pairing_cancelled_create_new_command: {
    title: 'Pairing cancelled',
    detail:
      'This pairing command was cancelled in the Lody app.\nCreate a new pairing command there and run it here.',
  },
  e2ee_pairing_conflict_create_new_command: {
    title: 'Pairing conflict',
    detail:
      'This pairing command conflicted with another pairing session.\nCreate a new pairing command in the Lody app and run it here.',
  },
  e2ee_pairing_conflict: {
    title: 'Pairing conflict',
    detail:
      'This pairing command conflicted with another pairing session.\nCreate a new pairing command in the Lody app and run it here.',
  },
  e2ee_pairing_superseded_create_new_command: {
    title: 'Pairing superseded',
    detail:
      'This pairing command was superseded by a newer pairing attempt on this machine.\nCreate a new pairing command in the Lody app and run it here.',
  },
  e2ee_pairing_invalid_command: {
    title: 'Invalid pairing command',
    detail:
      'This pairing command is invalid or corrupted.\nCopy a fresh pairing command from the Lody app and run it again.',
  },
  e2ee_binding_conflict: {
    title: 'Local encryption binding conflict',
    detail:
      'This workspace has a conflicting local encryption binding on this machine.\nCheck that you selected the right workspace or reset its local binding, then create a new pairing command.',
  },
  e2ee_member_removed: {
    title: 'Workspace access removed',
    detail:
      'This account was removed from the encrypted workspace.\nAsk a workspace owner to re-invite you before pairing this machine.',
  },
  e2ee_pairing_unavailable_retry_same_command: {
    title: 'Pairing temporarily unavailable',
    detail:
      'Pairing has not completed due to a temporary connection or service error.\nRetry the same command to resume.',
  },
};

export function formatMachinePairingError(code: string): string {
  const entry =
    PAIRING_ERRORS[code as keyof typeof PAIRING_ERRORS] ??
    PAIRING_ERRORS.e2ee_pairing_unavailable_retry_same_command;
  return entry.detail.replaceAll('\n', ' ');
}

export type PairMachineDisplayOptions = {
  pathHint?: string;
};

/** Keep custody/core outside the ordinary CLI entry graph. */
export const machinePairCommand = new Command('pair')
  .description('Pair this machine with one encrypted workspace using a desktop command')
  .requiredOption('--offer <command>', 'Signed, expiring desktop pairing offer')
  .action(async (args: { offer: string }) => {
    process.exitCode = await pairMachineWithOffer(args.offer);
  });

/** Pairs, then runs the workspace as the managed service. Returns the exit code. */
export async function pairMachineWithOffer(
  encodedOffer: string,
  displayOptions: PairMachineDisplayOptions = {}
): Promise<number> {
  if (getCliPlatformKind() !== 'cloud')
    throw new Error('Remote pairing requires the Lody Cloud CLI.');
  const interactive = Boolean(process.stdout.isTTY);
  const color = shouldUsePairingColor(process.stdout);
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGINT', abort);
  let spinner: Ora | null = null;
  const stopSpinner = () => {
    if (spinner?.isSpinning) spinner.stop();
  };
  const setSpinner = (text: string) => {
    if (!interactive) return;
    if (!spinner) {
      spinner = ora({ text, indent: 2, color: 'cyan' }).start();
    } else if (spinner.isSpinning) {
      spinner.text = text;
    } else {
      spinner.text = text;
      spinner.start();
    }
  };
  let result: Awaited<
    ReturnType<(typeof import('@/lib/e2ee/remote-pairing'))['pairRemoteMachineLegacy']>
  >;
  try {
    const { pairRemoteMachineLegacy, decodeRemoteMachineOffer } =
      await import('@/lib/e2ee/remote-pairing');
    const offer = await decodeRemoteMachineOffer(encodedOffer);
    const {
      createCloudE2eePort,
      createCloudRemoteMachinePairingClaim,
      createCloudRemoteMachinePairingDescribe,
    } = await import('@/lib/cloud-cli-port');
    const logger = getLogger('e2ee-machine-pairing');

    if (interactive) {
      setSpinner('Connecting to Lody...');
    }

    let cardShown = false;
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
      describe: createCloudRemoteMachinePairingDescribe({ ingressUrl: offer.ingressUrl, logger }),
      show: (value) => {
        // Emitted once, before the claim, so a wrong command can still be stopped.
        if (value.status === 'connecting') {
          stopSpinner();
          console.log(
            formatPairingTarget({
              workspaceId: offer.workspaceId,
              accountId: offer.accountId,
              workspaceName: value.workspaceName,
              accountEmail: value.accountEmail,
              color,
            })
          );
        }
        const locationText = formatPairingLocation(value.location) ?? '';
        const shouldRenderCard =
          !cardShown && (value.status === 'claimed' || value.status === 'retrying');
        if (shouldRenderCard) {
          stopSpinner();
          cardShown = true;
          shownLocation = locationText;
          console.log(
            formatPairingCard({
              workspaceId: offer.workspaceId,
              workspaceName: value.workspaceName,
              accountEmail: value.accountEmail,
              location: value.location,
              summary: value.summary,
              protection: value.protection,
              color,
            })
          );
        } else if (cardShown && locationText && locationText !== shownLocation) {
          shownLocation = locationText;
          stopSpinner();
          console.log(`  Location    ${locationText}  (estimated)`);
        }

        if (value.status === shownStatus) return;
        shownStatus = value.status;

        const statusLine = formatPairingStatusLine(value.status, {
          expiresAt: value.expiresAt,
        });
        if (!statusLine) return;
        if (interactive) {
          setSpinner(statusLine);
        } else if (value.status !== 'connecting') {
          console.log(`  ${statusLine}`);
        }
      },
    });
    if (interactive) {
      setSpinner('Starting background service...');
    }
  } catch (error) {
    stopSpinner();
    // Never print SDK errors, the command, credentials, or public proof blobs.
    const code = error instanceof Error ? error.message : '';
    const entry =
      PAIRING_ERRORS[code as keyof typeof PAIRING_ERRORS] ??
      PAIRING_ERRORS.e2ee_pairing_unavailable_retry_same_command;
    console.error(formatPairingErrorBlock(entry, { color }));
    return 1;
  } finally {
    process.removeListener('SIGINT', abort);
  }
  stopSpinner();
  const { startPairedWorkspaceService } = await import('./paired-workspace-service');
  return startPairedWorkspaceService(result.reference, {
    waitingForKey: !result.keyInstalled,
    retryingAfterError: result.retryingAfterError,
    workspaceLabel: result.workspaceName ?? result.workspaceId,
    pathHint: displayOptions.pathHint,
  });
}
