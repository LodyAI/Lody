import { lazy, Suspense, useEffect, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import {
  currentWorkspaceSlugAtom,
  lodyAgentFeatureEnabledAtom,
  lodyAgentSpotlightSeenAtom,
} from '@/atoms';
import { useOpenSettings } from '@/hooks/use-open-settings';

const LazyLodyAgentSpotlightDialog = lazy(() =>
  import('./lody-agent-spotlight-dialog').then((module) => ({
    default: module.LodyAgentSpotlightDialog,
  }))
);

export function LodyAgentSpotlightHost() {
  const enabled = useAtomValue(lodyAgentFeatureEnabledAtom);
  const [seen, setSeen] = useAtom(lodyAgentSpotlightSeenAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const { openSettings } = useOpenSettings();
  const open = enabled && !seen && Boolean(workspaceSlug);
  const [mounted, setMounted] = useState(open);

  useEffect(() => {
    if (open) {
      setMounted(true);
    }
  }, [open]);

  if (!open && !mounted) {
    return null;
  }

  return (
    <Suspense fallback={null}>
      <LazyLodyAgentSpotlightDialog
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setSeen(true);
          }
        }}
        onConfigure={() => {
          setSeen(true);
          openSettings('lody-agent');
        }}
      />
    </Suspense>
  );
}
