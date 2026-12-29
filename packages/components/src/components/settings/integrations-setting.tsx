import {
  useGithubWorkspaceQuery,
  useGithubWorkspaceMutation,
  useGithubWorkspaceAction,
} from '@/hooks/use-github-workspace';
import { GitHubInstallationNotice } from '@/components/settings/github-installation-notice';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { button as buttonTokens } from '@lody/ui/button/button.tokens.stylex';
import { AlertCircle, CheckCircle2, Github } from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useAtomValue } from 'jotai';
import { currentWorkspaceSlugAtom, settingsSelectedProjectKeyAtom } from '@/atoms';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { useAppCapability } from '@/lib/app-platform';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from '@/lib/toast';
import { useSettingsDataCache, type SettingsWorkspaceRepoWithStatus } from './settings-data-cache';
import { MobileIntegrationsSettings } from '@/components/mobile/mobile-integrations-settings';
import { GitHubSettingsView } from './github-settings-view';
import { GitLabIntegrationPanel } from './machine-git-hosts';
import { SettingsLineTabs } from './settings-line-tabs';
import { settingsSurface as surface } from './surface';
import { useInSettingsPane } from './settings-page-header';
import { settingsRecordsCard } from './compact-layout';
import { getGitHostPresentation } from '@/lib/git-host-presentation';
import { isElectronRenderer } from '@/lib/electron';
import { openExternalUrl } from '@/lib/native-browser';
import { getPersonalGitHubAuthorizationUrl } from '@/components/settings/github-personal-authorization';
import { usePersonalGitHubAuthorization } from '@/hooks/use-personal-github-authorization';
import { canRunAuthedWorkspaceQuery } from '@/lib/authed-convex-query';
import { invalidateGitHubTokensForWorkspace } from '@/lib/github-token';
import { useIsMobile } from '@/hooks/use-mobile';
import { isNativeAppShell } from '@/lib/native-platform';
import { useAuthenticatedConvex } from '@/hooks/use-authenticated-convex';
import { useConvexErrorMessage } from '@/hooks/use-convex-error-message';

const WIDE = '@media (min-width: 640px)';

