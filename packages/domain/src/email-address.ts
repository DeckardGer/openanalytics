/** The longest address SMTP can carry (RFC 5321 §4.5.3.1.3, less the brackets). */
export const EMAIL_ADDRESS_MAX_LENGTH = 254

/**
 * Whether a string is one plain address, and nothing a mail client would read as
 * more than one.
 *
 * Not a full RFC 5322 check, on purpose. What it rules out is what makes an
 * unchecked recipient dangerous: a comma or semicolon is a second recipient,
 * angle brackets, quotes and parentheses are display names and comments, and an
 * address of a few hundred kilobytes keeps the mail library's parser busy for
 * minutes on the worker that also runs ingest.
 */
export function isSingleEmailAddress(value: string): boolean {
  return value.length <= EMAIL_ADDRESS_MAX_LENGTH && ADDRESS.test(value)
}

const ADDRESS = /^[^\s@,;:<>()[\]"\\]+@[^\s@,;:<>()[\]"\\]+$/
