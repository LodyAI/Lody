import { createContext } from 'react';
import type { GenuiSurfaceReport } from './genui-diagnostics';

/**
 * Host sink for settled `genui` render failures. Kept outside
 * `GenuiCapabilitiesContext` on purpose: everything there is reachable from the
 * confined evaluator as `lody.*`, and a surface must not be able to forge or
 * suppress its own failure report.
 */
export const GenuiDiagnosticsContext = createContext<((report: GenuiSurfaceReport) => void) | null>(
  null
);