const styles = stylex.create({
  personalIdentityCard: {
    display: 'flex',
    flexDirection: { default: 'column', [WIDE]: 'row' },
    alignItems: { default: 'stretch', [WIDE]: 'center' },
    justifyContent: { default: 'normal', [WIDE]: 'space-between' },
    gap: space[3],
    minWidth: 0,
    padding: space[3],
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--border) / 0.4)',
    borderRadius: 'var(--radius-xl)',
    backgroundColor: 'hsl(var(--background) / 0.4)',
  },
  identityDetails: { display: 'flex', alignItems: 'center', gap: space[3], minWidth: 0 },
  avatar: {
    flexShrink: 0,
    width: '40px',
    height: '40px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--border) / 0.4)',
    borderRadius: radius.full,
    objectFit: 'cover',
  },
  avatarFallback: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    width: '40px',
    height: '40px',
    borderRadius: radius.full,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 6%)`,
    color: colors.secondaryLabel,
  },
  statusIcon: { width: '16px', height: '16px' },
  identityCopy: { minWidth: 0 },
  authorizedLogin: {
    overflow: 'hidden',
    margin: 0,
    fontSize: '0.95rem',
    fontWeight: 400,
    letterSpacing: '-0.025em',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.label,
  },
  authorizationTitle: { margin: 0, fontSize: '0.9rem', fontWeight: 400, color: colors.label },
  authorizationHint: {
    overflow: 'hidden',
    margin: '2px 0 0',
    fontSize: '0.78rem',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.secondaryLabel,
  },
  authorizeButton: {
    backgroundColor: {
      default: 'color-mix(in oklab, hsl(var(--foreground) / 1) 6%, transparent)',
      '@media (hover: hover)': {
        default: null,
        ':hover': 'color-mix(in oklab, hsl(var(--foreground) / 1) 10%, transparent)',
      },
    },
    [buttonTokens.gap]: 'calc(var(--spacing) * 1)',
    alignSelf: { default: 'flex-start', '@media (min-width: 40rem)': 'auto' },
  },
  authorizeIcon: { width: '14px', height: '14px' },
  integrationsShell: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    minWidth: 0,
  },
  tabIcon: { width: '14px', height: '14px', flexShrink: 0 },
  localGitHubNote: {
    margin: 0,
    padding: space[4],
    fontSize: text.subheadlineSize,
    lineHeight: 1.5,
    color: colors.secondaryLabel,
  },
});

export type GitHubPersonalIdentityAuthorizationState = 'missing' | 'authorized' | 'expired';

export type GitHubPersonalIdentityProfile = {
  login: string;
  name?: string;
  avatarUrl?: string;
  htmlUrl?: string;
};

export type GitHubPersonalIdentitySettingsCardProps = {
  enabled: boolean;
  authorizationState: GitHubPersonalIdentityAuthorizationState;
  githubAccountId?: string;
  profile?: GitHubPersonalIdentityProfile;
  settingsLoading?: boolean;
  updating?: boolean;
  authorizing?: boolean;
  workspaceReady?: boolean;
  canAuthorize?: boolean;
  onToggle: (enabled: boolean) => void;
  onAuthorize: () => void;
};

export function GitHubPersonalIdentitySettingsCard({
  enabled,
  authorizationState,
  githubAccountId,
  profile,
  authorizing = false,
  workspaceReady = true,
  canAuthorize = true,
  onAuthorize,
}: GitHubPersonalIdentitySettingsCardProps) {
  const { t } = useTranslation();
  const authorizationReady = authorizationState === 'authorized';
  const avatarFallbackUrl = githubAccountId
    ? `https://avatars.githubusercontent.com/u/${githubAccountId}?v=4`
    : undefined;
  const avatarUrl = profile?.avatarUrl ?? avatarFallbackUrl;

  /* Mobile only: the parent renders the toggle row with `MobileSettingsRowGroup`,
     so this is just the "act-as-you" details panel. Desktop draws the identity
     row itself (`GitHubSettingsView`). */
  if (!enabled && authorizationReady) return null;
  return (
    <div {...stylex.props(styles.personalIdentityCard)}>
      <div {...stylex.props(styles.identityDetails)}>
        {authorizationReady && avatarUrl ? (
          <img src={avatarUrl} alt="" width={40} height={40} {...stylex.props(styles.avatar)} />
        ) : (
          <div {...stylex.props(styles.avatarFallback)}>
            {authorizationReady ? (
              <CheckCircle2 {...stylex.props(styles.statusIcon)} />
            ) : (
              <AlertCircle {...stylex.props(styles.statusIcon)} />
            )}
          </div>
        )}
        <div {...stylex.props(styles.identityCopy)}>
          {authorizationReady ? (
            <p {...stylex.props(styles.authorizedLogin)}>
              {profile?.login
                ? `@${profile.login}`
                : t('settings.integrations.github.personalIdentityAuthorized', 'Connected')}
            </p>
          ) : (
            <>
              <p {...stylex.props(styles.authorizationTitle)}>
                {t(
                  'settings.integrations.github.personalIdentityNeedsAuth',
                  'Authorization needed'
                )}
              </p>
              <p {...stylex.props(styles.authorizationHint)}>
                {t(
                  'settings.integrations.github.personalIdentityMissing',
                  'Authorize to act as you.'
                )}
              </p>
            </>
          )}
        </div>
      </div>
      {!authorizationReady && canAuthorize && (
        <Button
          size="small"
          variant="ghost"
          xstyle={styles.authorizeButton}
          onClick={onAuthorize}
          disabled={!workspaceReady || authorizing}
        >
          {authorizing ? (
            <Spinner diameter="calc(var(--spacing) * 3.5)" />
          ) : (
            <Github {...stylex.props(styles.authorizeIcon)} />
          )}
          {t('settings.integrations.github.personalIdentityAuthorize', 'Authorize')}
        </Button>
      )}
    </div>
  );
}

type GitIntegrationProviderTab = 'github' | 'gitlab';

