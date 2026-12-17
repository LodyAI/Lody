import { Menu } from '@/ui/menu';
import {
  WorkdirModeSelector as PureWorkdirModeSelector,
  WorktreeCheckboxPill,
  type WorkdirMode,
  type WorkdirModeSelectorProps,
  type WorktreeCheckboxPillProps,
} from '@lody/views/shared/workdir-mode-selector';

export {
  WorktreeCheckboxPill,
  type WorkdirMode,
  type WorkdirModeSelectorProps,
  type WorktreeCheckboxPillProps,
};

export function WorkdirModeSelector(props: Omit<WorkdirModeSelectorProps, 'Menu'>) {
  return <PureWorkdirModeSelector {...props} Menu={Menu} />;
}
