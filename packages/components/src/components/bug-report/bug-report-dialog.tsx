import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleCheck } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Spinner } from '@lody/ui/spinner';
import type { MachineId } from '@lody/shared';
import { Dialog } from '@/ui/dialog';
import { Button } from '@lody/ui/button';
import { Field as UiField } from '@lody/ui/field';
import { Textarea } from '@lody/ui/textarea';
import { Checkbox } from '@lody/ui/checkbox';
import { CopyButton } from '@/ui/copy-button';
import { Select } from '@lody/ui/select';

export type BugReportMachineOption = {
  id: MachineId;
  name: string;
};

export type BugReportSubmitState =
  | { status: 'idle' }
  | { status: 'submitting' }
  | {
      status: 'success';
      bugReportId: string;
      withLogs: boolean;
      clientDiagnostics: 'uploading' | 'uploaded' | 'failed' | 'omitted';
      /** Which attachment `clientDiagnostics` reports on; client diagnostics by default. */
      attachment?: 'client' | 'native';
    }
  | { status: 'error'; message: string };

export type BugReportDialogProps = {
  open: boolean;
  /** Online machines only — offline machines cannot upload logs anyway. */
  machines: BugReportMachineOption[];
  /** Machine preselected when the dialog opens (e.g. the user's most recently used online machine). */
  initialMachineId?: MachineId | null;
  descriptionOnly?: 'encrypted' | 'pending';
  state: BugReportSubmitState;
  /** `machineId: null` files a report with client diagnostics and no machine logs. */
  onSubmit: (args: { machineId: MachineId | null; description: string }) => void;
  onClose: () => void;
  onRetryClientDiagnostics?: () => void;
  /**
   * Encrypted workspaces on the desktop: the native engine diagnostics to attach.
   * `preview` is exactly the text that is sent.
   */
  nativeDiagnostics?: {
    preview: string;
    included: boolean;
    onIncludedChange: (included: boolean) => void;
  };
};

const NO_MACHINE_VALUE = '__no_machine__';

const styles = stylex.create({
  option: { display: 'flex', alignItems: 'center', gap: space[2], minWidth: 0 },
  optionLabel: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  dot: {
    boxSizing: 'border-box',
    flexShrink: 0,
    width: '8px',
    height: '8px',
    borderRadius: radius.full,
  },
  /** No machine: an empty ring in the hint colour, nothing live to report. */
  dotNone: { boxShadow: `inset 0 0 0 1px ${colors.tertiaryLabel}` },
  dotOnline: { backgroundColor: colors.success },
  title: { display: 'flex', alignItems: 'center', gap: space[2] },
  titleMark: { flexShrink: 0, width: '20px', height: '20px', color: colors.success },
  /** The report ID: a region fill inside the panel, no edge. */
  reportId: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: space[1],
    paddingInlineStart: space[3],
    paddingInlineEnd: space[1],
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 3%)`,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
  },
  reportIdText: {
    flexGrow: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.subheadlineSize,
    color: colors.label,
  },
  body: { display: 'grid', gap: space[4] },
  include: { display: 'flex', alignItems: 'center', gap: space[2] },
  preview: {
    margin: 0,
    maxHeight: '200px',
    overflow: 'auto',
    padding: space[2],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    whiteSpace: 'pre',
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 3%)`,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
  },
  field: { display: 'grid', gap: space[1.5] },
  hint: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  error: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.destructive,
  },
});

