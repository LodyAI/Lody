import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { useNameList } from '@/hooks/use-name-list';
import { hasWorkspaceRole } from '@/lib/has-workspace-role';
import type { E2eeWorkspacePerson } from '../pages/e2ee-workspace-removal';
import { E2eeCopyMessage } from './e2ee-copy-message';
import { E2eeGuideSteps } from './e2ee-guide-steps';
import { E2eeNamedButton } from './e2ee-named-button';
import { E2eeStep } from './e2ee-step';

const styles = stylex.create({
  group: { display: 'grid', gap: space[1], overflowWrap: 'anywhere' },
  heading: { margin: 0, fontSize: text.bodySize, lineHeight: text.bodyLeading, fontWeight: 500 },
  detail: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
    textWrap: 'pretty',
  },
});

/** Names who can invite this person again. Nobody can do that for an owner, so an owner
 * learns what a teammate can still save. */
export function E2eeWhoCanHelpStep({
  workspaceName: workspace,
  role,
  me,
  others,
  handheld,
  onNobody,
}: {
  workspaceName: string;
  role: string;
  /** How the others know this person. */
  me: string;
  /** Everybody else in the workspace; empty when the account's list does not say. */
  others: readonly E2eeWorkspacePerson[];
  handheld: boolean;
  /** No teammate opens it, either. */
  onNobody: () => void;
}) {
  const { t } = useTranslation();
  const listed = useNameList();
  if (hasWorkspaceRole(role, 'owner'))
    return (
      <E2eeStep
        testId="e2ee-who-can-help"
        title={t('e2ee.away.owner.title')}
        text={t('e2ee.away.owner.text', { workspace })}
        actions={
          <E2eeCopyMessage
            variant="primary"
            collapsible
            message={t('e2ee.away.owner.message', { workspace })}
          />
        }
        links={
          <E2eeNamedButton
            variant="ghost"
            size="small"
            data-testid="e2ee-nobody-else-opens"
            onClick={onNobody}
          >
            {t('e2ee.away.owner.nobody', { workspace })}
          </E2eeNamedButton>
        }
      />
    );
  const named = (wanted: string) =>
    others.flatMap(({ role: theirs, name, email }) => {
      const known = name || email;
      return known && hasWorkspaceRole(theirs, wanted) ? [{ name: known }] : [];
    });
  const owners = named('owner');
  // Only an owner can remove an admin, which a new invitation needs first.
  const isAdmin = hasWorkspaceRole(role, 'admin');
  const admins = isAdmin ? [] : named('admin');
  return (
    <E2eeStep
      testId="e2ee-who-can-help"
      title={t('e2ee.away.invite.title')}
      actions={
        <E2eeCopyMessage
          variant="primary"
          collapsible
          message={t('e2ee.away.invite.message', { workspace, me })}
        />
      }
    >
      <div {...stylex.props(styles.group)}>
        <h2 {...stylex.props(styles.heading)}>
          {t('e2ee.away.invite.ask', { name: owners[0]?.name ?? t('e2ee.away.invite.ownerOf') })}
        </h2>
        {admins.length > 0 && (
          <p {...stylex.props(styles.detail)}>
            {t('e2ee.away.invite.admins', { count: admins.length, names: listed(admins) })}
          </p>
        )}
      </div>
      <E2eeGuideSteps
        steps={[
          t('e2ee.away.invite.request', { workspace }),
          t(`e2ee.away.invite.openLink.${handheld ? 'phone' : 'computer'}`),
        ]}
      />
      <div {...stylex.props(styles.group)}>
        <h2 {...stylex.props(styles.heading)}>{t('e2ee.away.invite.changes')}</h2>
        <p {...stylex.props(styles.detail)}>
          {t(isAdmin ? 'e2ee.away.invite.textAdmin' : 'e2ee.away.invite.text', { workspace })}
        </p>
      </div>
    </E2eeStep>
  );
}
