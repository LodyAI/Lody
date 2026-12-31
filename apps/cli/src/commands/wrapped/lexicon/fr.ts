import type { Lexicon } from './index';

const fr: Lexicon = {
  not: ['ne pas', 'pas encore', 'jamais'],
  said: {
    go: { continue: ['continuez', 'vas-y', 'poursuis', 'on continue'] },
    ok: { "d'accord": ['=oui', '=ouais', '=ça marche', '=parfait', "=d'acc"] },
    look: { 'jette un œil': ['regarde', 'vérifie', 'jette un oeil'] },
    why: { pourquoi: [] },
    wrong: { "c'est faux": ["ce n'est pas ça", "c'est pas ça", 'incorrect'] },
    thanks: { merci: [] },
    please: {
      "s'il te plaît": ["s'il te plait", "s'il vous plaît", "s'il vous plait", 'stp', 'svp'],
    },
    ugly: { "c'est moche": ['moche', 'laid'] },
    great: { génial: ['super', 'excellent', 'bravo'] },
    status: { 'ça avance': ["c'est fini", 'où en es-tu', "t'en es où"] },
    merge: { fusionne: ['fais le merge'] },
    commit: { 'fais un commit': ['commite'] },
    fix: { corrige: ['répare'] },
    clean: { nettoie: ['fais le ménage'] },
    stop: { arrête: ['=attends'] },
    again: { réessaie: ['recommence', 'encore une fois'] },
    unclear: {
      "j'ai pas compris": ["je n'ai pas compris", 'je ne comprends pas', 'ça veut dire quoi'],
    },
    yours: { 'comme tu veux': ['à toi de voir', 'fais au mieux'] },
  },
};
export default fr;
