import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

import {
  isLocalProjectControlRequest,
  isLocalProjectControlResponse,
} from '../src/node/local-project-control';

const require = createRequire(import.meta.url);
const cjs = require('../src/node/local-project-control.cjs') as {
  isLocalProjectControlRequest: (value: unknown) => boolean;
  isLocalProjectControlResponse: (value: unknown) => boolean;
};

const guards = [
  ['ts', { isLocalProjectControlRequest, isLocalProjectControlResponse }],
  ['cjs', cjs],
] as const;

const scope = { machineId: 'machine-1', workspaceId: 'workspace-1' };

describe.each(guards)('local project control %s guards', (_name, guard) => {
  it('admits a rename, a named add and the rename result', () => {
    const rename = {
      ...scope,
      type: 'local-project/rename',
      localProjectId: 'lp-1',
      name: 'My app',
    };
    expect(guard.isLocalProjectControlRequest(rename)).toBe(true);
    expect(guard.isLocalProjectControlRequest({ ...rename, name: undefined })).toBe(false);
    const add = { machineId: 'machine-1', type: 'local-project/add', rootPath: '/repo' };
    expect(guard.isLocalProjectControlRequest({ ...add, name: 'My app' })).toBe(true);
    expect(guard.isLocalProjectControlRequest({ ...add, name: 1 })).toBe(false);
    const result = { localProjectId: 'lp-1', name: 'My app', rootPath: '/repo' };
    const response = { ok: true, type: 'local-project/rename' };
    expect(
      guard.isLocalProjectControlResponse({
        ...response,
        result: { ...result, workspaceIds: ['workspace-1'] },
      })
    ).toBe(true);
    expect(guard.isLocalProjectControlResponse({ ...response, result })).toBe(false);
  });

  it('admits host-side file search and its result', () => {
    expect(
      guard.isLocalProjectControlRequest({
        ...scope,
        type: 'local-project/search-files',
        localProjectId: 'lp-1',
        query: 'button',
        limit: 50,
      })
    ).toBe(true);
    expect(
      guard.isLocalProjectControlRequest({
        ...scope,
        type: 'local-project/search-files',
        localProjectId: 'lp-1',
      })
    ).toBe(false);
    expect(
      guard.isLocalProjectControlResponse({
        ok: true,
        type: 'local-project/search-files',
        result: { paths: ['src/button.tsx'], truncated: false },
      })
    ).toBe(true);
  });

  it.each(['local-project/list-skills', 'local-project/list-global-skills'])(
    'accepts optional display names and rejects malformed opt-ins and labels for %s',
    (type) => {
      const request = {
        ...scope,
        type,
        ...(type === 'local-project/list-skills'
          ? { localProjectId: 'lp-1', skillDirs: ['.agents/skills'] }
          : {}),
      };
      const response = (displayName: unknown) => ({
        ok: true,
        type,
        result: {
          groups: [
            {
              scope: 'project',
              dir: '.agents/skills',
              truncated: false,
              skills: [
                {
                  id: 'review',
                  name: 'review',
                  displayName,
                  relativePath: '.agents/skills/review',
                  isSymlink: false,
                },
              ],
            },
          ],
        },
      });
      expect(guard.isLocalProjectControlRequest({ ...request, includeDisplayNames: true })).toBe(
        true
      );
      expect(guard.isLocalProjectControlRequest({ ...request, includeDisplayNames: 'true' })).toBe(
        false
      );
      expect(guard.isLocalProjectControlResponse(response('代码审查'))).toBe(true);
      expect(guard.isLocalProjectControlResponse(response(undefined))).toBe(true);
      expect(guard.isLocalProjectControlResponse(response(3))).toBe(false);
    }
  );

  it('admits skill requests carrying a known fingerprint and unchanged answers', () => {
    expect(
      guard.isLocalProjectControlRequest({
        ...scope,
        type: 'local-project/list-skills',
        localProjectId: 'lp-1',
        skillDirs: ['.agents/skills'],
        knownFingerprint: 'fp',
      })
    ).toBe(true);
    expect(
      guard.isLocalProjectControlRequest({
        ...scope,
        type: 'local-project/list-global-skills',
        knownFingerprint: 'fp',
      })
    ).toBe(true);
    expect(
      guard.isLocalProjectControlRequest({
        ...scope,
        type: 'local-project/list-global-skills',
        knownFingerprint: 1,
      })
    ).toBe(false);
    expect(
      guard.isLocalProjectControlResponse({
        ok: true,
        type: 'local-project/list-global-skills',
        result: { groups: [], contentFingerprint: 'fp', unchanged: true },
      })
    ).toBe(true);
  });
});
