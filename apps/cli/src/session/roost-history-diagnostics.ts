import { randomUUID } from 'node:crypto';
import { RepoRpcError } from '@loro-dev/loro-repo-client';
import { StoreError } from '@loro-dev/roost';
import { RoostHostError } from '@loro-dev/roost-node';
import { version } from '@/pkg';
import { getDesktopBuildDescription } from '@/utils/desktop-build';
import { getLogger, type Logger } from '@/utils/logger';
import { RoostIdentityError } from './roost-writer-identity';

type FailureContext = {
  readonly stage: 'initialize' | 'worker' | 'read' | 'write' | 'close';
  readonly sessionId?: string;
  readonly operation?: string;
  readonly exitCode?: number;
};

const diagnosticIds = new WeakMap<Error, string>();
const failureStages = new WeakMap<Error, FailureContext['stage']>();
const codes = new Set([
  'workerFailed',
  'workerExited',
  'nativeUnavailable',
  'protocol',
  'storage',
  'closed',
  'unknownOutcome',
  'notDispatched',
  'closeTimeout',
  'invalid',
  'pending',
  'conflict',
  'sealed',
  'stale',
  'unauthorized',
  'messageLimit',
  'queueLimit',
  'cancelledBeforeDispatch',
  'identityMissing',
  'identityInvalid',
  'identityConflict',
  'identityStorage',
]);

export class RoostHistoryFailure extends Error {
  constructor(
    readonly diagnosticId: string,
    readonly code: string,
    readonly stage: FailureContext['stage'],
    cause: unknown
  ) {
    // This is the only evidence transported to other machines/renderers.
    super(`Roost history ${stage} failed (code=${code}; diagnostic=${diagnosticId})`, { cause });
    this.name = 'RoostHistoryFailure';
  }
}

function errorChain(error: unknown): Error[] {
  const chain: Error[] = [];
  while (error instanceof Error && chain.length < 8 && !chain.includes(error)) {
    chain.push(error);
    error = error.cause;
  }
  return chain;
}

function extractDiagnosticCode(entry: Error): string | undefined {
  if (
    entry instanceof RoostHostError ||
    entry instanceof RoostIdentityError ||
    entry instanceof StoreError
  ) {
    return codes.has(entry.code) ? entry.code : undefined;
  }
  if (
    entry instanceof RepoRpcError ||
    (entry.name === 'RepoRpcError' &&
      typeof (entry as Error & { code?: unknown }).code === 'string')
  ) {
    const rpcCode = (entry as Error & { code: string }).code;
    if (rpcCode === 'invalid_patch' || rpcCode === 'invalid_request') return 'invalid';
    if (rpcCode === 'storage' || rpcCode === 'io') return 'storage';
    if (rpcCode === 'unauthorized' || rpcCode === 'permission_denied') return 'unauthorized';
    if (rpcCode === 'closed' || rpcCode === 'disconnected' || rpcCode === 'aborted')
      return 'closed';
    if (rpcCode === 'not_supported' || rpcCode === 'unsupported') return 'nativeUnavailable';
    if (rpcCode === 'protocol') return 'protocol';
    if (codes.has(rpcCode)) return rpcCode;
  }
  return undefined;
}

export function reportRoostHistoryFailure(
  error: unknown,
  context: FailureContext,
  logger: Pick<Logger, 'error'> = getLogger('roost-history')
): RoostHistoryFailure {
  const chain = errorChain(error);
  const diagnosticId = chain.map((entry) => diagnosticIds.get(entry)).find(Boolean) ?? randomUUID();
  const stage =
    chain.map((entry) => failureStages.get(entry)).find((value) => value && value !== 'worker') ??
    context.stage;
  for (const entry of chain) {
    diagnosticIds.set(entry, diagnosticId);
    failureStages.set(entry, stage);
  }
  const code =
    chain.map(extractDiagnosticCode).find((value): value is string => value !== undefined) ??
    'historyFailure';
  const failure =
    error instanceof RoostHistoryFailure
      ? error
      : new RoostHistoryFailure(diagnosticId, code, stage, error);
  diagnosticIds.set(failure, diagnosticId);
  try {
    logger.error('Roost history failure', {
      diagnosticId,
      backend: 'roost',
      ...context,
      originStage: failure.stage,
      code: failure.code,
      cliVersion: version,
      desktopBuild: getDesktopBuildDescription(),
      node: process.versions.node,
      electron: process.versions.electron,
      napi: process.versions.napi,
      platform: process.platform,
      arch: process.arch,
      // Explicit Error fields only: no history/request payloads, options,
      // signing seed, or arbitrary properties on a thrown object.
      errors: chain.map((entry) => ({
        name: entry.name,
        message: entry.message,
        stack: entry.stack,
      })),
    });
  } catch {
    // Diagnostic sink failure must not replace the storage failure.
  }
  return failure;
}

/** Keep the history RPC envelope compatible, and raw causes on the owner only. */
export function describeRoostHistoryFailure(
  error: unknown,
  context: FailureContext
): string | undefined {
  if (
    !(error instanceof Error) ||
    (!(error instanceof RoostHostError) &&
      !(error instanceof RoostIdentityError) &&
      !(error instanceof StoreError) &&
      !(error instanceof RepoRpcError) &&
      !(error.name === 'RepoRpcError' && typeof (error as { code?: unknown }).code === 'string') &&
      !(error instanceof RoostHistoryFailure) &&
      !diagnosticIds.has(error))
  )
    return undefined;
  return reportRoostHistoryFailure(error, context).message;
}
