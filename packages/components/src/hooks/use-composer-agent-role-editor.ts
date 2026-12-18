import { useCallback, useEffect, useState } from 'react';
import type { AgentRole, AgentRoleId } from '@lody/shared';
import {
  openAgentRoleEditorForCreate,
  openAgentRoleEditorForEdit,
  type AgentRoleEditorState,
} from '@/components/settings/agent-role-editor-dialog';
import { buildAgentRoleFormValueFromRunConfig } from '@/lib/agent-role-form';
import {
  resolvePendingAgentRoleSelection,
  type ComposerAgentRoleItem,
} from '@/lib/composer-agent-roles';

export type ComposerAgentRoleCreateSeed = Parameters<
  typeof buildAgentRoleFormValueFromRunConfig
>[0];

/**
 * Shared create/edit dialog lifecycle for surfaces that let the user pick and
 * manage Agent Roles inline (chat landing, schedule editor).
 *
 * Waits for the workspace catalog snapshot to catch up to the saved revision
 * (`minRevision`) before applying a pending selection, so editing an already
 * active Role never re-freezes the pre-edit snapshot.
 */
export function useComposerAgentRoleEditor({
  roles,
  items,
  activeRoleId,
  reselectOnEdit = false,
  getCreateSeed,
  onSelect,
}: {
  roles: readonly AgentRole[];
  items: readonly ComposerAgentRoleItem[];
  /** Active Role id on this surface, used when `reselectOnEdit` is enabled. */
  activeRoleId?: AgentRoleId | null;
  /** Re-select the Role after an in-place edit when it is currently active. */
  reselectOnEdit?: boolean;
  /** Run config snapshot used to prefill a newly created Role. */
  getCreateSeed: () => ComposerAgentRoleCreateSeed;
  /** Apply the Role once the catalog snapshot includes the saved revision. */
  onSelect: (roleId: AgentRoleId) => void;
}) {
  const [editor, setEditor] = useState<AgentRoleEditorState | null>(null);
  const [pendingSelection, setPendingSelection] = useState<{
    roleId: AgentRoleId;
    minRevision: number;
  } | null>(null);

  const openCreate = useCallback(() => {
    setEditor(openAgentRoleEditorForCreate(buildAgentRoleFormValueFromRunConfig(getCreateSeed())));
  }, [getCreateSeed]);

  const openEdit = useCallback(
    (roleId: AgentRoleId) => {
      const bound = items.find((entry) => entry.role.id === roleId)?.role;
      const role = roles.find((entry) => entry.id === roleId);
      if (bound && role) setEditor(openAgentRoleEditorForEdit(role, bound.machineId));
    },
    [items, roles]
  );

  const onSaved = useCallback(
    (role: AgentRole, { created }: { created: boolean }) => {
      if (created || (reselectOnEdit && activeRoleId === role.id)) {
        setPendingSelection({ roleId: role.id, minRevision: role.revision });
      }
    },
    [activeRoleId, reselectOnEdit]
  );

  const onClose = useCallback(() => {
    setEditor(null);
  }, []);

  useEffect(() => {
    if (!pendingSelection) return;
    const outcome = resolvePendingAgentRoleSelection({
      roleId: pendingSelection.roleId,
      minRevision: pendingSelection.minRevision,
      items,
      isInCatalog: roles.some((role) => role.id === pendingSelection.roleId),
    });
    if (outcome === 'wait') return;
    setPendingSelection(null);
    if (outcome === 'select') onSelect(pendingSelection.roleId);
  }, [items, onSelect, pendingSelection, roles]);

  return {
    openCreate,
    openEdit,
    dialogProps: {
      editor,
      accessibleRoles: roles,
      onChange: setEditor,
      onClose,
      onSaved,
    },
  };
}
