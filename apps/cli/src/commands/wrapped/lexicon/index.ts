import de from './de';
import en from './en';
import es from './es';
import fr from './fr';
import ja from './ja';
import ko from './ko';
import zh from './zh';

/** Things people say to an agent over and over, whatever the language. */
export type Intent =
  | 'go'
  | 'ok'
  | 'look'
  | 'why'
  | 'wrong'
  | 'thanks'
  | 'please'
  | 'ugly'
  | 'great'
  | 'status'
  | 'merge'
  | 'commit'
  | 'fix'
  | 'clean'
  | 'stop'
  | 'again'
  | 'unclear'
  | 'yours';
/**
 * One language. The key of each entry is how it is shown; the list holds other ways to say the same. To add a language, add a file. `=` in front means the
 * whole message has to be just that. `not` holds words that turn a request round, `never` words that only look like an entry.
 */
export interface Lexicon {
  not: readonly string[];
  never?: readonly string[];
  said: Partial<Record<Intent, Record<string, readonly string[]>>>;
}

export const lexicons: Record<string, Lexicon> = { zh, en, ja, ko, es, fr, de };
