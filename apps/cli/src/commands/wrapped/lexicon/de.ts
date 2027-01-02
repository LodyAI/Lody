import type { Lexicon } from './index';

const de: Lexicon = {
  not: ['nicht', 'noch kein', 'niemals'],
  said: {
    go: { weiter: ['mach weiter', 'fortfahren', 'weitermachen'] },
    ok: { ja: ['=jo', '=jep', '=klar', '=passt', '=gut', '=in ordnung', '=einverstanden'] },
    look: { 'schau mal': ['schau dir', 'guck mal', 'prüf'] },
    why: { warum: ['wieso', 'weshalb'] },
    wrong: { falsch: ['stimmt nicht', 'so nicht'] },
    thanks: { danke: ['vielen dank'] },
    please: { bitte: [] },
    ugly: { hässlich: ['sieht schlecht aus'] },
    great: { super: ['perfekt', 'großartig', 'toll', 'klasse'] },
    status: { 'wie weit bist du': ['fertig?', 'schon fertig', "wie läuft's"] },
    merge: { zusammenführen: ['merge das', 'mergen'] },
    commit: { committen: ['mach einen commit', 'pushen'] },
    fix: { 'reparier das': ['repariere', 'behebe', 'korrigiere'] },
    clean: { aufräumen: ['räum auf'] },
    stop: { stopp: ['=warte', '=halt'] },
    again: { nochmal: ['noch einmal', 'erneut'] },
    unclear: { 'versteh ich nicht': ['was heißt das', 'verstehe nicht'] },
    yours: { 'entscheide du': ['wie du meinst', 'wie empfohlen'] },
  },
};
export default de;
