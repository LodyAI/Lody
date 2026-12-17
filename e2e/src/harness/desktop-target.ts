import { pathToFileURL } from 'node:url';
import type { DesktopApp } from './desktop-app.js';
import type { ElectronHarness } from '../support/electron-harness.js';

export type DesktopTargetCleanup = (outcome: { failed: boolean }) => Promise<void> | void;

export type DesktopTargetContext = {
  harness: ElectronHarness;
  desktop: DesktopApp;
  registerCleanup: (cleanup: DesktopTargetCleanup) => void;
};

export type DesktopTargetHandler = {
  /** Whether this target requires onboarding on initial launch (default: false). */
  forceOnboarding?: boolean;
  /** Brings the launched desktop to a ready, editable workspace composer. */
  enterWorkspace(ctx: DesktopTargetContext): Promise<void>;
};

const REGISTRY_KEY = Symbol.for('lody.e2e.playwrightDesktopTargets');
const targets: Map<string, DesktopTargetHandler> = ((globalThis as Record<symbol, unknown>)[
  REGISTRY_KEY
] ??= new Map<string, DesktopTargetHandler>()) as Map<string, DesktopTargetHandler>;

export function registerPlaywrightDesktopTarget(name: string, handler: DesktopTargetHandler): void {
  targets.set(name, handler);
}

let externalTargetLoaded = false;

export async function resolvePlaywrightDesktopTarget(): Promise<DesktopTargetHandler> {
  const targetModule = process.env.LODY_E2E_TARGET_MODULE?.trim();
  if (targetModule && !externalTargetLoaded) {
    externalTargetLoaded = true;
    const specifier = targetModule.startsWith('file://')
      ? targetModule
      : pathToFileURL(targetModule).href;
    await import(specifier);
  }
  const name = process.env.LODY_E2E_TARGET?.trim() || 'oss-local';
  const target = targets.get(name);
  if (!target) {
    throw new Error(
      `Desktop target "${name}" is not registered (LODY_E2E_TARGET_MODULE=${targetModule ?? 'unset'})`
    );
  }
  return target;
}

if (!targets.has('oss-local')) {
  registerPlaywrightDesktopTarget('oss-local', {
    forceOnboarding: false,
    async enterWorkspace({ desktop }) {
      await desktop.waitForWorkspaceReady();
    },
  });
}
