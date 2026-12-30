import { createFileRoute } from '@tanstack/react-router';

type LodyAgentSearch = { machine?: string };

export const Route = createFileRoute('/$workspaceName/_auth/settings/lody-agent')({
  validateSearch: (search: Record<string, unknown>): LodyAgentSearch => ({
    machine:
      typeof search.machine === 'string' && search.machine.length > 0 ? search.machine : undefined,
  }),
});
