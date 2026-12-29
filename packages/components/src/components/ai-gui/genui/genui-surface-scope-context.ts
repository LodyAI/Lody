import { createContext } from 'react';

/**
 * Stable enclosing scope for `genui` surfaces rendered below this provider
 * (e.g. `session:${sessionId}`). Combined with a message/block id (or
 * per-renderer instance id) and fence offset so surfaces in different sessions
 * or messages never share `SurfaceState` slots.
 */
export const GenuiSurfaceScopeContext = createContext<string | undefined>(undefined);
