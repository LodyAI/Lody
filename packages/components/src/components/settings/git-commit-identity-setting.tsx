import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAtomValue } from 'jotai';
import * as stylex from '@stylexjs/stylex';
import {
  buildGitHubNoreplyEmail,
  DEFAULT_MEMBER_GIT_IDENTITY_PREFERENCE,
  getServerNow,
  MemberGitIdentityPreferenceInputSchema,
  resolveConfiguredLodyGitIdentity,
  type GitCommitIdentityMode,
  type GitIdentityAccountProfile,
  type MemberGitIdentityPreference,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Select } from '@lody/ui/select';
import { Switch } from '@lody/ui/switch';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { userAtom } from '@/atoms';
import { useAppCapability } from '@/lib/app-platform';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { toast } from '@/lib/toast';
import { retryWorkspaceCatalog } from '@/lib/workspace-catalog-room';
import {
  deleteWorkspaceMemberGitIdentity,
  writeWorkspaceMemberGitIdentity,
} from '@/lib/workspace-catalog-write';
import { useGithubWorkspaceQuery } from '@/hooks/use-github-workspace';
import { useWorkspaceCatalog } from '@/hooks/use-workspace-catalog';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { CompactRow, CompactSection } from './compact-layout';
import {
  MobileSettingsRow,
  MobileSettingsRowGroup,
  MobileSettingsSection,
} from '@/components/mobile/mobile-settings-row';

const styles = stylex.create({
  selectWrap: {
    minWidth: '210px',
    maxWidth: '100%',
  },
  helperStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
  },
  previewValue: {
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, monospace)',
    fontSize: text.captionSize,
    color: colors.label,
    wordBreak: 'break-all',
  },
  warningRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1.5],
    color: colors.warning,
  },
  customForm: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    width: '100%',
  },
  customFields: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: space[2],
    alignItems: 'center',
  },
  customInputWrap: {
    flexGrow: 1,
    flexBasis: '160px',
    minWidth: 0,
  },
  customActions: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
  },
  errorText: {
    fontSize: text.footnoteSize,
    color: colors.destructive,
  },
  mobileFormPad: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    width: '100%',
  },
});

const isGitCommitIdentityMode = (value: unknown): value is GitCommitIdentityMode =>
  value === 'auto' || value === 'account' || value === 'github_noreply' || value === 'custom';

