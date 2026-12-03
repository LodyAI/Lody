import { describe, expect, it } from 'vitest';
import { normalizeHttpsOrigin } from '../src/e2ee-remote-pairing';

describe('normalizeHttpsOrigin', () => {
  it.each([
    ['https://cloud.example', 'https://cloud.example'],
    ['  https://cloud.example/api/v1?x=1#frag  ', 'https://cloud.example'],
    ['https://cloud.example:8443/path', 'https://cloud.example:8443'],
  ])('normalizes valid HTTPS endpoint %s to %s', (raw, expected) => {
    expect(normalizeHttpsOrigin(raw)).toBe(expected);
  });

  it.each([
    undefined,
    '',
    '   ',
    'not-a-url',
    'http://cloud.example',
    'ftp://cloud.example',
    'https://user:pass@cloud.example',
    'https://user@cloud.example',
  ])('rejects empty, malformed, non-HTTPS, or credentialed input %s', (raw) => {
    expect(normalizeHttpsOrigin(raw)).toBeUndefined();
  });
});