export function IntegrationsSettingsComponent() {
  const { t } = useTranslation();
  const inSettingsPane = useInSettingsPane();
  const githubIntegrationAvailable = useAppCapability('githubIntegration');
  const target = useAtomValue(settingsSelectedProjectKeyAtom);
  const [activeProvider, setActiveProvider] = useState<GitIntegrationProviderTab>(() =>
    githubIntegrationAvailable && !target?.startsWith('gitlab:') ? 'github' : 'gitlab'
  );

  const GitHubBrandIcon = getGitHostPresentation('github').BrandIcon;
  const GitLabBrandIcon = getGitHostPresentation('gitlab').BrandIcon;

  const tabs = useMemo(
    () => [
      {
        id: 'github' as const,
        label: 'GitHub',
        leading: <GitHubBrandIcon {...stylex.props(styles.tabIcon)} aria-hidden="true" />,
      },
      {
        id: 'gitlab' as const,
        label: 'GitLab',
        leading: <GitLabBrandIcon {...stylex.props(styles.tabIcon)} aria-hidden="true" />,
      },
    ],
    [GitHubBrandIcon, GitLabBrandIcon]
  );

  return (
    <div {...stylex.props(inSettingsPane && surface.container, styles.integrationsShell)}>
      <SettingsLineTabs
        tabs={tabs}
        current={activeProvider}
        onChange={setActiveProvider}
        ruled
        label={t('settings.subpages.gitIntegrations', 'Git integrations')}
      />
      {activeProvider === 'github' ? (
        githubIntegrationAvailable ? (
          <CloudIntegrationsSettings />
        ) : (
          <section {...stylex.props(settingsRecordsCard)}>
            <p {...stylex.props(styles.localGitHubNote)}>
              {t(
                'settings.integrations.github.localModeNote',
                'In local mode, GitHub repositories use your machine’s local Git and gh CLI credentials automatically. GitHub App cloud syncing is not required.'
              )}
            </p>
          </section>
        )
      ) : (
        <GitLabIntegrationPanel />
      )}
    </div>
  );
}

