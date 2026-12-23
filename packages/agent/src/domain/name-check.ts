import type { Member } from './facts.js';
import { scriptOf, type Script } from './script.js';

/**
 * Control, format and other invisible characters: bidirectional overrides, zero-width characters,
 * soft hyphen, variation selectors, the combining grapheme joiner.
 */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
/** All marks belong to the word, spacing vowel signs included. */
const WORD = /[\p{L}\p{N}\p{M}]+/gu;
const LETTER = /\p{L}/u;

const words = (text: string): string[] =>
  (text.normalize('NFKC').match(WORD) ?? []).map((word) => word.toLowerCase());

export const hasHidden = (text: string): boolean =>
  HIDDEN.test(text) || HIDDEN.test(text.normalize('NFKC'));

const namesOf = (member: Member): readonly string[] => [member.firstName, ...member.aliases];

const letterScripts = (text: string): Script[] =>
  Array.from(text)
    .filter((char) => LETTER.test(char))
    .map(scriptOf);

/** True when the word mixes scripts, or has a letter in a script no member name uses. */
function isSuspectWord(word: string, memberScripts: ReadonlySet<Script>): boolean {
  const scripts = new Set(Array.from(word, scriptOf));
  scripts.delete('shared');
  if (scripts.size > 1) return true;
  return letterScripts(word).some((script) => script === 'unknown' || !memberScripts.has(script));
}

/** True when the name's words appear in the message, whole and in a row. */
function mentions(message: readonly string[], name: readonly string[]): boolean {
  if (name.length === 0) return false;
  return message.some((_, start) => name.every((word, i) => message[start + i] === word));
}

/**
 * True only when the message names exactly one member, removed ones included, and it is the picked
 * one. It reads names only, never amounts. Look-alikes within one script are not caught.
 */
export function checkName(message: string, members: readonly Member[], pickedId: string): boolean {
  if (hasHidden(message)) return false;
  const messageWords = words(message);
  const memberScripts = new Set(members.flatMap(namesOf).flatMap(letterScripts));
  if (messageWords.some((word) => isSuspectWord(word, memberScripts))) return false;
  const named = new Set(
    members
      .filter((member) => namesOf(member).some((name) => mentions(messageWords, words(name))))
      .map((member) => member.id),
  );
  return named.size === 1 && named.has(pickedId);
}
