import { describe, expect, it } from 'vitest';
import { prepareSharePackage } from '@lody/shared/session-sharing';
import { sessionShareErrorMessage } from '../src/lib/session-share-errors';
import { createTestI18n } from './test-i18n';

const t = createTestI18n().t;

describe('sessionShareErrorMessage', () => {
  it('explains local-only attachment errors instead of suggesting network or sync', async () => {
    let thrown: unknown;
    try {
      await prepareSharePackage({
        rootSourceId: 'root',
        capturedAt: '2026-12-30T00:00:00.000Z',
        conversations: [
          {
            sourceId: 'root',
            title: 'Local file chat',
            history: [
              {
                id: 'turn-1',
                role: 'user',
                items: [
                  {
                    type: 'local_attachment',
                    path: '/tmp/private.mp4',
                    machineId: 'machine',
                    kind: 'file',
                    mimeType: 'video/mp4',
                    sizeBytes: 12,
                    fileName: 'private.mp4',
                  },
                ],
              },
            ],
          },
        ],
        readAttachment: async () => {
          throw new Error('Should not read local attachments');
        },
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const message = sessionShareErrorMessage(thrown, 'capture', t);
    expect(message).toContain('stored only on this device');
    expect(message).not.toContain('/tmp/private.mp4');
    expect(message).not.toContain('private.mp4');
    expect(message).not.toContain('Check your connection');
  });

  it('keeps the generic capture copy for unrelated capture errors', () => {
    const message = sessionShareErrorMessage(new Error('Unexpected read failure'), 'capture', t);
    expect(message).toContain('Check your connection');
  });
});
