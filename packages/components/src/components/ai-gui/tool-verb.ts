import type { TFunction } from 'i18next';

export type ToolVerbStatus = 'running' | 'done';

type ToolVerbId =
  | 'read'
  | 'edit'
  | 'write'
  | 'delete'
  | 'move'
  | 'search'
  | 'find'
  | 'list'
  | 'fetch'
  | 'run';

/**
 * The action a tool title opens with, as a verb with tense: in progress while
 * the tool runs ("Searching"), done once it has ("Searched"). Agents author
 * titles in English, so the opening English word picks the verb; the tense is
 * then shown in the product language. Each tense is its own key because many
 * languages do not form one from the other.
 */
const TOOL_TITLE_VERBS: Record<string, ToolVerbId> = {
  Read: 'read',
  Edit: 'edit',
  Write: 'write',
  Delete: 'delete',
  Move: 'move',
  Search: 'search',
  Grep: 'search',
  Find: 'find',
  Glob: 'find',
  List: 'list',
  Fetch: 'fetch',
  Run: 'run',
  Execute: 'run',
  Bash: 'run',
};

const TOOL_VERB_LABELS: Record<ToolVerbId, Record<ToolVerbStatus, (t: TFunction) => string>> = {
  read: {
    running: (t) => t('sessions.toolVerb.reading', 'Reading'),
    done: (t) => t('sessions.toolVerb.read', 'Read'),
  },
  edit: {
    running: (t) => t('sessions.toolVerb.editing', 'Editing'),
    done: (t) => t('sessions.toolVerb.edited', 'Edited'),
  },
  write: {
    running: (t) => t('sessions.toolVerb.writing', 'Writing'),
    done: (t) => t('sessions.toolVerb.wrote', 'Wrote'),
  },
  delete: {
    running: (t) => t('sessions.toolVerb.deleting', 'Deleting'),
    done: (t) => t('sessions.toolVerb.deleted', 'Deleted'),
  },
  move: {
    running: (t) => t('sessions.toolVerb.moving', 'Moving'),
    done: (t) => t('sessions.toolVerb.moved', 'Moved'),
  },
  search: {
    running: (t) => t('sessions.toolVerb.searching', 'Searching'),
    done: (t) => t('sessions.toolVerb.searched', 'Searched'),
  },
  find: {
    running: (t) => t('sessions.toolVerb.finding', 'Finding'),
    done: (t) => t('sessions.toolVerb.found', 'Found'),
  },
  list: {
    running: (t) => t('sessions.toolVerb.listing', 'Listing'),
    done: (t) => t('sessions.toolVerb.listed', 'Listed'),
  },
  fetch: {
    running: (t) => t('sessions.toolVerb.fetching', 'Fetching'),
    done: (t) => t('sessions.toolVerb.fetched', 'Fetched'),
  },
  run: {
    running: (t) => t('sessions.toolVerb.running', 'Running'),
    done: (t) => t('sessions.toolVerb.ran', 'Ran'),
  },
};

/** Whether an English title word ("Read", "Grep") opens a tool title as a tensed verb. */
export const isToolTitleVerb = (word: string | undefined): word is string =>
  word !== undefined && Object.prototype.hasOwnProperty.call(TOOL_TITLE_VERBS, word);

/** The localized tense of a title verb, or the word itself when it is not one. */
export const toolVerbLabel = (t: TFunction, word: string, status: ToolVerbStatus): string => {
  if (!isToolTitleVerb(word)) return word;
  return TOOL_VERB_LABELS[TOOL_TITLE_VERBS[word]!][status](t);
};