function useMemberGitIdentitySettings() {
  const { t } = useTranslation();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const user = useAtomValue(userAtom);
  const catalog = useWorkspaceCatalog();
  const hasCloudAccount = useAppCapability('cloudAccount');
  const hasGithubIntegration = useAppCapability('githubIntegration');
  const { openSettings } = useOpenSettings();

  const personalOperationSettings = useGithubWorkspaceQuery(
    cloudOperations.github.getPersonalOperationSettings,
    hasGithubIntegration && runtime?.workspaceId ? { workspaceId: runtime.workspaceId } : 'skip'
  );

  const userId = user?.id?.trim() || null;
  const catalogReady = catalog.loaded;
  const catalogFailed = !catalog.loaded && catalog.failed;
  const savedPreference = useMemo(
    () => (userId ? catalog.memberGitIdentities[userId] : undefined),
    [catalog.memberGitIdentities, userId]
  );
  const effectivePreference = savedPreference ?? DEFAULT_MEMBER_GIT_IDENTITY_PREFERENCE;
  const effectiveModeRef = useRef(effectivePreference.mode);
  effectiveModeRef.current = effectivePreference.mode;

  const [selectedMode, setSelectedMode] = useState<GitCommitIdentityMode>(effectivePreference.mode);
  const [customName, setCustomName] = useState(effectivePreference.customName ?? '');
  const [customEmail, setCustomEmail] = useState(effectivePreference.customEmail ?? '');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setSelectedMode(effectivePreference.mode);
    setCustomName(effectivePreference.customName ?? '');
    setCustomEmail(effectivePreference.customEmail ?? '');
    setValidationError(null);
  }, [
    effectivePreference.mode,
    effectivePreference.customName,
    effectivePreference.customEmail,
    effectivePreference.updatedAt,
  ]);

  const githubAuthorization = personalOperationSettings?.authorization;
  const githubProfile =
    githubAuthorization && githubAuthorization.state !== 'missing'
      ? githubAuthorization.profile
      : undefined;
  const githubAccountId =
    githubProfile?.githubAccountId ??
    (githubAuthorization && githubAuthorization.state !== 'missing'
      ? githubAuthorization.githubAccountId
      : undefined);
  const githubLogin = githubProfile?.login;

  const accountProfile: GitIdentityAccountProfile = useMemo(
    () => ({
      name: hasCloudAccount ? (user?.name ?? githubProfile?.name) : undefined,
      email: hasCloudAccount ? user?.email : undefined,
      githubAccountId,
      githubLogin,
    }),
    [hasCloudAccount, user?.name, user?.email, githubProfile?.name, githubAccountId, githubLogin]
  );

  const githubNoreplyEmail = useMemo(
    () => buildGitHubNoreplyEmail(githubAccountId, githubLogin),
    [githubAccountId, githubLogin]
  );

  const previewIdentity = useMemo(
    () =>
      resolveConfiguredLodyGitIdentity(
        {
          mode: selectedMode,
          customName: selectedMode === 'custom' ? customName : undefined,
          customEmail: selectedMode === 'custom' ? customEmail : undefined,
        },
        accountProfile
      ),
    [selectedMode, customName, customEmail, accountProfile]
  );

  const canWrite = Boolean(runtime && userId);
  const controlsDisabled = saving || !catalogReady;

  const handleRetryCatalog = useCallback(() => {
    if (runtime) retryWorkspaceCatalog(runtime);
  }, [runtime]);

  const persistPreference = useCallback(
    async (next: MemberGitIdentityPreference): Promise<boolean> => {
      if (!runtime || !userId || !catalogReady) return false;
      setSaving(true);
      try {
        if (next.mode === 'auto' && !next.overrideMyMachine) {
          await deleteWorkspaceMemberGitIdentity(
            { workspaceId: runtime.workspaceId, writer: runtime.writer, repo: runtime.repo },
            userId
          );
        } else {
          await writeWorkspaceMemberGitIdentity(
            { workspaceId: runtime.workspaceId, writer: runtime.writer, repo: runtime.repo },
            userId,
            next
          );
        }
        setValidationError(null);
        return true;
      } catch {
        toast.error(
          t(
            'settings.general.gitIdentity.saveFailed',
            'Failed to save Git commit identity preference.'
          )
        );
        return false;
      } finally {
        setSaving(false);
      }
    },
    [catalogReady, runtime, userId, t]
  );

  const handleModeChange = useCallback(
    (nextMode: GitCommitIdentityMode) => {
      if (!catalogReady) return;
      setSelectedMode(nextMode);
      setValidationError(null);
      if (nextMode === 'custom') {
        const parsed = MemberGitIdentityPreferenceInputSchema.safeParse({
          mode: 'custom',
          overrideMyMachine: effectivePreference.overrideMyMachine,
          customName,
          customEmail,
        });
        if (parsed.success) {
          void persistPreference({
            mode: 'custom',
            overrideMyMachine: effectivePreference.overrideMyMachine,
            customName: parsed.data.customName?.trim(),
            customEmail: parsed.data.customEmail?.trim(),
            updatedAt: getServerNow(),
          });
        }
        return;
      }
      void persistPreference({
        mode: nextMode,
        overrideMyMachine: effectivePreference.overrideMyMachine,
        updatedAt: getServerNow(),
      }).then((saved) => {
        if (!saved) {
          setSelectedMode((current) => (current === nextMode ? effectiveModeRef.current : current));
        }
      });
    },
    [
      catalogReady,
      customEmail,
      customName,
      effectivePreference.overrideMyMachine,
      persistPreference,
    ]
  );

  const handleSaveCustom = useCallback(() => {
    if (!catalogReady) return;
    const parsed = MemberGitIdentityPreferenceInputSchema.safeParse({
      mode: 'custom',
      overrideMyMachine: effectivePreference.overrideMyMachine,
      customName,
      customEmail,
    });
    if (!parsed.success) {
      setValidationError(
        t(
          'settings.general.gitIdentity.customValidationError',
          'Enter a valid Git name and email address.'
        )
      );
      return;
    }
    void persistPreference({
      mode: 'custom',
      overrideMyMachine: effectivePreference.overrideMyMachine,
      customName: parsed.data.customName?.trim(),
      customEmail: parsed.data.customEmail?.trim(),
      updatedAt: getServerNow(),
    });
  }, [
    catalogReady,
    customEmail,
    customName,
    effectivePreference.overrideMyMachine,
    persistPreference,
    t,
  ]);

  const handleOverrideChange = useCallback(
    (checked: boolean) => {
      if (!catalogReady) return;
      if (selectedMode === 'custom') {
        const parsed = MemberGitIdentityPreferenceInputSchema.safeParse({
          mode: 'custom',
          overrideMyMachine: checked,
          customName,
          customEmail,
        });
        if (!parsed.success) {
          setValidationError(
            t(
              'settings.general.gitIdentity.customValidationError',
              'Enter a valid Git name and email address.'
            )
          );
          return;
        }
        void persistPreference({
          mode: 'custom',
          overrideMyMachine: checked,
          customName: parsed.data.customName?.trim(),
          customEmail: parsed.data.customEmail?.trim(),
          updatedAt: getServerNow(),
        });
        return;
      }
      void persistPreference({
        mode: effectivePreference.mode,
        overrideMyMachine: checked,
        updatedAt: getServerNow(),
      });
    },
    [
      catalogReady,
      customEmail,
      customName,
      effectivePreference.mode,
      persistPreference,
      selectedMode,
      t,
    ]
  );

  const modeOptions = useMemo(() => {
    const options: Array<{ value: GitCommitIdentityMode; label: string }> = [];
    if (hasCloudAccount) {
      options.push({
        value: 'auto',
        label: t(
          'settings.general.gitIdentity.mode.auto',
          'Auto (GitHub noreply, then Lody account)'
        ),
      });
      if (hasGithubIntegration) {
        options.push({
          value: 'github_noreply',
          label: t('settings.general.gitIdentity.mode.githubNoreply', 'GitHub anonymous (noreply)'),
        });
      }
      options.push({
        value: 'account',
        label: t('settings.general.gitIdentity.mode.account', 'Lody account'),
      });
    } else {
      options.push({
        value: 'auto',
        label: t('settings.general.gitIdentity.mode.machineDefault', 'Machine Git config only'),
      });
    }
    options.push({
      value: 'custom',
      label: t('settings.general.gitIdentity.mode.custom', 'Custom name & email'),
    });
    return options;
  }, [hasCloudAccount, hasGithubIntegration, t]);

  const customDirty =
    selectedMode === 'custom' &&
    (effectivePreference.mode !== 'custom' ||
      customName.trim() !== (effectivePreference.customName ?? '') ||
      customEmail.trim() !== (effectivePreference.customEmail ?? ''));

  const missingGithubLink =
    selectedMode === 'github_noreply' && hasGithubIntegration && !githubNoreplyEmail;

  const openGithubSettings = useCallback(() => {
    openSettings('github');
  }, [openSettings]);

  return {
    canWrite,
    catalogReady,
    catalogFailed,
    controlsDisabled,
    saving,
    hasCloudAccount,
    selectedMode,
    overrideMyMachine: effectivePreference.overrideMyMachine,
    customName,
    customEmail,
    setCustomName,
    setCustomEmail,
    validationError,
    setValidationError,
    previewIdentity,
    modeOptions,
    customDirty,
    missingGithubLink,
    handleModeChange,
    handleSaveCustom,
    handleOverrideChange,
    handleRetryCatalog,
    openGithubSettings,
  };
}

