/**
 * Single-pass cross-model token estimator for output truncation and history budgets.
 *
 * Biases slightly conservative so an 8K budget rarely overflows non-o200k tokenizers
 * (e.g. Claude, cl100k, Gemini), without shipping multi-megabyte BPE vocab tables.
 * Splits ASCII into letters, digits, punctuation, spaces, and newlines, and penalizes
 * long unbroken alphanumeric runs (identifiers, UUIDs, hex, base64).
 */
export function estimateTextTokens(text: string): number {
  let cjk = 0;
  let asciiAlpha = 0;
  let asciiDigit = 0;
  let asciiPunct = 0;
  let ws = 0;
  let nl = 0;
  let other = 0;
  let alnumRun = 0;
  let longRunExtra = 0;

  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c <= 0x7f) {
      if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95) {
        asciiAlpha += 1;
        alnumRun += 1;
        if (alnumRun > 14) longRunExtra += 0.25;
      } else if (c >= 48 && c <= 57) {
        asciiDigit += 1;
        alnumRun += 1;
        if (alnumRun > 8) longRunExtra += 0.2;
      } else {
        alnumRun = 0;
        if (c === 32 || c === 9) ws += 1;
        else if (c === 10 || c === 13) nl += 1;
        else asciiPunct += 1;
      }
      continue;
    }

    alnumRun = 0;
    // Combine valid UTF-16 surrogate pairs so CJK Ext-B and emoji count once.
    let codePoint = c;
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        codePoint = ((c - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        i += 1;
      }
    }

    if (
      (codePoint >= 0x4e00 && codePoint <= 0x9fff) || // CJK Unified
      (codePoint >= 0x3400 && codePoint <= 0x4dbf) || // CJK Ext-A
      (codePoint >= 0x3000 && codePoint <= 0x30ff) || // CJK Punct + Kana
      (codePoint >= 0xff00 && codePoint <= 0xffef) || // Fullwidth
      (codePoint >= 0xac00 && codePoint <= 0xd7af) || // Hangul
      (codePoint >= 0x20000 && codePoint <= 0x3ffff) // CJK Ext-B+
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }

  return Math.ceil(
    cjk * 1.05 +
      asciiAlpha * 0.21 +
      asciiDigit * 0.42 +
      asciiPunct * 0.72 +
      ws * 0.14 +
      nl * 0.65 +
      other * 0.9 +
      longRunExtra
  );
}