function CloudIntegrationsSettings() {
  const { t } = useTranslation();
  const getConvexErrorMessage = useConvexErrorMessage();
  const isMobile = useIsMobile();
  const {
    workspaceId: currentWorkspaceId,
    canManageGithub: canManage,
    workspaceReposWithStatus,
    workspaceReposLoading,
  } = useSettingsDataCache();
  const currentWorkspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const {
    claimAutomaticCommand,
    isAuthenticated: isConvexAuthenticated,
    isLoading: isConvexAuthLoading,
  } = useAuthenticatedConvex();
  const authedWorkspaceId = canRunAuthedWorkspaceQuery(currentWorkspaceId, isConvexAuthenticated)
    ? currentWorkspaceId
    : null;
  const workspaceAuthReady = authedWorkspaceId !== null;
  const authorizePersonal = usePersonalGitHubAuthorization(authedWorkspaceId, currentWorkspaceSlug);
  const workspaceAuthPending =
    Boolean(currentWorkspaceId) && (isConvexAuthLoading || !isConvexAuthenticated);
  const authorizeInBrowser = isElectronRenderer() || isNativeAppShell();
  const canAuthorizePersonalGitHub = Boolean(currentWorkspaceSlug);

  const personalOperationSettings = useGithubWorkspaceQuery(
    cloudOperations.github.getPersonalOperationSettings,
    currentWorkspaceId ? { workspaceId: currentWorkspaceId } : 'skip'
  );
  const createGitHubInstallState = useGithubWorkspaceAction(
    cloudOperations.github.createGitHubInstallState
  );
  const setRepoEnabled = useGithubWorkspaceMutation(cloudOperations.github.setRepoEnabled);
  const setPersonalOperationPreference = useGithubWorkspaceMutation(
    cloudOperations.github.setPersonalOperationPreference
  );
  const refreshPersonalGitHubProfile = useGithubWorkspaceAction(
    cloudOperations.github.refreshPersonalGitHubProfile
  );
  const [installNeedsAuthorization, setInstallNeedsAuthorization] = useState(false);
  const [connectingToGitHub, setConnectingToGitHub] = useState(false);
  const [updatingPersonalPreference, setUpdatingPersonalPreference] = useState(false);
  const [authorizingPersonalGitHub, setAuthorizingPersonalGitHub] = useState(false);

  // Track optimistic toggle states: repoFullName -> desired enabled state
  const [optimisticToggles, setOptimisticToggles] = useState<Record<string, boolean>>({});

  const [prevWorkspaceId, setPrevWorkspaceId] = useState(currentWorkspaceId);
  if (prevWorkspaceId !== currentWorkspaceId) {
    setPrevWorkspaceId(currentWorkspaceId);
    setOptimisticToggles({});
  }

  // Clear optimistic state when server data updates
  useEffect(() => {
    if (!workspaceReposWithStatus) return;
    setOptimisticToggles((prev) => {
      const next: Record<string, boolean> = {};
      for (const [key, val] of Object.entries(prev)) {
        const serverRepo = workspaceReposWithStatus.find((r) => r.repoFullName === key);
        // Keep optimistic state only if server hasn't caught up yet
        if (serverRepo && serverRepo.enabled !== val) {
          next[key] = val;
        }
      }
      return next;
    });
  }, [workspaceReposWithStatus]);

  const repos = useMemo<SettingsWorkspaceRepoWithStatus[]>(() => {
    if (!workspaceReposWithStatus) return [];
    return workspaceReposWithStatus.map((repo) => ({
      ...repo,
      enabled: optimisticToggles[repo.repoFullName] ?? repo.enabled,
    }));
  }, [workspaceReposWithStatus, optimisticToggles]);

  const showGitHubConnectSpinner = connectingToGitHub || workspaceAuthPending;
  const personalIdentityEnabled = personalOperationSettings?.enabled ?? false;
  const personalAuthorizationState = personalOperationSettings?.authorization.state ?? 'missing';
  const personalAuthorization =
    personalOperationSettings?.authorization.state === 'authorized' ||
    personalOperationSettings?.authorization.state === 'expired'
      ? personalOperationSettings.authorization
      : undefined;
  const personalGithubAccountId = personalAuthorization?.githubAccountId;
  const personalGithubProfile = personalAuthorization?.profile;

  const handleConnectGitHub = useCallback(async () => {
    if (!canManage) {
      toast.error(t('settings.integrations.github.adminRequired'));
      return;
    }
    if (!currentWorkspaceId) {
      console.error('Workspace ID missing when attempting to connect GitHub');
      return;
    }
    if (!authedWorkspaceId) {
      toast.info(
        t(
          'settings.integrations.github.authRefreshing',
          'Refreshing your session. Please try again in a moment.'
        )
      );
      return;
    }

    if (personalOperationSettings === undefined) return;
    if (personalAuthorizationState !== 'authorized') {
      setInstallNeedsAuthorization(true);
      return;
    }
    setInstallNeedsAuthorization(false);
    const githubAppName = import.meta.env.VITE_GITHUB_APP_NAME || 'lodyai';
    const isElectron = isElectronRenderer();
    const popup = isElectron ? null : window.open('', '_blank');
    setConnectingToGitHub(true);

    try {
      const { state } = await createGitHubInstallState({
        workspaceId: authedWorkspaceId,
        workspaceSlug: currentWorkspaceSlug ?? undefined,
        returnTarget: isElectron ? 'desktop' : 'web',
      });
      const installUrl = `https://github.com/apps/${githubAppName}/installations/new?state=${encodeURIComponent(state)}`;
      let openedExternally = false;
      if (isElectron) {
        openedExternally = await openExternalUrl(installUrl);
        if (!openedExternally) {
          throw new Error(
            t('settings.integrations.github.connectFailed', 'Failed to start GitHub installation')
          );
        }
      } else if (popup) {
        popup.opener = null;
        popup.location.href = installUrl;
        openedExternally = true;
      } else {
        openedExternally = await openExternalUrl(installUrl);
      }

      if (!openedExternally) {
        window.location.assign(installUrl);
      }
    } catch (err) {
      popup?.close();
      const message = getConvexErrorMessage(
        err,
        t('settings.integrations.github.connectFailed', 'Failed to start GitHub installation')
      );
      toast.error(message);
    } finally {
      setConnectingToGitHub(false);
    }
  }, [
    authedWorkspaceId,
    canManage,
    createGitHubInstallState,
    currentWorkspaceId,
    currentWorkspaceSlug,
    getConvexErrorMessage,
    personalAuthorizationState,
    personalOperationSettings,
    t,
  ]);

  const handleToggleRepo = useCallback(
    async (repoFullName: string, enabled: boolean) => {
      if (!authedWorkspaceId) return;

      // Optimistic update
      setOptimisticToggles((prev) => ({ ...prev, [repoFullName]: enabled }));

      try {
        await setRepoEnabled({
          workspaceId: authedWorkspaceId,
          repoFullName,
          enabled,
        });
      } catch (err) {
        // Revert optimistic update
        setOptimisticToggles((prev) => {
          const next = { ...prev };
          delete next[repoFullName];
          return next;
        });
        const message = getConvexErrorMessage(
          err,
          t('settings.integrations.github.repoUpdateFailed', 'Failed to update repository')
        );
        toast.error(message);
      }
    },
    [authedWorkspaceId, getConvexErrorMessage, setRepoEnabled, t]
  );

  useEffect(() => {
    if (!authedWorkspaceId) return;
    if (personalAuthorizationState !== 'authorized') return;
    if (personalGithubProfile?.login) return;
    const key = `${authedWorkspaceId}:${personalGithubAccountId ?? 'unknown'}`;
    if (!claimAutomaticCommand(`github-profile-refresh:${key}`)) return;
    void refreshPersonalGitHubProfile({ workspaceId: authedWorkspaceId }).catch((error) => {
      getConvexErrorMessage(error, 'Failed to refresh GitHub profile.');
    });
  }, [
    authedWorkspaceId,
    claimAutomaticCommand,
    currentWorkspaceId,
    getConvexErrorMessage,
    personalAuthorizationState,
    personalGithubAccountId,
    personalGithubProfile,
    refreshPersonalGitHubProfile,
  ]);

  const handleTogglePersonalIdentity = useCallback(
    async (enabled: boolean) => {
      if (!authedWorkspaceId) return;
      setUpdatingPersonalPreference(true);
      try {
        await setPersonalOperationPreference({
          workspaceId: authedWorkspaceId,
          enabled,
        });
        // Cached write app tokens must not survive a personal identity toggle.
        invalidateGitHubTokensForWorkspace(authedWorkspaceId);
      } catch (err) {
        const message = getConvexErrorMessage(
          err,
          t('settings.integrations.github.personalIdentityUpdateFailed', 'Update failed')
        );
        toast.error(message);
      } finally {
        setUpdatingPersonalPreference(false);
      }
    },
    [authedWorkspaceId, getConvexErrorMessage, setPersonalOperationPreference, t]
  );

  const handleAuthorizePersonalGitHub = useCallback(async () => {
    if (!authedWorkspaceId || !canAuthorizePersonalGitHub) return;
    setAuthorizingPersonalGitHub(true);
    try {
      if (authorizeInBrowser) {
        const opened = await openExternalUrl(
          getPersonalGitHubAuthorizationUrl(currentWorkspaceSlug!, {
            installation: installNeedsAuthorization,
          })
        );
        if (!opened) {
          throw new Error(
            t('settings.integrations.github.personalIdentityAuthFailed', 'Authorization failed')
          );
        }
        setAuthorizingPersonalGitHub(false);
        return;
      }
      await authorizePersonal();
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : t('settings.integrations.github.personalIdentityAuthFailed', 'Authorization failed');
      toast.error(message);
      setAuthorizingPersonalGitHub(false);
    }
  }, [
    authorizePersonal,
    authedWorkspaceId,
    authorizeInBrowser,
    canAuthorizePersonalGitHub,
    installNeedsAuthorization,
    currentWorkspaceSlug,
    t,
  ]);

  if (isMobile) return <MobileIntegrationsSettings />;

  return (
    <GitHubSettingsView
      embedded
      installationNotice={
        <GitHubInstallationNotice
          needsAuthorization={
            installNeedsAuthorization && personalAuthorizationState !== 'authorized'
          }
          authorized={personalAuthorizationState === 'authorized'}
          onAuthorize={() => void handleAuthorizePersonalGitHub()}
          disabled={!workspaceAuthReady || authorizingPersonalGitHub}
        />
      }
      key={currentWorkspaceId ?? 'none'}
      canManage={canManage}
      workspaceReady={workspaceAuthReady}
      connecting={showGitHubConnectSpinner}
      onConnect={() => {
        void handleConnectGitHub();
      }}
      identity={{
        enabled: personalIdentityEnabled,
        authorizationState: personalAuthorizationState,
        githubAccountId: personalGithubAccountId,
        profile: personalGithubProfile,
        settingsLoading: personalOperationSettings === undefined,
        updating: updatingPersonalPreference,
        authorizing: authorizingPersonalGitHub,
        workspaceReady: workspaceAuthReady,
        canAuthorize: canAuthorizePersonalGitHub,
        onToggle: (checked) => {
          void handleTogglePersonalIdentity(checked);
        },
        onAuthorize: () => {
          void handleAuthorizePersonalGitHub();
        },
      }}
      repos={repos}
      reposLoading={workspaceReposLoading}
      onToggleRepo={(repoFullName, enabled) => {
        void handleToggleRepo(repoFullName, enabled);
      }}
    />
  );
}
