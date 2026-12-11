import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Tooltip } from '@lody/ui/tooltip';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { text } from '@lody/ui/tokens/scales.stylex';
import {
  cleanE2eeDeviceLabel,
  shortE2eeDeviceId,
  type E2eeDeviceNote,
} from '@lody/shared/e2ee-device-notes';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';

const styles = stylex.create({
  identity: { display: 'flex', flexDirection: 'column', minWidth: 0 },
  name: { color: colors.label, overflowWrap: 'anywhere' },
  detail: {
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
  },
  marker: {
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    marginInlineStart: '0.4em',
    cursor: 'help',
  },
});

export function E2eeNoteMarker() {
  const { t } = useTranslation();
  return (
    <Tooltip.Root>
      <Tooltip.Trigger
        render={
          <span data-testid="e2ee-note-marker" {...stylex.props(styles.marker)}>
            {t('e2ee.deviceIdentity.noteMarker')}
          </span>
        }
      />
      <Tooltip.Content>{t('e2ee.deviceIdentity.noteHelp')}</Tooltip.Content>
    </Tooltip.Root>
  );
}

/** A requested name as every approval surface shows it, which is also what its note keeps. */
export const useRequestedDeviceName = () => {
  const { t } = useTranslation();
  return (deviceName: string) =>
    cleanE2eeDeviceLabel(deviceName) ?? t('e2ee.deviceIdentity.personal');
};

/** The approver's recorded time, "Dec 10, 7:47 PM"; the year only when it is not this one. */
export function formatE2eeApprovalTime(at: number, language: string | undefined): string {
  const date = new Date(at);
  return new Intl.DateTimeFormat(toIntlLocaleOrEn(language), {
    ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }),
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

export function E2eeRequestedAt({ at }: { at: number }) {
  const { t, i18n } = useTranslation();
  return t('e2ee.deviceIdentity.requestedAt', { time: formatE2eeApprovalTime(at, i18n?.language) });
}

/**
 * A device as people recognise it: its note when one is readable, otherwise its ledger
 * type, and always its ID. Shared by every surface that names a device.
 */
export function E2eeDeviceNoteIdentity(props: {
  deviceId: string | undefined;
  kind: 'personal' | 'machine' | 'recovery';
  note?: E2eeDeviceNote | undefined;
  /** Workspace-owned fallback for a device without a note, never a server label. */
  fallbackLabel?: string | undefined;
}) {
  const { t, i18n } = useTranslation();
  const { note } = props;
  const type = t(`e2ee.deviceIdentity.${props.kind}`);
  const label = note?.label ?? props.fallbackLabel;
  return (
    <div data-testid="e2ee-device-note-identity" {...stylex.props(styles.identity)}>
      <span dir="auto" {...stylex.props(styles.name)}>
        {label ?? type}
        {note?.label && label === note.label && <E2eeNoteMarker />}
      </span>
      <span {...stylex.props(styles.detail)}>
        {[
          label ? type : '',
          props.deviceId
            ? `${t('e2ee.deviceIdentity.identifier')} ${shortE2eeDeviceId(props.deviceId)}`
            : '',
          note?.approvedAt
            ? t('e2ee.deviceIdentity.approvedAt', {
                time: formatE2eeApprovalTime(note.approvedAt, i18n?.language),
              })
            : '',
        ]
          .filter(Boolean)
          .join(' · ')}
      </span>
    </div>
  );
}
