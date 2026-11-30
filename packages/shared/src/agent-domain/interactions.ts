/**
 * Protocol-neutral bidirectional interaction contracts (Permissions & Elicitations).
 *
 * Explicitly separates user-facing prompt labels (`promptTitle`, `promptDescription`)
 * from the underlying subject (`tool_call`, `command`, or `unstructured`), preventing
 * ACP v2's `PermissionDetails` shape (which removes top-level `request.toolCall`)
 * from overwriting tool titles or failing when no `toolCallId` is attached.
 */

import type {
  DomainToolCallContentBlock,
  DomainToolCallLocation,
  DomainToolCallStatus,
  DomainToolKind,
  SessionScope,
} from './types';

/** Selectable decision button in a permission request. */
export interface PermissionOptionChoice {
  readonly optionId: string;
  readonly name: string;
  readonly kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | (string & {});
  readonly meta?: Record<string, unknown> | null;
}

/** Subject of an agent permission prompt. */
export type PermissionSubject =
  | {
      readonly kind: 'tool_call';
      readonly toolCallId: string;
      readonly title?: string | null;
      readonly toolKind?: DomainToolKind;
      readonly status?: DomainToolCallStatus;
      readonly content?: readonly DomainToolCallContentBlock[];
      readonly locations?: readonly DomainToolCallLocation[];
      readonly rawInput?: unknown;
    }
  | {
      readonly kind: 'command';
      readonly toolCallId?: string;
      readonly command: string;
      readonly args?: readonly string[];
      readonly cwd?: string;
    }
  | {
      readonly kind: 'unstructured';
      readonly syntheticId: string;
      readonly details?: Record<string, unknown>;
    };

/** Normalized `session/request_permission` interaction delivered to the runtime/UI. */
export interface PermissionInteraction {
  readonly requestId: string;
  readonly scope: SessionScope;
  readonly promptTitle?: string;
  readonly promptDescription?: string;
  readonly subject: PermissionSubject;
  readonly options: readonly PermissionOptionChoice[];
  readonly meta?: Record<string, unknown>;
}

/** Resolution returned by the client for a `PermissionInteraction`. */
export type PermissionResolution =
  | { readonly outcome: 'cancelled' }
  | {
      readonly outcome: 'selected';
      readonly optionId: string;
      readonly meta?: Record<string, unknown>;
    };

/** Derive the stable `toolCallId` used to anchor a `PermissionInteraction` in Loro history. */
export const resolvePermissionAnchorToolCallId = (interaction: PermissionInteraction): string => {
  switch (interaction.subject.kind) {
    case 'tool_call':
      return interaction.subject.toolCallId;
    case 'command':
      return interaction.subject.toolCallId ?? `permission-cmd:${interaction.requestId}`;
    case 'unstructured':
      return interaction.subject.syntheticId;
  }
};

/** Form field schema inside an `elicitation/create` (`mode: 'form'`) request. */
export type ElicitationFieldSchema =
  | {
      readonly name: string;
      readonly type: 'string';
      readonly title?: string;
      readonly description?: string;
      readonly required?: boolean;
      readonly defaultValue?: string;
      readonly enumValues?: readonly { readonly value: string; readonly label: string }[];
      readonly format?: string;
    }
  | {
      readonly name: string;
      readonly type: 'boolean';
      readonly title?: string;
      readonly description?: string;
      readonly required?: boolean;
      readonly defaultValue?: boolean;
    }
  | {
      readonly name: string;
      readonly type: 'number' | 'integer';
      readonly title?: string;
      readonly description?: string;
      readonly required?: boolean;
      readonly defaultValue?: number;
    }
  | {
      readonly name: string;
      readonly type: 'string_array';
      readonly title?: string;
      readonly description?: string;
      readonly required?: boolean;
      readonly options: readonly { readonly value: string; readonly label: string }[];
      readonly defaultValue?: readonly string[];
    };

/**
 * Protocol-neutral `elicitation/create` interaction.
 * In ACP v2, elicitations can be scoped to a session OR connection-wide (e.g. during OAuth).
 */
export type ElicitationInteraction =
  | {
      readonly mode: 'form';
      readonly requestId: string;
      readonly scope?: SessionScope;
      readonly elicitationId?: string;
      readonly message: string;
      readonly fields: readonly ElicitationFieldSchema[];
      readonly rawRequestedSchema?: Record<string, unknown>;
      readonly answerNotesSupported?: boolean;
      readonly customAnswerFor?: readonly string[];
      readonly autoResolveAtEpochSeconds?: number;
      readonly meta?: Record<string, unknown>;
    }
  | {
      readonly mode: 'url';
      readonly requestId: string;
      readonly scope?: SessionScope;
      readonly elicitationId: string;
      readonly message: string;
      readonly url: string;
      readonly autoResolveAtEpochSeconds?: number;
      readonly meta?: Record<string, unknown>;
    };

/** Resolution returned by the client for an `ElicitationInteraction`. */
export type ElicitationResolution =
  | {
      readonly action: 'accept';
      readonly content?: Record<string, unknown>;
      readonly answerNotes?: Record<string, string>;
      readonly meta?: Record<string, unknown>;
    }
  | { readonly action: 'decline'; readonly meta?: Record<string, unknown> }
  | { readonly action: 'cancel'; readonly meta?: Record<string, unknown> };
