import { useAtomValue, useSetAtom } from 'jotai';
import { useRouter } from '@tanstack/react-router';
import { lodyAgentFeatureEnabledAtom, settingsDialogOpenAtom } from '@/atoms/settings';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { firstChatIntentAtom } from '@/atoms/chat-landing-draft';
import { Harness } from './index';

export function WorkspaceHarness() {
  const lodyAgentEnabled = useAtomValue(lodyAgentFeatureEnabledAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const router = useRouter();
  const openChat = useSetAtom(firstChatIntentAtom);
  const setSettingsOpen = useSetAtom(settingsDialogOpenAtom);
  if (!lodyAgentEnabled) {
    return null;
  }
  return (
    <Harness
      onFinish={async (target) => {
        if (!runtime) throw new Error('Workspace unavailable');
        const chat = {
          to: '/$workspaceName/chat' as const,
          params: { workspaceName: runtime.workspaceSlug },
        };
        // A modal can already cover this composer's project and pinSection address.
        if (!router.matchRoute(chat, { includeSearch: false })) {
          await router.navigate({ ...chat, search: {} });
        }
        openChat({ workspaceId: runtime.workspaceId, ...target });
        setSettingsOpen(false);
      }}
    />
  );
}
