/** False for U+0000 and half a surrogate pair, which a Postgres `text` column cannot keep. */
export const isStorable = (text: string): boolean => !text.includes('\0') && text.isWellFormed();
