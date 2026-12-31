import { describe, expect, it } from 'vitest';
import type { LocalProjectId, WorkspaceId } from '@lody/shared';
import { selectProjectsToRename } from './project';

const project = (workspace: string, id: string, name: string, rootPath: string) => ({
  workspaceId: `ws-${workspace}` as WorkspaceId,
  workspaceName: workspace,
  localProjectId: id as LocalProjectId,
  name,
  rootPath,
});
const appInOne = project('One', 'lp-app', 'app', '/work/app');
const appInTwo = project('Two', 'lp-app', 'Site', '/work/app');
const otherApp = project('One', 'lp-other', 'app', '/old/app');
const cwd = '/work';

describe('selectProjectsToRename', () => {
  it('finds a project by id, name or path', () => {
    for (const selector of ['lp-app', 'app', '/work/app', './app']) {
      expect(selectProjectsToRename([appInOne], selector, { cwd })).toEqual({
        ok: true,
        projects: [appInOne],
      });
    }
  });

  it('never guesses between projects that share a name', () => {
    const projects = [appInOne, otherApp];
    expect(selectProjectsToRename(projects, 'app', { cwd, allWorkspaces: true }).ok).toBe(false);
    expect(selectProjectsToRename(projects, '/old/app', { cwd })).toEqual({
      ok: true,
      projects: [otherApp],
    });
  });

  it('asks which workspace when one folder is registered in several', () => {
    const projects = [appInOne, appInTwo];
    expect(selectProjectsToRename(projects, '/work/app', { cwd }).ok).toBe(false);
    expect(selectProjectsToRename(projects, '/work/app', { cwd, workspace: 'two' })).toEqual({
      ok: true,
      projects: [appInTwo],
    });
    expect(selectProjectsToRename(projects, '/work/app', { cwd, allWorkspaces: true })).toEqual({
      ok: true,
      projects,
    });
  });
});
