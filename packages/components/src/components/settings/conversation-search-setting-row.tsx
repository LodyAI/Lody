import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Switch } from '@lody/ui/switch';
import {
  getConversationSearchEnabled,
  isConversationSearchAvailable,
  setConversationSearchEnabled,
} from '@/lib/conversation-search-native';
import { toast } from '@/lib/toast';
import { CompactRow } from './compact-layout';

/**
 * Desktop-only (native engine) toggle for local conversation content search.
 * Turning it off immediately deletes the local full-text index on this device.
 */
export function ConversationSearchSettingRow() {
  const { t } = useTranslation();
  const available = isConversationSearchAvailable();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [updating, setUpdating] = useState(false);
  const id = useId();
  const labelId = `${id}-label`;
  const helperId = `${id}-helper`;

  useEffect(() => {
    if (!available) return undefined;
    let active = true;
    void getConversationSearchEnabled()
      .then((value) => {
        if (active) setEnabled(value);
      })
      .catch(() => {
        if (active) setEnabled(false);
      });
    return () => {
      active = false;
    };
  }, [available]);

  if (!available || enabled === null) return null;

  const handleChange = async (checked: boolean) => {
    const previous = enabled;
    setEnabled(checked);
    setUpdating(true);
    try {
      const next = await setConversationSearchEnabled(checked);
      setEnabled(next);
    } catch {
      setEnabled(previous);
      toast.error(
        t(
          'settings.general.conversationSearch.toggleFailed',
          'Failed to update conversation search setting'
        )
      );
    } finally {
      setUpdating(false);
    }
  };

  return (
    <CompactRow
      searchId="pref-conversation-search"
      labelId={labelId}
      helperId={helperId}
      label={t('settings.general.conversationSearch.label', 'Conversation content search')}
      helper={t(
        'settings.general.conversationSearch.helper',
        'Index messages on this computer for fast search. Turning this off deletes the local search index.'
      )}
    >
      <Switch
        id="conversation-search-toggle"
        aria-labelledby={labelId}
        aria-describedby={helperId}
        checked={enabled}
        disabled={updating}
        onCheckedChange={(checked) => {
          void handleChange(checked);
        }}
      />
    </CompactRow>
  );
}