export function GitCommitIdentitySection() {
  const { t } = useTranslation();
  const state = useMemberGitIdentitySettings();
  const overrideLabelId = useId();
  const overrideHelperId = useId();

  if (!state.canWrite) return null;

  const identityHelper = (
    <div {...stylex.props(styles.helperStack)}>
      {state.catalogFailed ? (
        <span {...stylex.props(styles.warningRow)}>
          <span>
            {t(
              'settings.general.gitIdentity.loadFailed',
              'Could not load your saved Git commit identity for this workspace.'
            )}
          </span>
          <Button variant="secondary" size="small" onClick={state.handleRetryCatalog}>
            {t('common.retry', 'Retry')}
          </Button>
        </span>
      ) : !state.catalogReady ? (
        <span>
          {t(
            'settings.general.gitIdentity.loading',
            'Loading your Git commit identity for this workspace…'
          )}
        </span>
      ) : state.previewIdentity ? (
        <span>
          {t('settings.general.gitIdentity.previewPrefix', 'Commit author:')}{' '}
          <span {...stylex.props(styles.previewValue)}>
            {state.previewIdentity.name} &lt;{state.previewIdentity.email}&gt;
          </span>
        </span>
      ) : state.missingGithubLink ? (
        <span {...stylex.props(styles.warningRow)}>
          <span>
            {t(
              'settings.general.gitIdentity.githubNotLinked',
              'Connect your GitHub account to use a GitHub noreply email.'
            )}
          </span>
          <Button variant="secondary" size="small" onClick={state.openGithubSettings}>
            {t('settings.general.gitIdentity.openGithubSettings', 'Open GitHub settings')}
          </Button>
        </span>
      ) : state.selectedMode === 'custom' ? (
        <span>
          {t(
            'settings.general.gitIdentity.customPrompt',
            'Enter the name and email to use for Git commits.'
          )}
        </span>
      ) : (
        <span>
          {t(
            'settings.general.gitIdentity.localNoAccountHelper',
            'Uses your machine Git config; configure a custom identity below if you want a fallback or override.'
          )}
        </span>
      )}
    </div>
  );

  return (
    <CompactSection
      searchId="pref-git-commit-identity"
      title={t('settings.general.gitIdentity.title', 'Git commit identity')}
    >
      <CompactRow
        label={t('settings.general.gitIdentity.identityLabel', 'Lody Git identity')}
        helper={identityHelper}
        info={t(
          'settings.general.gitIdentity.sectionInfo',
          'Applies to your sessions in this workspace. On other members’ or shared machines, Lody always uses your identity above and never reads that machine’s Git config. Changes apply to new sessions.'
        )}
      >
        <Select.Root
          items={state.modeOptions}
          value={state.selectedMode}
          onValueChange={(value) => {
            if (isGitCommitIdentityMode(value)) {
              state.handleModeChange(value);
            }
          }}
        >
          <div {...stylex.props(styles.selectWrap)}>
            <Select.Trigger disabled={state.controlsDisabled}>
              <Select.Value />
            </Select.Trigger>
          </div>
          <Select.Content>
            {state.modeOptions.map((option) => (
              <Select.Item key={option.value} value={option.value}>
                {option.label}
              </Select.Item>
            ))}
          </Select.Content>
        </Select.Root>
      </CompactRow>

      {state.selectedMode === 'custom' ? (
        <CompactRow label={t('settings.general.gitIdentity.customRowLabel', 'Custom Git author')}>
          <div {...stylex.props(styles.customForm)}>
            <div {...stylex.props(styles.customFields)}>
              <div {...stylex.props(styles.customInputWrap)}>
                <Input
                  value={state.customName}
                  onChange={(event) => {
                    state.setCustomName(event.target.value);
                    state.setValidationError(null);
                  }}
                  placeholder={t('settings.general.gitIdentity.namePlaceholder', 'Name')}
                  aria-label={t('settings.general.gitIdentity.namePlaceholder', 'Name')}
                />
              </div>
              <div {...stylex.props(styles.customInputWrap)}>
                <Input
                  type="email"
                  value={state.customEmail}
                  onChange={(event) => {
                    state.setCustomEmail(event.target.value);
                    state.setValidationError(null);
                  }}
                  placeholder={t(
                    'settings.general.gitIdentity.emailPlaceholder',
                    'email@example.com'
                  )}
                  aria-label={t(
                    'settings.general.gitIdentity.emailPlaceholder',
                    'email@example.com'
                  )}
                />
              </div>
              <div {...stylex.props(styles.customActions)}>
                <Button
                  variant="secondary"
                  size="small"
                  disabled={state.controlsDisabled || !state.customDirty}
                  onClick={state.handleSaveCustom}
                >
                  {t('common.save', 'Save')}
                </Button>
              </div>
            </div>
            {state.validationError ? (
              <span {...stylex.props(styles.errorText)}>{state.validationError}</span>
            ) : null}
          </div>
        </CompactRow>
      ) : null}

      <CompactRow
        labelId={overrideLabelId}
        helperId={overrideHelperId}
        label={t(
          'settings.general.gitIdentity.overrideLabel',
          'Override Git config on my machines'
        )}
        helper={
          state.overrideMyMachine
            ? t(
                'settings.general.gitIdentity.overrideOnHelper',
                'Always uses the Lody identity above, even when your machine or repository has a Git config. Applies to new sessions.'
              )
            : t(
                'settings.general.gitIdentity.overrideOffHelper',
                'Prefers your machine and repository Git config; uses the Lody identity above when unconfigured. On other or shared machines, always uses the Lody identity above.'
              )
        }
      >
        <Switch
          aria-labelledby={overrideLabelId}
          aria-describedby={overrideHelperId}
          checked={state.overrideMyMachine}
          disabled={state.controlsDisabled}
          onCheckedChange={state.handleOverrideChange}
        />
      </CompactRow>
    </CompactSection>
  );
}

