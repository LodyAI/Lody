import {
  machineSupportsScheduleMcpProtocol,
  type MachineProtocolCapabilityCarrier,
} from '@lody/shared';
import * as stylex from '@stylexjs/stylex';
import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text as uiText } from '@lody/ui/tokens/scales.stylex';
import { AlertDialog } from '@/ui/dialog';
import { McpAvailabilityDot } from '@/components/settings/mcp-machine-access';
import type { McpSelectionIssue } from '@/components/settings/mcp-row-state';

const styles = stylex.create({
  issues: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    margin: 0,
    padding: 0,
    listStyle: 'none',
  },
  issue: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    fontSize: uiText.bodySize,
    color: colors.label,
  },
  kept: { margin: 0, fontSize: uiText.footnoteSize, color: colors.secondaryLabel },
  footer: { flexWrap: 'wrap', rowGap: space[2] },
});

export type McpSendAttentionRequest = {
  machineName: string;
  /** The machine is not this one, so a sign-in made here would not reach it. */
  remote?: boolean;
  issues: McpSelectionIssue[];
};

/**
 * Asked once before a send or schedule save whose selected MCP servers the
 * execution machine has reported it cannot use. It names each server, the
 * machine and the reason, and offers to fix it, to go without those servers,
 * or to continue knowingly. Closing it changes nothing: the draft, attachments
 * and selection stay as they were. Each choice fires once.
 */
export function McpSendAttentionDialog({
  request,
  mode = 'send',
  scheduleMachine,
  onCancel,
  onOpenSettings,
  onWithout,
  onContinue,
}: {
  request: McpSendAttentionRequest | null;
  mode?: 'send' | 'schedule';
  scheduleMachine?: MachineProtocolCapabilityCarrier | null;
  onCancel: () => void;
  onOpenSettings: (serverId: string) => void;
  onWithout: () => void;
  onContinue: () => void;
}) {
  const { t } = useTranslation();
  const chosen = useRef<McpSendAttentionRequest | null>(null);
  const choose = (action: () => void) => {
    if (!request || chosen.current === request) return;
    chosen.current = request;
    action();
  };
  const first = request?.issues[0];
  return (
    <AlertDialog.Root
      open={request !== null}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <AlertDialog.Content data-mcp-send-attention>
        <AlertDialog.Header>
          <AlertDialog.Title>
            {t('session.mcp.attention.title', { machine: request?.machineName ?? '' })}
          </AlertDialog.Title>
          <AlertDialog.Description>
            {t(
              mode === 'schedule'
                ? 'session.mcp.attention.keptSchedule'
                : 'session.mcp.attention.kept'
            )}
          </AlertDialog.Description>
        </AlertDialog.Header>
        <ul {...stylex.props(styles.issues)}>
          {request?.issues.map((issue) => (
            <li key={issue.serverId} {...stylex.props(styles.issue)}>
              <McpAvailabilityDot state={issue.state} />
              {t(`session.mcp.attention.issue.${issue.state}`, {
                server: issue.serverName,
                machine: request.machineName,
              })}
            </li>
          ))}
        </ul>
        {request?.remote && request.issues.some((issue) => issue.state !== 'connection_failed') ? (
          <p {...stylex.props(styles.kept)} data-mcp-remote-hint>
            {t('session.mcp.attention.remoteHint', { machine: request.machineName })}
          </p>
        ) : null}
        <AlertDialog.Footer xstyle={styles.footer}>
          <AlertDialog.Cancel>{t('common.cancel')}</AlertDialog.Cancel>
          <Button
            type="button"
            variant="secondary"
            onClick={() => first && choose(() => onOpenSettings(first.serverId))}
          >
            {t('session.mcp.attention.openSettings')}
          </Button>
          {mode !== 'schedule' || machineSupportsScheduleMcpProtocol(scheduleMachine) ? (
            <Button type="button" variant="secondary" onClick={() => choose(onWithout)}>
              {t(
                mode === 'schedule'
                  ? 'session.mcp.attention.saveWithout'
                  : 'session.mcp.attention.sendWithout',
                { count: request?.issues.length ?? 0 }
              )}
            </Button>
          ) : null}
          <Button type="button" onClick={() => choose(onContinue)}>
            {t(
              mode === 'schedule'
                ? 'session.mcp.attention.saveAnyway'
                : 'session.mcp.attention.sendAnyway'
            )}
          </Button>
        </AlertDialog.Footer>
      </AlertDialog.Content>
    </AlertDialog.Root>
  );
}
