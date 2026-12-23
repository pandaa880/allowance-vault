import { err, ok, type Result } from '@allowance-vault/ledger';
import { z } from 'zod';
import type { Member } from './facts.js';
import { hasHidden } from './name-check.js';

const MAX_NAME_CODE_POINTS = 100;

const name = z
  .string()
  .refine((text) => text.trim() !== '', 'blank name')
  .refine((text) => Array.from(text).length <= MAX_NAME_CODE_POINTS, 'name too long')
  .refine((text) => !hasHidden(text), 'invisible or control character in name');

const memberInput = z.strictObject({
  id: z.guid().toLowerCase(),
  firstName: name,
  aliases: z.array(name),
  removed: z.boolean(),
});

export type MemberInput = z.infer<typeof memberInput>;
export type MemberRejection = { readonly kind: 'InvalidMember' };

/** A first name of several words also gets each word as an alias, for the name check. */
export function parseMember(input: unknown): Result<MemberInput, MemberRejection> {
  const parsed = memberInput.safeParse(input);
  if (!parsed.success) return err({ kind: 'InvalidMember' });
  const words = parsed.data.firstName.trim().split(/\s+/u);
  const parts = words.length > 1 ? words : [];
  return ok({ ...parsed.data, aliases: [...new Set([...parsed.data.aliases, ...parts])] });
}

/**
 * The member as they are now, from every saved version, oldest first. Every name any version ever
 * had stays an alias, so a rename never makes an old name unknown to the name check.
 */
export function currentMember(versions: readonly [Member, ...Member[]]): Member {
  const latest = versions.at(-1) ?? versions[0];
  const names = new Set(versions.flatMap((version) => [version.firstName, ...version.aliases]));
  names.delete(latest.firstName);
  return { ...latest, aliases: [...names] };
}
