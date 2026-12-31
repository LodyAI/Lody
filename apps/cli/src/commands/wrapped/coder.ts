/**
 * An arithmetic coder that learns as it goes. Every choice is given room in proportion to how unlikely it was, so what
 * could be guessed costs next to nothing. Only whole numbers and plain + - * / are used: whoever reads has to come to
 * exactly the same guesses as whoever wrote, in any browser.
 */
const TOP = 2 ** 32;
const LOW = 2 ** 24;
const ODDS = 4096;

/** Both ends walk through the same description: a writer is handed each value, a reader finds it out. Both return it. */
export interface Io {
  reading: boolean;
  /** One of `room` equally likely values. */
  pick: (room: number, value?: number) => number;
  /** Yes or no; `likely` is the guess for a yes until `about` has taught better. */
  ask: (about: string, likely: number, value?: boolean) => boolean;
}

class Guess {
  #seen = new Map<string, [number, number]>();
  odds(about: string, likely: number): number {
    const [no, yes] = this.#seen.get(about) ?? [0, 0];
    return Math.min(
      ODDS - 16,
      Math.max(16, Math.floor(((yes + likely * 3) / (no + yes + 3)) * ODDS))
    );
  }
  learn(about: string, value: boolean): void {
    let [no, yes] = this.#seen.get(about) ?? [0, 0];
    if (value) yes++;
    else no++;
    this.#seen.set(about, no + yes > 60 ? [no / 2, yes / 2] : [no, yes]);
  }
}

export class Writer implements Io {
  reading = false;
  #guess = new Guess();
  #low = 0;
  #range = TOP - 1;
  #out: number[] = [];

  #carry(): void {
    if (this.#low < TOP) return;
    this.#low -= TOP;
    let at = this.#out.length - 1;
    while (this.#out[at] === 255) this.#out[at--] = 0;
    this.#out[at]! += 1;
  }
  #shift(): void {
    this.#out.push(Math.floor(this.#low / LOW));
    this.#low = (this.#low % LOW) * 256;
  }
  #narrow(from: number, size: number, total: number): void {
    const part = Math.floor(this.#range / total);
    this.#low += part * from;
    this.#range = part * size;
    this.#carry();
    for (; this.#range < LOW; this.#range *= 256) this.#shift();
  }
  pick(room: number, value = 0): number {
    if (!Number.isInteger(value) || value < 0 || value >= room)
      throw new RangeError(`${value} is not one of ${room}`);
    if (room > 65536) {
      this.pick(Math.ceil(room / 65536), Math.floor(value / 65536));
      this.pick(65536, value % 65536);
    } else if (room > 1) {
      this.#narrow(value, 1, room);
    }
    return value;
  }
  ask(about: string, likely: number, value = false): boolean {
    const yes = this.#guess.odds(about, likely);
    this.#narrow(value ? 0 : yes, value ? yes : ODDS - yes, ODDS);
    this.#guess.learn(about, value);
    return value;
  }
  /** The shortest bytes that still land inside the last interval. Whatever is missing at the end reads as zeros. */
  end(): Uint8Array {
    for (let bytes = 0; bytes <= 4; bytes++) {
      const step = 2 ** (32 - 8 * bytes);
      const value = Math.ceil(this.#low / step) * step;
      if (value >= this.#low + this.#range) continue;
      this.#low = value;
      this.#carry();
      for (let index = 0; index < bytes; index++) this.#shift();
      break;
    }
    while (this.#out.at(-1) === 0) this.#out.pop();
    return Uint8Array.from(this.#out);
  }
}

export class Reader implements Io {
  reading = true;
  #guess = new Guess();
  #range = TOP - 1;
  #value = 0;
  #at = 0;
  #bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
    for (let index = 0; index < 4; index++) this.#value = this.#value * 256 + this.#next();
  }
  #next(): number {
    return this.#bytes[this.#at++] ?? 0;
  }
  #spot(total: number): number {
    return Math.min(total - 1, Math.floor(this.#value / Math.floor(this.#range / total)));
  }
  #narrow(from: number, size: number, total: number): void {
    const part = Math.floor(this.#range / total);
    this.#value -= part * from;
    this.#range = part * size;
    for (; this.#range < LOW; this.#range *= 256) this.#value = this.#value * 256 + this.#next();
  }
  pick(room: number): number {
    if (room <= 1) return 0;
    if (room > 65536) {
      const value = this.pick(Math.ceil(room / 65536)) * 65536 + this.pick(65536);
      if (value >= room) throw new RangeError('out of range');
      return value;
    }
    const value = this.#spot(room);
    this.#narrow(value, 1, room);
    return value;
  }
  ask(about: string, likely: number): boolean {
    const yes = this.#guess.odds(about, likely);
    const value = this.#spot(ODDS) < yes;
    this.#narrow(value ? 0 : yes, value ? yes : ODDS - yes, ODDS);
    this.#guess.learn(about, value);
    return value;
  }
}

/** Sizes go up in half octaves: 0, 1, 2, 3, 4–5, 6–7, 8–11, 12–15, … */
function sizeOf(value: number): number {
  let [octave, head] = [0, value];
  for (; head >= 4; octave++) head = Math.floor(head / 2);
  return octave * 2 + head;
}
const least = (size: number) =>
  size < 4 ? size : (2 + (size % 2)) * 2 ** (Math.floor(size / 2) - 1);
const LARGEST = 2 ** 50;
/** How likely a number is to be larger still, from three octaves under what was expected to three over. */
const larger = [0.99, 0.97, 0.94, 0.88, 0.78, 0.66, 0.5, 0.36, 0.28, 0.24, 0.22, 0.22, 0.22];

/** A whole number that ought to be near `expected`. How far off such guesses are is learned under `about`. */
export function number(io: Io, about: string, expected: number, value = 0): number {
  const guess = sizeOf(Math.min(LARGEST, Math.max(0, Math.round(expected))));
  const whole = Math.min(LARGEST, Math.max(0, Math.round(value)));
  const own = sizeOf(whole);
  let size = 0;
  for (; size < 104; size++) {
    const off = Math.max(-6, Math.min(6, size - guess));
    if (!io.ask(`${about}${off}`, larger[off + 6]!, own > size)) break;
  }
  const from = least(size);
  return from + io.pick(least(size + 1) - from, io.reading ? 0 : whole - from);
}

/** Bytes as lowercase base36, for shorter and cleaner links that QR codes still pack in alphanumeric mode. */
export function toBase36(bytes: Uint8Array): string {
  let value = 0n;
  for (const byte of bytes) value = value * 256n + BigInt(byte) + 1n;
  return value.toString(36);
}
export function fromBase36(text: string): Uint8Array {
  let value = 0n;
  for (const char of text.toLowerCase()) {
    const code = char.charCodeAt(0);
    const digit = code >= 48 && code <= 57 ? code - 48 : code >= 97 && code <= 122 ? code - 87 : -1;
    if (digit < 0) throw new RangeError('not base36');
    value = value * 36n + BigInt(digit);
  }
  const bytes: number[] = [];
  for (; value > 0n; value /= 256n) {
    value -= 1n;
    bytes.push(Number(value % 256n));
  }
  return Uint8Array.from(bytes.reverse());
}
