import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

import type { FSWatcher } from 'node:fs';
import path from 'node:path';

import {
  buildWorkspaceWatchWorkerEnvironment,
  WorkspaceWatchCoordinator,
  type WorkspaceWatchDirtyReason,
} from './workspace-watch-coordinator';
import type {
  WorkspaceWatchChildMessage,
  WorkspaceWatchParentMessage,
} from './workspace-watch-protocol';
import { parseWorkspaceWatchChildMessage } from './workspace-watch-protocol';
import { startWorkspaceWatchWorker } from './workspace-watch-worker-core';

describe('WorkspaceWatchCoordinator', () => {
  it('does not forward representative credentials or NODE_OPTIONS', () => {
    expect(
      buildWorkspaceWatchWorkerEnvironment({
        PATH: '/bin',
        LANG: 'en_US.UTF-8',
        ELECTRON_RUN_AS_NODE: '1',
        ELECTRON_NO_ASAR: '1',
        NODE_OPTIONS: '--inspect',
        GH_TOKEN: 'secret',
        LODY_SUPERVISOR_TOKEN: 'secret',
        OPENAI_API_KEY: 'secret',
      })
    ).toEqual({
      PATH: '/bin',
      LANG: 'en_US.UTF-8',
      ELECTRON_RUN_AS_NODE: '1',
      ELECTRON_NO_ASAR: '1',
    });
  });

  it('only emits coverage dirt for newly watched roots when another root joins and recovers after crash', async () => {
    vi.useFakeTimers();
    const children: EventEmitter[] = [];
    const sentToChild: WorkspaceWatchParentMessage[] = [];
    const coordinator = new WorkspaceWatchCoordinator(
      { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never,
      {
        mode: 'broker',
        gracefulShutdownMs: 0,
        sigtermWaitMs: 0,
        restartDelayMs: () => 10,
        realpath: async (value) => value,
        childLauncher: () => {
          const childEmitter = new EventEmitter();
          children.push(childEmitter);
          return {
            child: Object.assign(childEmitter, {
              connected: true,
              exitCode: null,
              pid: 4240 + children.length,
              send: (message: unknown, callback?: (error: Error | null) => void) => {
                sentToChild.push(message as WorkspaceWatchParentMessage);
                callback?.(null);
                return true;
              },
            }) as never,
            terminate: async () => undefined,
          };
        },
      }
    );
    const rootA = path.join(path.sep, 'repo-a');
    const rootB = path.join(path.sep, 'repo-b');
    const dirtA: WorkspaceWatchDirtyReason[] = [];
    const dirtB: WorkspaceWatchDirtyReason[] = [];
    try {
      await coordinator.subscribe({
        workspaceId: 'ws',
        ownerSessionId: 'session-a',
        workspaceRoot: rootA,
        onDirty: (reason) => dirtA.push(reason),
      });
      const firstReplace = sentToChild.at(-1);
      expect(firstReplace?.type).toBe('code-collab-watch/replace-roots');
      children[0]!.emit('message', {
        type: 'code-collab-watch/ready',
        generation: 1,
        revision:
          firstReplace?.type === 'code-collab-watch/replace-roots' ? firstReplace.revision : 0,
        watchedRoots: [rootA],
      } satisfies WorkspaceWatchChildMessage);
      expect(dirtA).toEqual(['coverage']);

      await coordinator.subscribe({
        workspaceId: 'ws',
        ownerSessionId: 'session-b',
        workspaceRoot: rootB,
        onDirty: (reason) => dirtB.push(reason),
      });
      const secondReplace = sentToChild.at(-1);
      expect(secondReplace?.type).toBe('code-collab-watch/replace-roots');
      children[0]!.emit('message', {
        type: 'code-collab-watch/ready',
        generation: 1,
        revision:
          secondReplace?.type === 'code-collab-watch/replace-roots' ? secondReplace.revision : 0,
        watchedRoots: [rootA, rootB],
      } satisfies WorkspaceWatchChildMessage);

      // Sibling rootA kept continuous watch coverage and must not receive a redundant coverage rescan.
      expect(dirtA).toEqual(['coverage']);
      expect(dirtB).toEqual(['coverage']);

      // After a child crash, activeWatchedRoots clears so the restarted worker re-emits coverage dirt.
      children[0]!.emit('exit', 1, null);
      expect(dirtA).toEqual(['coverage', 'broker-gap']);
      expect(dirtB).toEqual(['coverage', 'broker-gap']);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(children).toHaveLength(2);
      const afterRestart = sentToChild.at(-1);
      expect(afterRestart?.type).toBe('code-collab-watch/replace-roots');
      children[1]!.emit('message', {
        type: 'code-collab-watch/ready',
        generation:
          afterRestart?.type === 'code-collab-watch/replace-roots' ? afterRestart.generation : 0,
        revision:
          afterRestart?.type === 'code-collab-watch/replace-roots' ? afterRestart.revision : 0,
        watchedRoots: [rootA, rootB],
      } satisfies WorkspaceWatchChildMessage);
      expect(dirtA).toEqual(['coverage', 'broker-gap', 'coverage']);
      expect(dirtB).toEqual(['coverage', 'broker-gap', 'coverage']);
    } finally {
      vi.useRealTimers();
      await coordinator.dispose();
    }
  });
});

describe('workspace watch child', () => {
  it('skips replan rebuild on change events with unchanged targets but forces rebuild on rename events', () => {
    vi.useFakeTimers();
    const root = path.join(path.sep, 'workspace-replan');
    const listeners = new Map<string, (eventType: string, filename: string | null) => void>();
    let openCount = 0;
    let closeCount = 0;
    let deliver: (message: unknown) => void = () => {};
    const worker = startWorkspaceWatchWorker({
      send: () => {},
      onMessage: (handler) => {
        deliver = handler;
      },
      onDisconnect: () => {},
      exit: () => {},
      readDirectory: () => [{ name: 'src', isDirectory: true }],
      watchFactory: (directory, _options, listener) => {
        openCount += 1;
        listeners.set(directory, listener);
        return Object.assign(new EventEmitter(), {
          close: () => {
            closeCount += 1;
          },
        }) as unknown as FSWatcher;
      },
    });
    try {
      deliver({
        type: 'code-collab-watch/replace-roots',
        generation: 1,
        revision: 1,
        roots: [root],
      });
      const initialOpens = openCount;
      expect(initialOpens).toBeGreaterThan(0);

      // A plain 'change' event with unchanged directory targets must not churn existing watchers.
      listeners.get(root)?.('change', 'src');
      vi.advanceTimersByTime(60);
      expect(closeCount).toBe(0);
      expect(openCount).toBe(initialOpens);

      // A 'rename' event (e.g. rm -rf src && mkdir src replacing the inode) must force a rebuild.
      listeners.get(root)?.('rename', 'src');
      vi.advanceTimersByTime(60);
      expect(closeCount).toBe(initialOpens);
      expect(openCount).toBe(initialOpens * 2);
    } finally {
      worker.close();
      vi.useRealTimers();
    }
  });
  it('reports root-relative event paths so the parent can apply Git ignore rules', () => {
    const root = path.join(path.sep, 'workspace');
    const listeners = new Map<string, (eventType: string, filename: string | null) => void>();
    const sent: WorkspaceWatchChildMessage[] = [];
    let deliver: (message: unknown) => void = () => {};
    const worker = startWorkspaceWatchWorker({
      send: (message) => sent.push(message),
      onMessage: (handler) => {
        deliver = handler;
      },
      onDisconnect: () => {},
      exit: () => {},
      readDirectory: () => [
        { name: 'coverage', isDirectory: true },
        { name: 'node_modules', isDirectory: true },
      ],
      watchFactory: (directory, _options, listener) => {
        listeners.set(directory, listener);
        return Object.assign(new EventEmitter(), { close: () => {} }) as unknown as FSWatcher;
      },
    });
    try {
      deliver({
        type: 'code-collab-watch/replace-roots',
        generation: 1,
        revision: 1,
        roots: [root],
      });
      listeners.get(path.join(root, 'coverage'))?.('change', 'lcov-report/index.html');
      listeners.get(root)?.('change', null);

      const dirty = sent
        .map((message) => parseWorkspaceWatchChildMessage(message))
        .filter((message) => message?.type === 'code-collab-watch/dirty');
      expect(dirty).toEqual([
        {
          type: 'code-collab-watch/dirty',
          generation: 1,
          root,
          path: 'coverage/lcov-report/index.html',
        },
        // No filename: the parent must rescan rather than guess.
        { type: 'code-collab-watch/dirty', generation: 1, root },
      ]);
      expect(listeners.has(path.join(root, 'node_modules'))).toBe(false);
    } finally {
      worker.close();
    }
  });
});
