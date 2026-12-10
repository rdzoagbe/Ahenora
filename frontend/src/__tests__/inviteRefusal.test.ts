import { inviteRefusalText } from '../inviteRefusal';
import { translate } from '../i18n';

const fr = (k: string) => translate('fr', k);
const fail = (detail: string) => new Error(`409: {"detail":"${detail}"}`);

describe('Add now refusals', () => {
  it('shows a known refusal in the reader language', () => {
    expect(inviteRefusalText(fail('They have not said yes in their app yet. Ask them to open Ahenora and tap Join, then try again.'), fr))
      .toBe(translate('fr', 'set_invite_err_not_seen'));
    expect(inviteRefusalText(fail('No account with this email yet — they need to sign up first.'), fr))
      .toMatch(/^Aucun compte/);
  });

  it('still shows a sentence it does not know, as sent', () => {
    expect(inviteRefusalText(fail('Something new'), fr)).toBe('Something new');
  });

  it('falls back to the general error when there is no sentence', () => {
    expect(inviteRefusalText(new Error('Network request failed'), fr)).toBe(translate('fr', 'set_error'));
    expect(inviteRefusalText(undefined, fr)).toBe(translate('fr', 'set_error'));
  });

  it('names the real button in each language', () => {
    for (const lang of ['en', 'es', 'fr', 'de'] as const) {
      expect(translate(lang, 'set_invite_err_not_seen')).toContain(translate(lang, 'invite_join_cta'));
    }
  });
});
