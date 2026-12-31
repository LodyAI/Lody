import type { Lexicon } from './index';

const es: Lexicon = {
  not: ['no lo', 'todavía no', 'aún no', 'nunca'],
  said: {
    go: { continúa: ['continua', 'sigue', 'adelante', 'continuar'] },
    ok: { vale: ['=sí', '=si', '=de acuerdo', '=claro', '=dale', '=perfecto'] },
    look: { 'échale un ojo': ['mira esto', 'revisa', 'míralo'] },
    why: { 'por qué': ['por que'] },
    wrong: { 'está mal': ['incorrecto', 'no es eso', 'así no'] },
    thanks: { gracias: [] },
    please: { 'por favor': ['porfa'] },
    ugly: { 'qué feo': ['feo', 'fea', 'horrible'] },
    great: { genial: ['increíble', 'excelente', 'buenísimo'] },
    status: { 'cómo va': ['como va', 'ya está', 'terminaste'] },
    merge: { fusiona: ['mergea', 'haz merge'] },
    commit: { 'haz commit': ['commitea', 'haz push'] },
    fix: { arréglalo: ['arregla', 'corrige'] },
    clean: { limpia: ['ordena'] },
    // "Para" is also "for": only on its own does it mean stop.
    stop: { '=para': ['=espera', '=detente'] },
    again: { 'otra vez': ['de nuevo', 'reintenta', 'inténtalo'] },
    unclear: { 'no entiendo': ['qué significa'] },
    yours: { 'tú decides': ['como recomiendas', 'lo que recomiendes'] },
  },
};
export default es;
