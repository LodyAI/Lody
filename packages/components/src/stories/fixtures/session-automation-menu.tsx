import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Menu } from '@/ui/menu';
import { DEFAULT_AUTO_DELIVER_OPTIONS } from '@/components/sessions/session-auto-delivery';
import {
  sessionAutomationMenuStyles,
  SessionContinuationTweaks,
  type SessionContinuationTweaksProps,
} from '@/components/sessions/session-continuation-tweaks';

export function SessionAutomationMenu(props: SessionContinuationTweaksProps) {
  const { t } = useTranslation();
  const [value, setValue] = useState(props.value);
  const [options, setOptions] = useState(DEFAULT_AUTO_DELIVER_OPTIONS);
  return (
    <Menu.Root defaultOpen>
      <Menu.Trigger render={<Button />}>
        {t('sessions.continuation.tweaks.title', '自动化设置')}
      </Menu.Trigger>
      <Menu.Content xstyle={sessionAutomationMenuStyles.content}>
        <SessionContinuationTweaks
          {...props}
          value={value}
          onChange={(key, checked) => {
            props.onChange(key, checked);
            setValue((current) => ({ ...current, [key]: checked }));
          }}
          autoDeliverOptions={options}
          onAutoDeliverOptionsChange={setOptions}
        />
      </Menu.Content>
    </Menu.Root>
  );
}
