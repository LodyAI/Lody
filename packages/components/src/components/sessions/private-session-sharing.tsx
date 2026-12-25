import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { usePlatform } from '@lody/platform/react';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import { LockKeyhole } from 'lucide-react';

type View = Awaited<ReturnType<NonNullable<E2eeWorkspaceRuntime['privateSharing']>>>;
/** Directory names are hints. Only ledger membership IDs go into grants. */
export function PrivateSessionSharing({
  workspaceId,
  session,
}: {
  workspaceId: string;
  session: string;
}) {
  const { t } = useTranslation();
  const port = usePlatform().e2eeWorkspaces;
  const runtime = port?.runtime;
  const [view, setView] = useState<View>();
  const [names, setNames] = useState(new Map<string, string>());
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  if (!runtime?.privateSharing || !runtime.setPrivateSharing) return null;
  const load = async () => {
    setBusy(true);
    setMessage('');
    try {
      const next = await runtime.privateSharing!(workspaceId, session);
      setView(next);
      const current = new Set(next.members.map((m) => m.membershipId));
      setSelected(next.audience.filter((id) => id === 'workspace' || current.has(id)));
      void port?.memberProfiles?.({ workspaceId }).then(
        (result) =>
          setNames(new Map(result.profiles.map((row) => [row.cryptoUserId, row.name ?? '']))),
        () => {}
      );
    } catch {
      setMessage(t('privateChat.loadError', 'Could not load sharing. Try again.'));
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    if (!view) return;
    setBusy(true);
    try {
      await runtime.setPrivateSharing!(workspaceId, session, view.request, selected);
      setMessage(
        t(
          'privateChat.saved',
          'Saved. Devices switch when they sync. Earlier readers keep their history and may see new messages until then.'
        )
      );
    } catch {
      setMessage(
        t('privateChat.retry', 'Sharing may be incomplete. Reopen sharing and save again to retry.')
      );
    } finally {
      setBusy(false);
      setView(undefined);
    }
  };
  return (
    <div>
      <Button
        variant="ghost"
        size="small"
        disabled={busy}
        onClick={() => (view ? setView(undefined) : void load())}
      >
        <LockKeyhole size={14} aria-hidden="true" />
        {t('privateChat.manage', 'Manage private chat readers')}
      </Button>
      {view && (
        <div>
          <p>
            {t(
              'privateChat.hint',
              'Readers can see the full history and future messages. Clear all selections to stop sharing after devices sync.'
            )}
          </p>
          <div>
            <Button
              size="small"
              disabled={busy}
              aria-pressed={selected.includes('workspace')}
              variant={selected.includes('workspace') ? 'secondary' : 'ghost'}
              onClick={() => setSelected(selected.includes('workspace') ? [] : ['workspace'])}
            >
              {selected.includes('workspace') ? '✓ ' : ''}
              {t('privateChat.workspace', 'Everyone in this workspace')}
            </Button>
          </div>
          {view.members.map(({ membershipId: id, cryptoUserId }) => (
            <Button
              key={id}
              size="small"
              disabled={busy || selected.includes('workspace')}
              aria-pressed={selected.includes(id)}
              variant={selected.includes(id) ? 'secondary' : 'ghost'}
              onClick={() =>
                setSelected(
                  selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]
                )
              }
            >
              {selected.includes(id) ? '✓ ' : ''}
              {names.get(cryptoUserId) || cryptoUserId.slice(0, 12)} · {id.slice(0, 8)}
            </Button>
          ))}
          <div>
            <Button size="small" disabled={busy} onClick={() => void save()}>
              {selected.length
                ? t('privateChat.save', 'Share full history')
                : t('privateChat.stop', 'Stop sharing')}
            </Button>
            <Button variant="ghost" size="small" disabled={busy} onClick={() => setSelected([])}>
              {t('privateChat.clear', 'Clear selection')}
            </Button>
          </div>
        </div>
      )}
      {message && <p role="status">{message}</p>}
    </div>
  );
}
