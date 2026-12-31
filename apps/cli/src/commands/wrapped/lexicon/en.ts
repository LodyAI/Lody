import type { Lexicon } from './index';

const en: Lexicon = {
  not: ["don't", 'do not', 'dont', 'not yet', "can't", 'never'],
  said: {
    go: { continue: ['go on', 'keep going', 'go ahead', 'carry on', 'proceed'] },
    ok: {
      ok: [
        '=okay',
        '=k',
        '=yes',
        '=y',
        '=yep',
        '=yeah',
        '=sure',
        '=sounds good',
        '=alright',
        '=lgtm',
      ],
    },
    look: { 'take a look': ['have a look', 'look at', 'check this', 'check it'] },
    why: { why: ['how come'] },
    wrong: { 'not right': ['wrong', 'incorrect', "that's not it", 'not what i'] },
    thanks: { thanks: ['thank you', 'thx', 'ty', 'cheers'] },
    please: { please: ['pls', 'plz'] },
    ugly: { ugly: ['hideous', 'looks bad'] },
    great: { nice: ['awesome', 'amazing', 'perfect', 'great', 'love it', 'well done'] },
    status: {
      'any update': [
        'any updates',
        'is it done',
        'status',
        'how is it going',
        "how's it going",
        'done yet',
      ],
    },
    merge: { 'merge it': ['merge'] },
    commit: { 'commit it': ['commit', 'push it', 'ship it'] },
    fix: { 'fix it': ['fix'] },
    clean: { 'clean up': ['cleanup', 'tidy up'] },
    stop: { stop: ['=wait', '=hold on', '=cancel'] },
    again: { 'try again': ['retry', 'once more', 'run it again', 'redo'] },
    unclear: { 'what?': ['=huh', '=what', "don't understand", 'what do you mean', 'not clear'] },
    yours: { 'up to you': ['your call', 'you decide', 'as you suggest', 'as recommended'] },
  },
};
export default en;
