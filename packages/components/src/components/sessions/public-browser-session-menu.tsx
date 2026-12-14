import { useCallback, useEffect, useMemo, useState } from 'react';
import { Globe2, KeyRound, Trash2 } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Popover } from '@lody/ui/popover';
import { Spinner } from '@lody/ui/spinner';
import { Tooltip } from '@lody/ui/tooltip';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space } from '@lody/ui/tokens/scales.stylex';
import type { ElectronPublicBrowserExternalProfile } from '@lody/shared/electron-ipc';
import { getPublicBrowserBridge } from '@/lib/electron-ipc-client';
import { toast } from '@/lib/toast';

const LAST_PROFILE_STORAGE_KEY = 'lody:public-browser:last-cookie-profile';

const styles = stylex.create({
  toolbarButton: { flexShrink: 0 },
  icon: { width: '16px', height: '16px' },
  content: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
  },
  header: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
  },
  title: {
    fontSize: '13px',
    lineHeight: '18px',
    fontWeight: 600,
    color: colors.label,
    margin: 0,
  },
  subtitle: {
    fontSize: '11.5px',
    lineHeight: '16px',
    color: colors.secondaryLabel,
    margin: 0,
  },
  domainTag: {
    fontFamily: 'monospace',
    color: colors.label,
  },
  list: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    maxHeight: '220px',
    overflowY: 'auto',
  },
  profileButton: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    width: '100%',
    paddingInline: space[2],
    paddingBlock: '7px',
    borderRadius: radius.medium,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: {
      default: 'transparent',
      ':hover': 'color-mix(in oklab, hsl(var(--accent)) 55%, transparent)',
    },
    color: colors.label,
    textAlign: 'left',
    cursor: 'pointer',
    ':disabled': {
      opacity: 0.6,
      cursor: 'default',
    },
  },
  profileMeta: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    flex: 1,
  },
  profileText: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
  },
  profileBrowser: {
    fontSize: '12px',
    lineHeight: '16px',
    fontWeight: 500,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  profileName: {
    fontSize: '11px',
    lineHeight: '14px',
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  recentBadge: {
    flexShrink: 0,
    fontSize: '10px',
    lineHeight: '14px',
    paddingInline: '5px',
    paddingBlock: '1px',
    borderRadius: '9999px',
    backgroundColor: 'color-mix(in oklab, hsl(var(--primary)) 12%, transparent)',
    color: 'hsl(var(--primary))',
    fontWeight: 500,
  },
  stateRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: space[2],
    fontSize: '12px',
    lineHeight: '16px',
    color: colors.secondaryLabel,
  },
  note: {
    margin: 0,
    fontSize: '11px',
    lineHeight: '15px',
    color: colors.secondaryLabel,
  },
  errorBox: {
    paddingInline: space[2],
    paddingBlock: '6px',
    borderRadius: radius.medium,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, ${colors.destructive} 35%, transparent)`,
    backgroundColor: `color-mix(in oklab, ${colors.destructive} 8%, transparent)`,
    color: colors.destructive,
    fontSize: '11.5px',
    lineHeight: '16px',
    overflowWrap: 'break-word',
  },
  divider: {
    height: '1px',
    backgroundColor: colors.separator,
    marginBlock: '2px',
  },
  footer: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  clearButton: {
    width: '100%',
    justifyContent: 'flex-start',
  },
});

const toProfileKey = (
  profile: Pick<ElectronPublicBrowserExternalProfile, 'source' | 'profileId'>
) => `${profile.source}:${profile.profileId}`;

const readLastProfileKey = (): string | null => {
  try {
    return typeof window !== 'undefined'
      ? window.localStorage.getItem(LAST_PROFILE_STORAGE_KEY)
      : null;
  } catch {
    return null;
  }
};

const rememberLastProfileKey = (key: string): void => {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(LAST_PROFILE_STORAGE_KEY, key);
    }
  } catch {
    // Ignore storage errors in restricted contexts.
  }
};

const getDisplayHost = (rawUrl: string): string => {
  try {
    return new URL(rawUrl).hostname || rawUrl;
  } catch {
    return rawUrl;
  }
};

export type PublicBrowserSessionMenuProps = {
  browserId: string;
  url: string;
  disabled?: boolean;
};

export function PublicBrowserSessionMenu({
  browserId,
  url,
  disabled = false,
}: PublicBrowserSessionMenuProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [loadingProfiles, setLoadingProfiles] = useState(false);
  const [profiles, setProfiles] = useState<ElectronPublicBrowserExternalProfile[]>([]);
  const [unsupportedNote, setUnsupportedNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [importingKey, setImportingKey] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const [lastUsedKey, setLastUsedKey] = useState<string | null>(() => readLastProfileKey());

  const host = useMemo(() => getDisplayHost(url), [url]);

  const loadProfiles = useCallback(async () => {
    const bridge = getPublicBrowserBridge();
    if (!bridge) return;
    setLoadingProfiles(true);
    setError(null);
    try {
      const result = await bridge.listExternalProfiles();
      if (!result.ok) {
        setError(result.error);
        setProfiles([]);
        setUnsupportedNote(null);
      } else {
        setProfiles(result.profiles);
        setUnsupportedNote(result.unsupportedNote ?? null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setProfiles([]);
    } finally {
      setLoadingProfiles(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      void loadProfiles();
    }
  }, [open, loadProfiles]);

  const sortedProfiles = useMemo(() => {
    if (!lastUsedKey) return profiles;
    return [...profiles].sort((left, right) => {
      const leftMatch = toProfileKey(left) === lastUsedKey ? 1 : 0;
      const rightMatch = toProfileKey(right) === lastUsedKey ? 1 : 0;
      return rightMatch - leftMatch;
    });
  }, [lastUsedKey, profiles]);

  const handleImport = async (profile: ElectronPublicBrowserExternalProfile) => {
    const bridge = getPublicBrowserBridge();
    if (!bridge) return;
    const key = toProfileKey(profile);
    setImportingKey(key);
    setError(null);
    try {
      const result = await bridge.importCookies(browserId, profile.source, profile.profileId, url);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      rememberLastProfileKey(key);
      setLastUsedKey(key);
      if (result.importedCount > 0) {
        toast.success(
          t(
            'sessions.browser.session.importSuccess',
            'Imported {{count}} cookies for {{domain}} from {{browser}}',
            {
              count: result.importedCount,
              domain: result.domain,
              browser: `${result.browserName} (${result.profileName})`,
            }
          ),
          {
            description: t(
              'sessions.browser.session.importFallbackHint',
              'If the site still asks to sign in, sign in once here — Lody keeps your session saved.'
            ),
          }
        );
        setOpen(false);
      } else {
        toast.info(
          t(
            'sessions.browser.session.importEmpty',
            'No cookies found for {{domain}} in {{browser}}',
            {
              domain: result.domain,
              browser: `${result.browserName} (${result.profileName})`,
            }
          )
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingKey(null);
    }
  };

  const handleClearSiteData = async () => {
    const bridge = getPublicBrowserBridge();
    if (!bridge) return;
    setClearing(true);
    setError(null);
    try {
      const result = await bridge.clearSiteData(browserId, url);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      toast.success(
        t('sessions.browser.session.clearedSiteData', 'Cleared cookies and data for {{domain}}', {
          domain: result.domain ?? host,
        })
      );
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setClearing(false);
    }
  };

  const triggerLabel = t('sessions.browser.session.buttonLabel', 'Browser login & cookies');
  const busy = Boolean(importingKey) || clearing;

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Tooltip.Root>
        <Tooltip.Trigger
          render={
            <Popover.Trigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  icon
                  disabled={disabled}
                  xstyle={styles.toolbarButton}
                  aria-label={triggerLabel}
                  data-testid="public-browser-session-button"
                >
                  <KeyRound {...stylex.props(styles.icon)} />
                </Button>
              }
            />
          }
        />
        <Tooltip.Content>{triggerLabel}</Tooltip.Content>
      </Tooltip.Root>
      <Popover.Content align="end" width={300}>
        <div {...stylex.props(styles.content)}>
          <div {...stylex.props(styles.header)}>
            <p {...stylex.props(styles.title)}>
              {t('sessions.browser.session.title', 'Reuse browser login')}
            </p>
            <p {...stylex.props(styles.subtitle)}>
              {t(
                'sessions.browser.session.description',
                'Import cookies for {{host}} from a local browser. Logins inside Lody also stay saved across sessions.',
                { host }
              )}
            </p>
          </div>

          {error ? (
            <div role="alert" {...stylex.props(styles.errorBox)}>
              {error}
            </div>
          ) : null}

          {loadingProfiles ? (
            <div {...stylex.props(styles.stateRow)}>
              <Spinner label={null} size="small" />
              <span>
                {t('sessions.browser.session.detecting', 'Detecting local browser profiles…')}
              </span>
            </div>
          ) : sortedProfiles.length > 0 ? (
            <div {...stylex.props(styles.list)}>
              {sortedProfiles.map((profile) => {
                const key = toProfileKey(profile);
                const isImporting = importingKey === key;
                const isRecent = lastUsedKey === key;
                return (
                  <button
                    key={key}
                    type="button"
                    disabled={busy}
                    onClick={() => void handleImport(profile)}
                    {...stylex.props(styles.profileButton)}
                  >
                    <span {...stylex.props(styles.profileMeta)}>
                      {isImporting ? (
                        <Spinner label={null} size="small" />
                      ) : (
                        <Globe2 size={14} aria-hidden />
                      )}
                      <span {...stylex.props(styles.profileText)}>
                        <span {...stylex.props(styles.profileBrowser)}>{profile.browserName}</span>
                        <span {...stylex.props(styles.profileName)}>{profile.profileName}</span>
                      </span>
                    </span>
                    {isRecent ? (
                      <span {...stylex.props(styles.recentBadge)}>
                        {t('sessions.browser.session.recent', 'Recent')}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : (
            <p {...stylex.props(styles.note)}>
              {t(
                'sessions.browser.session.noProfiles',
                'No importable browser profiles found. Sign in directly here — Lody keeps your session saved.'
              )}
            </p>
          )}

          {unsupportedNote ? <p {...stylex.props(styles.note)}>{unsupportedNote}</p> : null}

          <div {...stylex.props(styles.divider)} />
          <div {...stylex.props(styles.footer)}>
            <Button
              type="button"
              variant="ghost"
              size="small"
              disabled={busy}
              xstyle={styles.clearButton}
              onClick={() => void handleClearSiteData()}
            >
              {clearing ? <Spinner label={null} size="small" /> : <Trash2 size={14} aria-hidden />}
              {t('sessions.browser.session.clearSite', 'Clear cookies & data for {{host}}', {
                host,
              })}
            </Button>
          </div>
        </div>
      </Popover.Content>
    </Popover.Root>
  );
}
