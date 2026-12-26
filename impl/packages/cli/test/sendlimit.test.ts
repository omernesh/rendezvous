// What the owner reads near a contact's message limit (NOTES 156): some left, none left, over.
import { expect, it } from 'vitest';
import { sendLimitText } from '../src/delivery.js';

it.each([
  [8, 'hour', '8 of 10 messages an hour to John (rdv1:x…x), 2 left; going over ends the contact.'],
  [10, 'day', '10 of 10 messages a day to John (rdv1:x…x), none left; one more ends the contact. The next one is free at 2026-12-26 09:05.'],
  [11, 'minute', '11 of 10 messages a minute to John (rdv1:x…x), over the limit, which ends the contact. If they no longer answer, connect again.'],
] as const)('%i of 10', (sent, per, text) => {
  const frees_at = new Date(2026, 11, 26, 9, 5).toISOString();
  expect(sendLimitText({ peer: 'rdv1:x', sent, allowed: 10, per, assumed: false, frees_at }, 'John')).toBe(`message limit: ${text}`);
});
