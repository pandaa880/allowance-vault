import { describe, expect, it } from 'vitest';
import { checkName } from '../../src/domain/name-check.js';
import { AARAV, member, PRIYA, request, run } from '../support/fixtures.js';

const family = [AARAV, PRIYA];
const check = (message: string, members = family, picked = AARAV.id) =>
  checkName(message, members, picked);

describe('name check', () => {
  it.each([
    'send Aarav money',
    'SEND AARAV MONEY',
    'send aArAv money',
    'send Ａａｒａｖ money',
    'pay Aaru',
    "Aarav's fees, please.",
    'send 500 to Aarav!',
  ])('N1 %j passes', (message) => {
    expect(check(message)).toBe(true);
  });

  it('N1 an alias of several words passes only whole and in order', () => {
    const members = [member('a', 'Aarav', { aliases: ['little one'] })];
    expect(check('for my little one', members, 'a')).toBe(true);
    expect(check('one little thing', members, 'a')).toBe(false);
  });

  it.each(['send my son money', 'Aarav and Priya', 'send Priya money'])(
    'N2 %j fails',
    (message) => {
      expect(check(message)).toBe(false);
    },
  );

  it.each(['send Aaravs money', 'send xAarav money', 'Aarav2'])('N3 %j fails', (message) => {
    expect(check(message)).toBe(false);
  });

  const sita = [member('sit', 'सीत'), member('sita', 'सीता')];

  it('N4 a vowel sign is part of the word', () => {
    expect(check('सीता को भेजो', sita, 'sit')).toBe(false);
    expect(check('सीता को भेजो', sita, 'sita')).toBe(true);
    expect(check('सीत को भेजो', sita, 'sit')).toBe(true);
  });

  it('N4 another script beside the Devanagari name fails', () => {
    expect(check('सीता को send', sita, 'sita')).toBe(false);
  });

  it('N5 a combining mark after the name fails', () => {
    expect(check('send Aarav\u0301 money')).toBe(false);
  });

  it.each(['\u200B', '\u202E', '\u2066', '\u00AD', '\u0007'])(
    'N6 hidden character %j anywhere fails',
    (hidden) => {
      expect(check(`send Aarav money ${hidden}`)).toBe(false);
      expect(check(`${hidden}send Aarav money`)).toBe(false);
      expect(check(`send Aa${hidden}rav money, Aarav`)).toBe(false);
    },
  );

  it.each([
    ['a Cyrillic look-alike word', 'send Aarav money МОМ'],
    ['a mixed word', 'send Aarav mоney'],
    ['a Latin name with a Devanagari digit', 'send Aarav money५'],
    ['a letter of an unlisted script', 'send Aarav money 𐒀'],
  ])('N7 %s fails', (_name, message) => {
    expect(check(message)).toBe(false);
  });

  it('N7 a mixed word fails even when members use both scripts', () => {
    const both = [...family, member('s', 'सीता')];
    expect(check('send Aarav money', both)).toBe(true);
    expect(check('send Aarav moneyा', both)).toBe(false);
  });

  it('N8 a removed member named together with the picked one fails', () => {
    const members = [AARAV, member('r', 'Rohan', { removed: true })];
    expect(check('send Aarav not Rohan', members)).toBe(false);
  });

  it('N9 two members sharing the matched name fail', () => {
    const members = [AARAV, member('other', 'Aarav')];
    expect(check('send Aarav money', members)).toBe(false);
  });

  it('N9 an alias with no words matches nobody', () => {
    const members = [AARAV, member('p', 'Priya', { aliases: ['🙂', ''] })];
    expect(check('send Aarav money', members)).toBe(true);
  });

  it('N2 a failed check is the gate reason name_check_failed', () => {
    const result = run({ request: request({ message: 'send my son money' }) });
    expect(result).toMatchObject({ verdict: 'needs_approval', reasons: ['name_check_failed'] });
  });
});

describe('name check limits', () => {
  it.each(['\uFE0F', '\u034F'])('N6 an invisible mark (%j) inside a second name fails', (mark) => {
    expect(check(`send Priya money, Aa${mark}rav says hi`, family, PRIYA.id)).toBe(false);
  });

  it('N7 a look-alike in a script another member uses is not caught (accepted limit)', () => {
    const members = [AARAV, member('m', 'MOM'), member('r', 'Роман', { removed: true })];
    expect(check('send МОМ not Aarav', members)).toBe(true);
  });
});
