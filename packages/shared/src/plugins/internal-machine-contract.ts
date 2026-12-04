import type { PluginManifest } from './manifest-schema';

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export type InternalMachineInput =
  | {
      type: 'init';
      pluginId: string;
      instanceId: number;
      dataDir: string;
      config: Record<string, Json>;
      permissions: NonNullable<PluginManifest['permissions']>;
    }
  | {
      type: 'invoke';
      callId: string;
      kind: 'query' | 'mutation' | 'tool' | 'attachment-search' | 'attachment-resolve';
      descriptorId: string;
      scope: 'machine' | 'session' | 'project';
      target: Json;
      projectConfig?: Record<string, string | number | boolean>;
      actorUserId: string;
      input: Json;
    }
  | {
      type: 'event';
      contextId: string;
      eventId: string;
      eventType: string;
      payload: Json;
      actorUserId?: string;
      rootUserTurnId?: string;
    };

export type InternalMachineHostCall = {
  type: 'host_call';
  hostCallId: string;
  contextId: string;
  op:
    | 'storage.get'
    | 'storage.set'
    | 'storage.delete'
    | 'storage.update'
    | 'lody.read'
    | 'lody.unstable.readSnapshot'
    | 'lody.execute';
  payload: { target: Json; descriptorId?: string; input?: Json };
};
