/**
 * The scripts the name check can tell apart. A character of any other script is `unknown`, and the
 * name check fails on it, so a missing entry costs an approval click and never lets a payout through.
 */
const SCRIPTS = [
  'Latin',
  'Devanagari',
  'Bengali',
  'Gurmukhi',
  'Gujarati',
  'Oriya',
  'Tamil',
  'Telugu',
  'Kannada',
  'Malayalam',
  'Sinhala',
  'Meetei_Mayek',
  'Ol_Chiki',
  'Arabic',
  'Hebrew',
  'Cyrillic',
  'Greek',
  'Armenian',
  'Georgian',
  'Thai',
  'Hangul',
  'Han',
  'Hiragana',
  'Katakana',
] as const;

const PATTERNS = SCRIPTS.map((name) => ({ name, pattern: new RegExp(`\\p{Script=${name}}`, 'u') }));
/** Shared by many scripts: digits such as `5`, and combining marks such as U+0301. */
const SHARED = /[\p{Script=Common}\p{Script=Inherited}]/u;

export type Script = (typeof SCRIPTS)[number] | 'shared' | 'unknown';

export function scriptOf(char: string): Script {
  if (SHARED.test(char)) return 'shared';
  return PATTERNS.find(({ pattern }) => pattern.test(char))?.name ?? 'unknown';
}
