import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { E2eeCameraScanView } from './e2ee-camera-scan-view';
import { E2eeStep } from './e2ee-step';
import { E2eeTypeCodeView } from './e2ee-type-code-view';
import { useCodeCamera } from './use-code-camera';

/** Asking for the camera, pointing it, or typing. */
export type DeviceCodeMode = 'ask' | 'scan' | 'type';

/**
 * Asks for the code the other device shows. A phone points its camera at it first; a
 * computer starts with typing or pasting it. A wrong code is answered here, with the camera
 * still on.
 */
export function E2eeDeviceCodeStep({
  mode,
  onMode,
  handheld = false,
  scan,
  typed,
  code,
  onEdit,
  onCode,
  onAgain,
  busy,
  error,
  action,
  links,
}: {
  mode: DeviceCodeMode;
  onMode: (mode: DeviceCodeMode) => void;
  /** It asked before the camera opened, so Back has somewhere to go. */
  handheld?: boolean;
  /** Before the camera opens, and what to say about a code that is none of Lody's. Absent
   * where the code can only be typed. */
  scan?: { title: string; text?: string; guide?: ReactNode; note?: string; notLody: string };
  typed: {
    title: string;
    text?: string;
    before?: ReactNode;
    guide?: ReactNode;
    autoFocus?: boolean;
  };
  /** What was typed so far. */
  code: string;
  onEdit: (text: string) => void;
  onCode: (code: string) => void;
  /** The last code may still be right: only the answer did not arrive. */
  onAgain?: () => void;
  busy: boolean;
  error?: string | null;
  /** The main way on beside the field. */
  action?: ReactNode;
  /** Quiet ways on that lead away from the code. The footer ends with the likeliest answer,
   * which a phone stacks on top, so these come first. */
  links?: ReactNode;
}) {
  const { t } = useTranslation();
  const camera = useCodeCamera(mode === 'scan', busy, onCode);
  /** The person chose typing here, so the field may take the focus. */
  const [switched, setSwitched] = useState(false);
  const go = (next: DeviceCodeMode) => {
    camera.reset();
    setSwitched(true);
    onMode(next);
  };
  const again = onAgain && !busy && (
    <Button data-testid="e2ee-approval-again" onClick={onAgain}>
      {t('e2ee.letIn.partial.again')}
    </Button>
  );

  if (mode === 'type' || !scan)
    return (
      <E2eeTypeCodeView
        dialog
        autoFocus={switched || typed.autoFocus}
        title={typed.title}
        text={typed.text}
        codeTestId="e2ee-approval-code"
        defaultValue={code}
        onEdit={onEdit}
        onCode={onCode}
        busy={busy}
        error={error}
        before={typed.before}
        guide={typed.guide}
        actions={again || action}
        links={links}
        onScan={scan && (() => go('scan'))}
        scanTestId="e2ee-approval-scan-start"
      />
    );

  if (mode === 'scan') {
    const { unknown } = camera;
    return (
      <E2eeCameraScanView
        camera={camera}
        dialog
        busy={busy}
        problem={unknown ? scan.notLody : error}
        onType={() => go('type')}
        typeTestId="e2ee-approval-type"
        cameraTestId="e2ee-approval-scan"
        onAgain={onAgain}
        againTestId="e2ee-approval-again"
        leadingLinks={
          handheld && (
            <Button variant="ghost" size="small" onClick={() => go('ask')}>
              {t('common.back')}
            </Button>
          )
        }
      />
    );
  }

  return (
    <E2eeStep
      dialog
      title={scan.title}
      text={scan.text}
      note={scan.note}
      links={
        <>
          {links}
          <Button
            variant="ghost"
            size="small"
            data-testid="e2ee-approval-type"
            onClick={() => go('type')}
          >
            {t('e2ee.letIn.type')}
          </Button>
        </>
      }
      actions={
        <Button data-testid="e2ee-approval-scan-start" onClick={() => go('scan')}>
          {t('e2ee.letIn.scan')}
        </Button>
      }
    >
      {scan.guide}
    </E2eeStep>
  );
}
