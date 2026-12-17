import { onTestFinished } from 'vitest';
import { internalExtensions, type InternalExtension } from '../src/plugins/internal';

export function registerTestExtension(
  machine: InternalExtension['machine'] = { kind: 'machine-plugin', register() {} }
): InternalExtension {
  const definition: InternalExtension = {
    manifest: {
      id: 'test-extension',
      title: 'Test extension',
      version: '1.0.0',
      machine: 'internal',
      config: {
        featureEnabled: { type: 'boolean', scope: 'both', label: 'Test preference', default: true },
      },
    },
    roles: {},
    skills: {},
    machine,
  };
  const prior = internalExtensions.get(definition.manifest.id);
  onTestFinished(() => {
    if (prior) internalExtensions.set(definition.manifest.id, prior);
    else internalExtensions.delete(definition.manifest.id);
  });
  internalExtensions.set(definition.manifest.id, definition);
  return definition;
}
