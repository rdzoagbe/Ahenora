/**
 * An address nobody has proven is not the account's own.
 *
 * The server holds back invitations addressed to an unconfirmed email (a
 * stranger can type anyone's address into the sign-up form). These pin the
 * app's side: the card that asks for the mailed code only appears when the
 * server says `email_confirmed` is false, uses the two endpoints that exist,
 * and the invitation prompt looks again the moment the address is confirmed,
 * since signing up on the invited address is the common way in.
 */
import fs from 'fs';
import path from 'path';
import { TRANSLATIONS } from '../i18n';

const read = (...p: string[]) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');

describe('confirming the address', () => {
  const prompt = read('components', 'ConfirmEmailPrompt.tsx');

  it('appears only when the server says the address is unconfirmed', () => {
    expect(prompt).toMatch(/user\.email_confirmed !== false/);
  });

  it('is never shown to a restricted teen account', () => {
    expect(prompt).toMatch(/user\.is_teen/);
  });

  it('mails a code to an older account that was never sent one, once per session', () => {
    expect(prompt).toMatch(/predatesTheCode/);
    expect(prompt).toMatch(/autoSent.current/);
  });

  it('starts afresh for the next account that signs in', () => {
    expect(prompt).toMatch(/\[accountId\]/);
    expect(prompt).toMatch(/setHidden\(false\)/);
  });

  it('can be put off, and asks again next time the app opens', () => {
    expect(prompt).toMatch(/setHidden\(true\)/);
    expect(prompt).not.toMatch(/AsyncStorage|localStorage/);
  });

  it('talks to the confirmation endpoints', () => {
    const api = read('api.ts');
    expect(api).toMatch(/'\/auth\/email\/send-code'/);
    expect(api).toMatch(/'\/auth\/email\/confirm'/);
  });

  it('is mounted at the root, beside the invitation prompt', () => {
    const layout = fs.readFileSync(path.join(__dirname, '..', '..', 'app', '_layout.tsx'), 'utf8');
    expect(layout).toMatch(/<ConfirmEmailPrompt \/>/);
  });

  it('lets the invitation prompt look again once the address is confirmed', () => {
    const join = read('components', 'InviteJoinPrompt.tsx');
    expect(join).toMatch(/user\?\.email_confirmed !== false/);
    expect(join).toMatch(/const key = userId \? `\$\{userId\}:\$\{confirmed\}` : null;/);
    expect(join).toMatch(/checkedAs\.current === key/);
    expect(join).toMatch(/\[userId, confirmed\]/);
  });

  it('is written in all four languages', () => {
    const keys = [
      'confirm_email_title', 'confirm_email_body', 'confirm_email_code',
      'confirm_email_cta', 'confirm_email_resend', 'confirm_email_later',
      'confirm_email_wrong', 'confirm_email_sent', 'confirm_email_send_failed',
    ];
    (Object.keys(TRANSLATIONS) as (keyof typeof TRANSLATIONS)[]).forEach((lang) => {
      keys.forEach((k) => expect(`${lang}.${k}:${(TRANSLATIONS[lang] as Record<string, string>)[k] ? 'ok' : 'missing'}`).toBe(`${lang}.${k}:ok`));
    });
    expect((TRANSLATIONS.en as Record<string, string>).confirm_email_body).toContain('{email}');
  });
});
