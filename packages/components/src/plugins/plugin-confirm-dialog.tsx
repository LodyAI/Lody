import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, focus, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { AlertDialog } from '../ui/dialog';
import {
  registerPluginConfirmHostHandler,
  requestPluginConfirmation,
  setPluginConfirmHandlerForTests,
  type PluginConfirmationOptions,
  type PluginConfirmHandler,
} from './composer-before-send';

export {
  requestPluginConfirmation,
  setPluginConfirmHandlerForTests,
  type PluginConfirmationOptions,
  type PluginConfirmHandler,
};

interface PendingConfirmRequest {
  readonly id: number;
  readonly title: string;
  readonly description: string;
  readonly previewCode?: string;
  readonly confirmLabel?: string;
  readonly signal: AbortSignal;
  settled: boolean;
  readonly resolve: (accepted: boolean) => void;
  cleanup: () => void;
}

const styles = stylex.create({
  preview: {
    margin: 0,
    padding: space[3],
    maxHeight: '220px',
    overflow: 'auto',
    overscrollBehavior: 'contain',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
    boxShadow: {
      default: shadow.inset,
      ':focus-visible': `inset 0 0 0 ${focus.ringWidth} ${colors.accent}, ${shadow.inset}`,
    },
    outline: 'none',
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: text.captionSize,
    lineHeight: 1.5,
    color: colors.label,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
});

function ActivePluginConfirmDialog({
  request,
  onSettle,
}: {
  request: PendingConfirmRequest;
  onSettle: (accepted: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <AlertDialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onSettle(false);
      }}
    >
      <AlertDialog.Content noAnimation>
        <AlertDialog.Header>
          <AlertDialog.Title>{request.title}</AlertDialog.Title>
          {request.description ? (
            <AlertDialog.Description>{request.description}</AlertDialog.Description>
          ) : null}
        </AlertDialog.Header>
        {request.previewCode !== undefined ? (
          <pre
            tabIndex={0}
            data-text-selectable=""
            {...stylex.props(styles.preview)}
          >
            {request.previewCode}
          </pre>
        ) : null}
        <AlertDialog.Footer>
          <Button type="button" variant="secondary" onClick={() => onSettle(false)}>
            {t('common.cancel', 'Cancel')}
          </Button>
          <Button type="button" variant="primary" onClick={() => onSettle(true)}>
            {request.confirmLabel ?? t('common.confirm', 'Confirm')}
          </Button>
        </AlertDialog.Footer>
      </AlertDialog.Content>
    </AlertDialog.Root>
  );
}

export function PluginConfirmDialogProvider({ children }: { children: ReactNode }) {
  const [queue, setQueue] = useState<readonly PendingConfirmRequest[]>([]);
  const nextIdRef = useRef(1);
  const activeMapRef = useRef(new Map<number, PendingConfirmRequest>());

  const settle = useCallback((id: number, accepted: boolean) => {
    const entry = activeMapRef.current.get(id);
    if (!entry || entry.settled) return;
    entry.settled = true;
    activeMapRef.current.delete(id);
    entry.cleanup();
    setQueue((prev) => (prev.some((item) => item.id === id) ? prev.filter((item) => item.id !== id) : prev));
    entry.resolve(accepted);
  }, []);

  const enqueue = useCallback(
    (options: PluginConfirmationOptions): Promise<boolean> => {
      if (options.signal.aborted) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        const id = nextIdRef.current++;
        const onAbort = () => settle(id, false);
        const entry: PendingConfirmRequest = {
          id,
          title: options.title,
          description: options.description,
          previewCode: options.previewCode,
          confirmLabel: options.confirmLabel,
          signal: options.signal,
          settled: false,
          resolve,
          cleanup: () => options.signal.removeEventListener('abort', onAbort),
        };
        activeMapRef.current.set(id, entry);
        options.signal.addEventListener('abort', onAbort, { once: true });
        if (options.signal.aborted) {
          settle(id, false);
          return;
        }
        setQueue((prev) => [...prev, entry]);
      });
    },
    [settle]
  );

  useLayoutEffect(() => {
    const unregister = registerPluginConfirmHostHandler(enqueue);
    return () => {
      unregister();
      for (const id of [...activeMapRef.current.keys()]) {
        settle(id, false);
      }
    };
  }, [enqueue, settle]);

  const current = queue[0];
  return (
    <>
      {children}
      {current ? (
        <ActivePluginConfirmDialog
          key={current.id}
          request={current}
          onSettle={(accepted) => settle(current.id, accepted)}
        />
      ) : null}
    </>
  );
}
