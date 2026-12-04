declare module 'semver/functions/satisfies.js' {
  export default function satisfies(version: string, range: string): boolean;
}
declare module 'semver/functions/compare.js' {
  export default function compare(a: string, b: string): number;
}
