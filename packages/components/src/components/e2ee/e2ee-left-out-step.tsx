import { useTranslation } from 'react-i18next';
import { useNameList } from '@/hooks/use-name-list';
import { E2eeNamedButton } from './e2ee-named-button';
import { E2eeStep } from './e2ee-step';

/** The other device let this one in, but not to the workspace the person came for. */
export function E2eeLeftOutStep({
  workspaceName: workspace,
  opened,
  onOpen,
  onAgain,
}: {
  workspaceName: string;
  /** What it opens instead; at least one. */
  opened: readonly { workspaceId: string; name: string }[];
  onOpen?: (workspaceId: string) => void;
  onAgain: () => void;
}) {
  const { t } = useTranslation();
  const listed = useNameList();
  const first = onOpen && opened[0];
  return (
    <E2eeStep
      testId="e2ee-left-out"
      title={t('e2ee.openHere.leftOut.title', {
        count: opened.length,
        opened: listed(opened),
        workspace,
      })}
      text={t('e2ee.openHere.leftOut.text', { workspace })}
      actions={
        first && (
          <E2eeNamedButton size="large" onClick={() => onOpen(first.workspaceId)}>
            {t('e2ee.team.openWorkspace', { workspace: first.name })}
          </E2eeNamedButton>
        )
      }
      links={
        <E2eeNamedButton
          variant="ghost"
          size="small"
          data-testid="e2ee-ask-again"
          onClick={onAgain}
        >
          {t('e2ee.openHere.leftOut.again', { workspace })}
        </E2eeNamedButton>
      }
    />
  );
}
