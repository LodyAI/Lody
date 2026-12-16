import { useEffect, useMemo, useState } from 'react';
import { Globe2, KeyRound, Lock, Trash2 } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Popover } from '@lody/ui/popover';
import { Spinner } from '@lody/ui/spinner';
import { Tooltip } from '@lody/ui/tooltip';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space } from '@lody/ui/tokens/scales.stylex';
import type {
  ElectronPublicBrowserBlockedExternalBrowser,
  ElectronPublicBrowserExternalProfile,
  ElectronPublicBrowserExternalSourceKind,
} from '@lody/shared/electron-ipc';
import { getPublicBrowserBridge } from '@/lib/electron-ipc-client';
import { toast } from '@/lib/toast';

const styles = stylex.create({
  toolbarButton: { flexShrink: 0 },
  icon: { width: '16px', height: '16px' },
  content: { display: 'flex', flexDirection: 'column', gap: space[2] },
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
    ':disabled': { opacity: 0.6, cursor: 'default' },
  },
  profileText: { display: 'flex', flexDirection: 'column', minWidth: 0, flex: 1 },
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
  stateRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: space[2],
    fontSize: '12px',
    lineHeight: '16px',
    color: colors.secondaryLabel,
  },
  note: { margin: 0, fontSize: '11px', lineHeight: '15px', color: colors.secondaryLabel },
  noticeBox: {
    paddingInline: space[2],
    paddingBlock: '6px',
    borderRadius: radius.medium,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: 'color-mix(in oklab, hsl(var(--accent)) 35%, transparent)',
    color: colors.label,
    fontSize: '11.5px',
    lineHeight: '16px',
    overflowWrap: 'break-word',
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
  divider: { height: '1px', backgroundColor: colors.separator, marginBlock: '2px' },
  clearButton: { width: '100%', justifyContent: 'flex-start' },
});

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
  const [blockedBrowsers, setBlockedBrowsers] = useState<
    ElectronPublicBrowserBlockedExternalBrowser[]
  >([]);
  const [permissionNotice, setPermissionNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [importingKey, setImportingKey] = useState<string | null>(null);
  const [requestingSource, setRequestingSource] =
    useState<ElectronPublicBrowserExternalSourceKind | null>(null);
  const [clearing, setClearing] = useState(false);

  const host = useMemo(() => getDisplayHost(url), [url]);

  useEffect(() => {
    if (!open) return;
    const bridge = getPublicBrowserBridge();
    if (!bridge) return;
    let cancelled = false;
    setLoadingProfiles(true);
    setError(null);
    setPermissionNotice(null);
    void bridge.listExternalProfiles().then(
      (result) => {
        if (cancelled) return;
        if (result.ok) {
          setProfiles(result.profiles);
          setBlockedBrowsers(result.blockedBrowsers ?? []);
        } else {
          setError(result.error);
          setProfiles([]);
          setBlockedBrowsers([]);
        }
        setLoadingProfiles(false);
      },
      (err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setProfiles([]);
        setBlockedBrowsers([]);
        setLoadingProfiles(false);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [open]);

  const handleRequestAccess = async (browser: ElectronPublicBrowserBlockedExternalBrowser) => {
    const bridge = getPublicBrowserBridge();
    if (!bridge) return;
    setRequestingSource(browser.source);
    setError(null);
    setPermissionNotice(null);
    try {
      const result = await bridge.requestExternalAccess(browser.source);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setProfiles(result.profiles);
      setBlockedBrowsers(result.blockedBrowsers);
      if (!result.granted) {
        setPermissionNotice(
          result.openedSystemSettings
            ? t(
                'sessions.browser.session.fullDiskAccessHint',
                'Allow Lody in System Settings → Privacy & Security → Full Disk Access, then restart Lody.'
              )
            : t(
                'sessions.browser.session.permissionDenied',
                'Lody does not have permission to read {{browser}} cookies.',
                { browser: browser.browserName }
              )
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRequestingSource(null);
    }
  };

  const handleImport = async (profile: ElectronPublicBrowserExternalProfile) => {
    const bridge = getPublicBrowserBridge();
    if (!bridge) return;
    const key = `${profile.source}:${profile.profileId}`;
    setImportingKey(key);
    setError(null);
    try {
      const result = await bridge.importCookies(browserId, profile.source, profile.profileId, url);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      const browserLabel = `${result.browserName} (${result.profileName})`;
      if (result.importedCount > 0) {
        toast.success(
          t(
            'sessions.browser.session.importSuccess',
            'Imported {{count}} cookies for {{domain}} from {{browser}}',
            { count: result.importedCount, domain: result.domain, browser: browserLabel }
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
            { domain: result.domain, browser: browserLabel }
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
          domain: result.domain,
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
  const busy = Boolean(importingKey) || Boolean(requestingSource) || clearing;
  const hasEntries = profiles.length > 0 || blockedBrowsers.length > 0;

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
          <Popover.Header>
            <Popover.Title>
              {t('sessions.browser.session.title', 'Reuse browser login')}
            </Popover.Title>
            <Popover.Description>
              {t(
                'sessions.browser.session.description',
                'Import cookies for {{host}} from a local browser. Logins inside Lody also stay saved across sessions.',
                { host }
              )}
            </Popover.Description>
          </Popover.Header>

          {error ? (
            <div role="alert" {...stylex.props(styles.errorBox)}>
              {error}
            </div>
          ) : null}

          {permissionNotice ? (
            <div role="status" {...stylex.props(styles.noticeBox)}>
              {permissionNotice}
            </div>
          ) : null}

          {loadingProfiles ? (
            <div {...stylex.props(styles.stateRow)}>
              <Spinner label={null} size="small" />
              <span>
                {t('sessions.browser.session.detecting', 'Detecting local browser profiles…')}
              </span>
            </div>
          ) : hasEntries ? (
            <div {...stylex.props(styles.list)}>
              {profiles.map((profile) => {
                const key = `${profile.source}:${profile.profileId}`;
                const isImporting = importingKey === key;
                return (
                  <button
                    key={key}
                    type="button"
                    disabled={busy}
                    onClick={() => void handleImport(profile)}
                    {...stylex.props(styles.profileButton)}
                  >
                    {isImporting ? (
                      <Spinner label={null} size="small" />
                    ) : (
                      <Globe2 size={14} aria-hidden />
                    )}
                    <span {...stylex.props(styles.profileText)}>
                      <span {...stylex.props(styles.profileBrowser)}>{profile.browserName}</span>
                      <span {...stylex.props(styles.profileName)}>{profile.profileName}</span>
                    </span>
                  </button>
                );
              })}
              {blockedBrowsers.map((browser) => {
                const isRequesting = requestingSource === browser.source;
                return (
                  <button
                    key={`blocked:${browser.source}`}
                    type="button"
                    disabled={busy}
                    onClick={() => void handleRequestAccess(browser)}
                    {...stylex.props(styles.profileButton)}
                    data-testid={`public-browser-blocked-${browser.source}`}
                  >
                    {isRequesting ? (
                      <Spinner label={null} size="small" />
                    ) : (
                      <Lock size={14} aria-hidden />
                    )}
                    <span {...stylex.props(styles.profileText)}>
                      <span {...stylex.props(styles.profileBrowser)}>{browser.browserName}</span>
                      <span {...stylex.props(styles.profileName)}>
                        {t(
                          'sessions.browser.session.permissionRequired',
                          'Permission required — click to grant access'
                        )}
                      </span>
                    </span>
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

          <div {...stylex.props(styles.divider)} />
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
      </Popover.Content>
    </Popover.Root>
  );
}
