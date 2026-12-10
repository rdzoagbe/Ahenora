/**
 * English words and squeezed layouts on French screens, from the live review
 * of 2026-12-06. Each check reads the source the way the screen is built, so
 * a regression to the old shape fails here before it reaches a phone.
 */
import * as fs from 'fs';
import * as path from 'path';

import { TRANSLATIONS as dicts } from '../i18n';

const root = path.join(__dirname, '..', '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

describe('French screens say it in French', () => {
  it('names the chore frequency with a translated label, never the raw value', () => {
    const src = read('app/(tabs)/kids.tsx');
    expect(src).not.toMatch(/·\s*\{chore\.frequency\}/);
    expect(src).toMatch(/chore\.frequency === 'weekly' \? t\('kids_chore_weekly'\) : t\('kids_chore_daily'\)/);
  });

  it('shows a pending invitation as waiting, in every language', () => {
    const src = read('app/(tabs)/settings.tsx');
    expect(src).not.toMatch(/·\s*\$\{invite\.status\}/);
    for (const lang of ['en', 'es', 'fr', 'de'] as const) {
      expect(dicts[lang].set_invite_status_pending).toBeTruthy();
    }
    expect(dicts.fr.set_invite_status_pending).toBe('en attente');
  });

  it('names each language in the language the app is showing', () => {
    const src = read('src/components/LanguageModal.tsx');
    expect(src).toMatch(/fr: \{ en: 'Anglais', es: 'Espagnol', fr: 'Français', de: 'Allemand' \}/);
    expect(src).not.toMatch(/label: 'Spanish'/);
  });

  it('calls the whole-household chat the household, not "Teen"', () => {
    const src = read('app/(tabs)/chat.tsx');
    expect(src).toMatch(/th\.is_household \? t\('set_household'\)/);
  });
});

describe('Layouts that were squeezed on the web', () => {
  it('sizes PIN keys on a plain cell, so the percentage applies once', () => {
    const src = read('src/components/PinPad.tsx');
    expect(src).toMatch(/cell: \{ width: '33\.333%', aspectRatio: 1\.6 \}/);
    expect(src).not.toMatch(/key: \{ width: '33\.333%'/);
  });

  it('puts the invitation actions under the address, not beside it', () => {
    const src = read('app/(tabs)/settings.tsx');
    expect(src).toMatch(/<View style=\{styles\.inviteActions\}>/);
    expect(src).not.toMatch(/inviteRow: \{ flexDirection: 'row'/);
  });

  it('gives the chore line room for a long name, its frequency and its stars', () => {
    const src = read('app/(tabs)/kids.tsx');
    expect(src).toMatch(/featureRowSub\} numberOfLines=\{2\}>\s*\{chore\.current_assignee/);
  });

  it('lets the child stars label wrap beside the Manage pill', () => {
    const src = read('app/(tabs)/kids.tsx');
    expect(src).toMatch(/walletLabelRow: \{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap'/);
  });

  it('stacks the card type icon above its word and keeps the hint clear of the chips', () => {
    const src = read('src/components/AddCardModal.tsx');
    expect(src).toMatch(/typeBtn: \{[^}]*flexDirection: 'column'/);
    expect(src).not.toMatch(/marginTop: -4, marginBottom: 4/);
  });
});