export function MobileGitCommitIdentitySection() {
  const { t } = useTranslation();
  const state = useMemberGitIdentitySettings();

  if (!state.canWrite) return null;

  const helperText = state.catalogFailed
    ? t(
        'settings.general.gitIdentity.loadFailed',
        'Could not load your saved Git commit identity for this workspace.'
      )
    : !state.catalogReady
      ? t(
          'settings.general.gitIdentity.loading',
          'Loading your Git commit identity for this workspace…'
        )
      : state.previewIdentity
        ? `${t('settings.general.gitIdentity.previewPrefix', 'Commit author:')} ${state.previewIdentity.name} <${state.previewIdentity.email}>`
        : state.missingGithubLink
          ? t(
              'settings.general.gitIdentity.githubNotLinked',
              'Connect your GitHub account to use a GitHub noreply email.'
            )
          : t(
              'settings.general.gitIdentity.customPrompt',
              'Enter the name and email to use for Git commits.'
            );

  return (
    <MobileSettingsSection title={t('settings.general.gitIdentity.title', 'Git commit identity')}>
      <MobileSettingsRowGroup>
        <MobileSettingsRow
          label={t('settings.general.gitIdentity.identityLabel', 'Lody Git identity')}
          helper={helperText}
        >
          {state.catalogFailed ? (
            <Button variant="secondary" size="small" onClick={state.handleRetryCatalog}>
              {t('common.retry', 'Retry')}
            </Button>
          ) : (
            <Select.Root
              items={state.modeOptions}
              value={state.selectedMode}
              onValueChange={(value) => {
                if (isGitCommitIdentityMode(value)) {
                  state.handleModeChange(value);
                }
              }}
            >
              <Select.Trigger disabled={state.controlsDisabled}>
                <Select.Value />
              </Select.Trigger>
              <Select.Content>
                {state.modeOptions.map((option) => (
                  <Select.Item key={option.value} value={option.value}>
                    {option.label}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          )}
        </MobileSettingsRow>

        {state.selectedMode === 'custom' ? (
          <MobileSettingsRow
            label={t('settings.general.gitIdentity.customRowLabel', 'Custom Git author')}
          >
            <div {...stylex.props(styles.mobileFormPad)}>
              <Input
                value={state.customName}
                onChange={(event) => {
                  state.setCustomName(event.target.value);
                  state.setValidationError(null);
                }}
                placeholder={t('settings.general.gitIdentity.namePlaceholder', 'Name')}
                aria-label={t('settings.general.gitIdentity.namePlaceholder', 'Name')}
              />
              <Input
                type="email"
                value={state.customEmail}
                onChange={(event) => {
                  state.setCustomEmail(event.target.value);
                  state.setValidationError(null);
                }}
                placeholder={t(
                  'settings.general.gitIdentity.emailPlaceholder',
                  'email@example.com'
                )}
                aria-label={t('settings.general.gitIdentity.emailPlaceholder', 'email@example.com')}
              />
              {state.validationError ? (
                <span {...stylex.props(styles.errorText)}>{state.validationError}</span>
              ) : null}
              <Button
                variant="secondary"
                size="small"
                disabled={state.controlsDisabled || !state.customDirty}
                onClick={state.handleSaveCustom}
              >
                {t('common.save', 'Save')}
              </Button>
            </div>
          </MobileSettingsRow>
        ) : null}

        <MobileSettingsRow
          label={t(
            'settings.general.gitIdentity.overrideLabel',
            'Override Git config on my machines'
          )}
          helper={
            state.overrideMyMachine
              ? t(
                  'settings.general.gitIdentity.overrideOnHelper',
                  'Always uses the Lody identity above, even when your machine or repository has a Git config. Applies to new sessions.'
                )
              : t(
                  'settings.general.gitIdentity.overrideOffHelper',
                  'Prefers your machine and repository Git config; uses the Lody identity above when unconfigured. On other or shared machines, always uses the Lody identity above.'
                )
          }
        >
          <Switch
            checked={state.overrideMyMachine}
            disabled={state.controlsDisabled}
            onCheckedChange={state.handleOverrideChange}
          />
        </MobileSettingsRow>
      </MobileSettingsRowGroup>
    </MobileSettingsSection>
  );
}
