import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '../harness/fixtures.js';
import { createSyntheticGitRepo } from '../harness/git-fixture.js';
import { ProjectLifecyclePage } from '../support/pages/project-lifecycle-page.js';

test(
  'add, select, and remove a local project without deleting its directory',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-none', '@isolated', '@LODY-PROJECT-001'],
  },
  async ({ desktop }) => {
    const repo = createSyntheticGitRepo({
      prefix: 'lody-e2e-proj-lifecycle-',
      files: { 'README.md': '# Synthetic Lody E2E workspace\n' },
    });
    try {
      const projectPage = new ProjectLifecyclePage(
        desktop.page,
        { projectRoot: repo.rootPath, projectName: repo.name } as never,
        desktop.harness
      );
      await projectPage.addProjectThroughProductUi();
      await projectPage.selectProjectFromPicker();
      await projectPage.removeProjectAfterReviewingDirectorySafety();
      await projectPage.expectProjectAbsentFromCatalogAndSelector();

      expect(existsSync(repo.rootPath), 'Project removal deleted the original directory').toBe(
        true
      );
      const readmePath = join(repo.rootPath, 'README.md');
      expect(existsSync(readmePath), 'Project removal deleted the original README').toBe(true);
      expect(readFileSync(readmePath, 'utf8')).toContain('Synthetic Lody E2E workspace');
    } finally {
      repo.dispose();
    }
  }
);
