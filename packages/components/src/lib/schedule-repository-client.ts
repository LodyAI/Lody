import type { ScheduleRepository } from '@lody/shared/schedule-repository';
import type { WorkspaceRuntime } from '@/atoms/runtime';

export type ScheduleRepositoryRuntime = Pick<
  WorkspaceRuntime,
  'repo' | 'workspaceId' | 'contentMode' | 'signScheduleDeclaration'
>;

/** Lazily loads `ScheduleRepository` so callers outside schedules skip the Mirror bundle until used. */
export async function openScheduleRepository(
  runtime: ScheduleRepositoryRuntime
): Promise<ScheduleRepository> {
  const { ScheduleRepository: ScheduleRepositoryCtor } =
    await import('@lody/shared/schedule-repository');
  return new ScheduleRepositoryCtor(runtime.repo, runtime.workspaceId, {
    protectedContent: runtime.contentMode === 'e2ee',
    signDeclaration: runtime.signScheduleDeclaration,
  });
}
