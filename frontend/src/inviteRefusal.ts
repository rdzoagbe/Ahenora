/**
 * "Add now" refusals, in the reader's language.
 *
 * The server answers in English sentences, and app versions already on phones
 * show those sentences as they are, so the server keeps sending them. This
 * app recognises each one and shows its own translation instead; a sentence
 * it does not know is still shown as sent, never swallowed.
 * tests/test_invite_refusal_texts.py checks every sentence the server can
 * send here is listed below.
 */
type Translate = (key: string) => string;

export const INVITE_REFUSALS: [string, string][] = [
  ['No account with this email yet', 'set_invite_err_no_account'],
  ['They are already in your household', 'set_invite_err_already_member'],
  ['They need to accept this invitation in their own app', 'set_invite_err_own_app'],
  ['They have not confirmed their email yet', 'set_invite_err_not_confirmed'],
  ['They have not said yes in their app yet', 'set_invite_err_not_seen'],
  ['Invite has expired', 'set_invite_err_expired'],
  ['This invite is no longer pending', 'set_invite_err_not_pending'],
  ['Invite has already been accepted', 'set_invite_err_not_pending'],
  ['Invite not found', 'set_invite_err_not_pending'],
];

export function inviteRefusalText(error: unknown, t: Translate): string {
  const message = String((error as { message?: unknown })?.message || '');
  const detail = message.match(/\{.*"detail"\s*:\s*"([^"]+)"/)?.[1];
  if (!detail) return t('set_error');
  const known = INVITE_REFUSALS.find(([start]) => detail.startsWith(start));
  return known ? t(known[1]) : detail;
}