export function BugReportDialog({
  open,
  machines,
  initialMachineId,
  descriptionOnly,
  state,
  onSubmit,
  onClose,
  onRetryClientDiagnostics,
  nativeDiagnostics,
}: BugReportDialogProps) {
  const { t } = useTranslation();
  const [description, setDescription] = useState('');
  const [selectedMachineId, setSelectedMachineId] = useState<MachineId | null>(null);

  useEffect(() => {
    // Reopening a report that is still on its way, or failed, keeps what was typed.
    if (open && state.status !== 'submitting' && state.status !== 'error') {
      setDescription('');
      setSelectedMachineId(initialMachineId ?? null);
    }
    // Reset only when the dialog opens; the initial selection must not
    // override a manual pick while it stays open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const machineId =
    descriptionOnly === undefined &&
    selectedMachineId != null &&
    machines.some((machine) => machine.id === selectedMachineId)
      ? selectedMachineId
      : null;
  // `Select.Value` reads the label of the current value from `items` rather than
  // from the rows, so the online dot travels with the name to the trigger only
  // because both come from here.
  const machineOptions = useMemo(
    () => [
      {
        value: NO_MACHINE_VALUE,
        label: (
          <span {...stylex.props(styles.option)}>
            <span {...stylex.props(styles.dot, styles.dotNone)} />
            <span {...stylex.props(styles.optionLabel)}>
              {t('bugReport.noMachineOption', 'No machine (client diagnostics only)')}
            </span>
          </span>
        ),
      },
      ...machines.map((machine) => ({
        value: machine.id as string,
        label: (
          <span {...stylex.props(styles.option)}>
            <span {...stylex.props(styles.dot, styles.dotOnline)} />
            <span {...stylex.props(styles.optionLabel)}>{machine.name}</span>
          </span>
        ),
      })),
    ],
    [machines, t]
  );

  const submitting = state.status === 'submitting';
  const canSubmit = !submitting && description.trim().length > 0;

  const handleOpenChange = (nextOpen: boolean) => {
    // Closing is always an explicit user action; the success panel stays up
    // until then. Optional client diagnostics never block dismissal.
    if (!nextOpen) onClose();
  };

  return (
    <Dialog.Root open={open} onOpenChange={handleOpenChange}>
      <Dialog.Content>
        {state.status === 'success' ? (
          <>
            <Dialog.Header>
              <Dialog.Title>
                <span {...stylex.props(styles.title)}>
                  <CircleCheck {...stylex.props(styles.titleMark)} />
                  {t('bugReport.successTitle', 'Bug report uploaded')}
                </span>
              </Dialog.Title>
              <Dialog.Description>
                {state.withLogs
                  ? t(
                      'bugReport.successDescription',
                      'The machine logs and your description were uploaded. You can track its status in Settings → Feedback, or share this ID with the Lody team:'
                    )
                  : t(
                      'bugReport.successDescriptionNoLogs',
                      'Your description was uploaded. You can track its status in Settings → Feedback, or share this ID with the Lody team:'
                    )}
              </Dialog.Description>
            </Dialog.Header>
            <div {...stylex.props(styles.reportId)}>
              <code {...stylex.props(styles.reportIdText)}>{state.bugReportId}</code>
              <CopyButton value={state.bugReportId} />
            </div>
            {state.clientDiagnostics === 'omitted' ? null : (
              <p
                role="status"
                {...stylex.props(state.clientDiagnostics === 'failed' ? styles.error : styles.hint)}
              >
                {state.attachment === 'native'
                  ? state.clientDiagnostics === 'uploading'
                    ? t(
                        'bugReport.nativeDiagnosticsUploading',
                        'Native engine diagnostics are uploading. You can close this window.'
                      )
                    : state.clientDiagnostics === 'failed'
                      ? t(
                          'bugReport.nativeDiagnosticsFailed',
                          'Your report is saved, but native engine diagnostics could not be attached. Retry to upload them.'
                        )
                      : t(
                          'bugReport.nativeDiagnosticsUploaded',
                          'Native engine diagnostics were uploaded.'
                        )
                  : state.clientDiagnostics === 'uploading'
                    ? t(
                        'bugReport.clientDiagnosticsUploading',
                        'Client diagnostics are uploading. You can close this window.'
                      )
                    : state.clientDiagnostics === 'failed'
                      ? t(
                          'bugReport.clientDiagnosticsFailed',
                          'Your report is saved, but client diagnostics could not be attached. Retry to upload them.'
                        )
                      : t(
                          'bugReport.clientDiagnosticsUploaded',
                          'Client diagnostics were uploaded.'
                        )}
              </p>
            )}
            <Dialog.Footer>
              {state.clientDiagnostics === 'failed' && onRetryClientDiagnostics ? (
                <Button variant="secondary" onClick={onRetryClientDiagnostics}>
                  {t('bugReport.retryClientDiagnostics', 'Retry diagnostics')}
                </Button>
              ) : null}
              <Button onClick={onClose}>{t('bugReport.close', 'Close')}</Button>
            </Dialog.Footer>
          </>
        ) : (
          <>
            <Dialog.Header>
              <Dialog.Title>{t('bugReport.title', 'Report a bug')}</Dialog.Title>
              <Dialog.Description>
                {descriptionOnly === 'encrypted'
                  ? t(
                      'bugReport.dialogDescriptionEncrypted',
                      'This workspace is end-to-end encrypted, so your report includes only your description and the app build. No client diagnostics or machine logs are attached.'
                    )
                  : descriptionOnly === 'pending'
                    ? t(
                        'bugReport.dialogDescriptionPending',
                        "This workspace's encryption mode is not confirmed yet, so your report includes only your description and the app build. No client diagnostics or machine logs are attached."
                      )
                    : t(
                        'bugReport.dialogDescription',
                        "Your report includes this client's version, system, device/browser information and recent errors. Select a machine to also include its recent CLI logs."
                      )}
              </Dialog.Description>
              <p {...stylex.props(styles.hint)}>
                {t(
                  'bugReport.buildInfoIncluded',
                  'Reports include the current app version and build information.'
                )}
              </p>
            </Dialog.Header>
            <div {...stylex.props(styles.body)}>
              <div {...stylex.props(styles.field)}>
                <UiField.Label htmlFor="bug-report-description">
                  {t('bugReport.descriptionLabel', 'What happened?')}
                </UiField.Label>
                <Textarea
                  id="bug-report-description"
                  value={description}
                  disabled={submitting}
                  rows={5}
                  placeholder={t(
                    'bugReport.descriptionPlaceholder',
                    'Describe what you did and what went wrong...'
                  )}
                  onChange={(event) => setDescription(event.target.value)}
                />
              </div>
              {nativeDiagnostics ? (
                <div {...stylex.props(styles.field)}>
                  <label {...stylex.props(styles.include)}>
                    <Checkbox
                      checked={nativeDiagnostics.included}
                      disabled={submitting}
                      onCheckedChange={(checked) =>
                        nativeDiagnostics.onIncludedChange(checked === true)
                      }
                    />
                    {t('bugReport.nativeDiagnosticsInclude', 'Include native engine diagnostics')}
                  </label>
                  <p {...stylex.props(styles.hint)}>
                    {t(
                      'bugReport.nativeDiagnosticsHint',
                      'Counts, minutes since events and states only: no content, keys, tokens or IDs. This is exactly what is sent.'
                    )}
                  </p>
                  <details>
                    <summary {...stylex.props(styles.hint)}>
                      {t('bugReport.nativeDiagnosticsPreview', 'Show what will be sent')}
                    </summary>
                    <pre data-native-diagnostics-preview="" {...stylex.props(styles.preview)}>
                      {nativeDiagnostics.preview}
                    </pre>
                  </details>
                </div>
              ) : null}
              {descriptionOnly ? null : (
                <div {...stylex.props(styles.field)}>
                  <UiField.Label htmlFor="bug-report-machine">
                    {t('bugReport.machineLabel', 'Machine')}
                  </UiField.Label>
                  {machines.length === 0 ? (
                    <p {...stylex.props(styles.hint)}>
                      {t(
                        'bugReport.noMachines',
                        'No machines are online. Client diagnostics will still be uploaded.'
                      )}
                    </p>
                  ) : (
                    <>
                      <Select.Root
                        items={machineOptions}
                        value={machineId ?? NO_MACHINE_VALUE}
                        disabled={submitting}
                        onValueChange={(value) =>
                          setSelectedMachineId(
                            value === NO_MACHINE_VALUE ? null : (value as MachineId)
                          )
                        }
                      >
                        <Select.Trigger id="bug-report-machine">
                          <Select.Value
                            placeholder={t('bugReport.machinePlaceholder', 'Select a machine')}
                          />
                        </Select.Trigger>
                        <Select.Content>
                          {machineOptions.map((option) => (
                            <Select.Item key={option.value} value={option.value}>
                              {option.label}
                            </Select.Item>
                          ))}
                        </Select.Content>
                      </Select.Root>
                      {machineId == null ? (
                        <p {...stylex.props(styles.hint)}>
                          {t(
                            'bugReport.noMachineHint',
                            'Client diagnostics will be uploaded without machine logs.'
                          )}
                        </p>
                      ) : null}
                    </>
                  )}
                </div>
              )}
              {state.status === 'error' ? (
                <p {...stylex.props(styles.error)}>{state.message}</p>
              ) : null}
            </div>
            <Dialog.Footer>
              <Button variant="secondary" onClick={onClose}>
                {t('common.cancel', 'Cancel')}
              </Button>
              <Button
                disabled={!canSubmit}
                onClick={() => {
                  if (description.trim()) {
                    onSubmit({ machineId, description: description.trim() });
                  }
                }}
              >
                {submitting ? (
                  <>
                    <Spinner size="small" />
                    {machineId != null
                      ? t('bugReport.submitting', 'Uploading logs...')
                      : t('bugReport.submittingNoLogs', 'Submitting...')}
                  </>
                ) : machineId != null ? (
                  t('bugReport.submit', 'Share logs')
                ) : (
                  t('bugReport.submitNoLogs', 'Submit report')
                )}
              </Button>
            </Dialog.Footer>
          </>
        )}
      </Dialog.Content>
    </Dialog.Root>
  );
}
