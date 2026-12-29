import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { ledgerStateDigest } from '@lody/e2ee-core/protocol';
import { Result } from 'effect';
import type { PlatformE2eeWorkspaces } from '@lody/platform';
import { E2eeDiagnosticCode } from '@/components/e2ee-diagnostic-code';
import { isRequestUnavailable, requestFailureCode } from '@/lib/e2ee-actionable-failure';
import { auditLedgerHistory } from '@/lib/e2ee-ledger-audit';
import {
  bytesToHex,
  E2eeHistoryError,
  type VerifiedLedgerHistory,
} from '@/lib/e2ee-ledger-history';

export function E2eeLedgerAudit({
  workspaceId,
  history,
  read,
  onVerified,
}: {
  workspaceId: string;
  history: VerifiedLedgerHistory;
  read: PlatformE2eeWorkspaces['history'];
  onVerified?: (verified: VerifiedLedgerHistory) => void;
}) {
  const { t } = useTranslation();
  const active = useRef<AbortController | null>(null);
  const [state, setState] = useState<{
    phase: 'idle' | 'running' | 'done' | 'network-error' | 'mismatch' | 'error';
    count: number;
    total: number;
    diagnosticCode?: string;
  }>({ phase: 'idle', count: 0, total: 0 });
  useEffect(() => () => active.current?.abort(), []);
  const audit = async () => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const total = history.view.length;
    setState({ phase: 'running', count: 0, total });
    try {
      const result = await auditLedgerHistory({
        workspaceId,
        genesisHash: bytesToHex(history.view.genesis.toBytes()),
        expected: {
          length: total,
          headHash: bytesToHex(history.view.head.toBytes()),
          stateDigest: bytesToHex(Result.getOrThrow(ledgerStateDigest(history.view)).toBytes()),
        },
        read,
        signal: controller.signal,
        progress: (count) => {
          if (!controller.signal.aborted) setState({ phase: 'running', count, total });
        },
      });
      if (!controller.signal.aborted) {
        onVerified?.(result.history);
        setState({ phase: 'done', count: total, total });
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        const code =
          requestFailureCode(cause) ?? (cause instanceof Error ? cause.message : undefined);
        const isMismatch =
          cause instanceof E2eeHistoryError ||
          code === 'e2ee_audit_endpoint_conflict' ||
          code === 'e2ee_audit_cursor_conflict' ||
          code === 'e2ee_audit_state_conflict' ||
          code === 'e2ee_audit_upgrade_required';
        const isNetwork = !isMismatch && isRequestUnavailable(cause);
        setState((previous) => ({
          ...previous,
          phase: isNetwork ? 'network-error' : isMismatch ? 'mismatch' : 'error',
          ...(isNetwork
            ? {}
            : { diagnosticCode: code || (cause instanceof Error ? cause.name : 'unknown') }),
        }));
      }
    } finally {
      if (active.current === controller) active.current = null;
    }
  };
  return (
    <div>
      <Button variant="secondary" disabled={state.phase === 'running'} onClick={() => void audit()}>
        {t('e2ee.audit.start')}
      </Button>
      {state.phase === 'running' && (
        <Button
          variant="ghost"
          onClick={() => {
            active.current?.abort();
            active.current = null;
            setState({ phase: 'idle', count: 0, total: 0 });
          }}
        >
          {t('common.cancel')}
        </Button>
      )}
      {state.phase !== 'idle' && (
        <>
          <p
            role={
              state.phase === 'error' ||
              state.phase === 'network-error' ||
              state.phase === 'mismatch'
                ? 'alert'
                : 'status'
            }
            data-audit-phase={state.phase}
          >
            {t(
              state.phase === 'network-error'
                ? 'e2ee.audit.networkError'
                : `e2ee.audit.${state.phase}`,
              { count: state.count, total: state.total }
            )}
          </p>
          {(state.phase === 'mismatch' || state.phase === 'error') && state.diagnosticCode && (
            <E2eeDiagnosticCode code={state.diagnosticCode} />
          )}
        </>
      )}
    </div>
  );
}
