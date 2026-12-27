import { EXIT_CODE_RETRYABLE_STARTUP } from '@/lib/machine-lifecycle';

export type RejectedCredentialCleanupResult = 'cleared' | 'not_current' | 'failed';

export type RejectedCredentialRecovery = {
  exitCode: number;
  reason: string;
};

/** The daemon forwards Worker output. Never echo filenames, record contents or raw errors. */
export function describePairedWorkspaceFailure(error: unknown): string {
  switch (error instanceof Error ? error.message : undefined) {
    case 'e2ee_incompatible_pairing':
      return 'e2ee_incompatible_pairing: This TypeScript CLI cannot use the Rust pairing. Use the Rust CLI with start --paired-workspace <account/workspace> in the same profile.';
    case 'e2ee_pairing_required':
      return 'e2ee_pairing_required: Local pairing data is missing or incomplete. Check the profile and account/workspace, or pair this CLI again with a new approval.';
    case 'e2ee_binding_conflict':
      return 'e2ee_binding_conflict: The pairing could not be verified. Check the machine, profile and account/workspace.';
    case 'e2ee_member_removed':
      return 'e2ee_member_removed: Workspace access was removed. Contact the workspace owner.';
    case 'e2ee_identity-busy':
      return 'e2ee_identity-busy: The local identity is in use. Retry when it is available.';
    case 'e2ee_invalid_input':
      return 'e2ee_invalid_input: Use --paired-workspace <account/workspace>.';
    default:
      return 'e2ee_bootstrap_failed: Could not read or verify local pairing data. Check the profile and file permissions, then retry.';
  }
}

export function resolveBootstrapLoginFailure(options: {
  electronManaged: boolean;
  authFailureExitCode: number;
}): RejectedCredentialRecovery {
  if (options.electronManaged) {
    return {
      exitCode: EXIT_CODE_RETRYABLE_STARTUP,
      reason: 'Electron bootstrap failed; request fresh supervisor preparation',
    };
  }

  return {
    exitCode: options.authFailureExitCode,
    reason: 'Electron bootstrap login failed',
  };
}

export function resolveRejectedCredentialRecovery(options: {
  cleanup: RejectedCredentialCleanupResult;
  electronManaged: boolean;
  authFailureExitCode: number;
}): RejectedCredentialRecovery {
  if (options.cleanup === 'not_current') {
    return {
      exitCode: EXIT_CODE_RETRYABLE_STARTUP,
      reason: 'CLI credential was rotated by another process',
    };
  }

  if (options.cleanup === 'failed') {
    return {
      exitCode: options.authFailureExitCode,
      reason: 'failed to clear rejected CLI credential',
    };
  }

  if (options.electronManaged) {
    return {
      exitCode: EXIT_CODE_RETRYABLE_STARTUP,
      reason: 'rejected CLI credential cleared; request fresh Electron bootstrap session',
    };
  }

  return {
    exitCode: options.authFailureExitCode,
    reason: 'CLI credential rejected; run `lody login`',
  };
}
