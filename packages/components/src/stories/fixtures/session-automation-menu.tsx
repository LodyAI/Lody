import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { sessionAutomationMenuStyles } from '@/components/sessions/session-continuation-tweaks';
import { Menu } from '@/ui/menu';

export function SessionAutomationMenu({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <Menu.Root defaultOpen>
      <Menu.Trigger render={<Button />}>
        {t('sessions.continuation.tweaks.title', 'Automation settings')}
      </Menu.Trigger>
      <Menu.Content xstyle={sessionAutomationMenuStyles.content}>{children}</Menu.Content>
    </Menu.Root>
  );
}
