// Phone numbers are not visible in the chat before the contract is signed:
// the conversation stays in the app until then. Messages are stored as they
// were written; only what is SENT to the browser is masked (routes/chat.ts).

/**
 * 9 or more digits, optionally after + or 00, with spaces, dots, dashes,
 * slashes or brackets between them: "+39 333 123 4567", "333-1234567",
 * "0039(333)1234567". Same idea as the warning in frontend/src/lib/scam-patterns.ts.
 */
const PHONE_NUMBER_PATTERN = /(?:\+|\b00)?\d(?:[\s./()-]{0,2}\d){8,}/g;

/** Text shown in place of a hidden number. */
export const HIDDEN_PHONE_TEXT = "[numero nascosto fino alla firma]" as const;

export const hidePhoneNumbers = (text: string) => text.replace(PHONE_NUMBER_PATTERN, HIDDEN_PHONE_TEXT);
