import { createFileRoute } from '@tanstack/react-router';
import { parseEncryptionSettingsSection, type EncryptionSettingsSection } from '@/atoms';

export const Route = createFileRoute('/$workspaceName/_auth/settings/encryption')({
  validateSearch: (search: Record<string, unknown>): { section?: EncryptionSettingsSection } => ({
    section: parseEncryptionSettingsSection(search.section),
  }),
});
