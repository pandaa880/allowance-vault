/** The same pattern as the sender and request id CHECKs. */
export const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/** The message names the field, never the value: the caller may have put anything in it. */
export class InvalidIdentifier extends Error {
  constructor(field: 'senderId' | 'requestId') {
    super(`invalid ${field}`);
    this.name = 'InvalidIdentifier';
  }
}

export function assertId(field: 'senderId' | 'requestId', value: string): void {
  if (!ID_PATTERN.test(value)) throw new InvalidIdentifier(field);
}
