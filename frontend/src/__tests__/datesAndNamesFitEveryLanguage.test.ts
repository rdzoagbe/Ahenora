/**
 * Dates in the app's language, and text that wraps instead of being cut, from
 * the review of 2026-12-06. A date formatted with `[]` or no locale follows
 * the PHONE's language, so a French household on an English phone read
 * "Dec 24" beside French words. The layout checks read the source the way the
 * screen is built, so a regression to the old shape fails here first.
 */
import * as fs from 'fs';
import * as path from 'path';

import { parseDisplayDate, pickerLocale, pickerYears } from '../dateDisplay';


const root = path.join(__dirname, '..', '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

describe('dates follow the app language, not the phone', () => {
  const files = [
    'app/(tabs)/feed.tsx',
    'app/(tabs)/kitchen.tsx',
    'app/(tabs)/vault.tsx',
    'src/components/PricingView.tsx',
    'src/components/SundayBriefModal.tsx',
    'src/completedHistory.ts',
    'src/components/GiftingStrip.tsx',
    'src/components/HandoverPicker.tsx',
  ];

  it.each(files)('%s never formats a date with the device locale', (file) => {
    const src = read(file);
    expect(src).not.toMatch(/toLocale(Date|Time)?String\(\s*\[\]/);
    expect(src).not.toMatch(/toLocale(Date|Time)?String\(\s*\)/);
    expect(src).not.toMatch(/toLocale(Date|Time)?String\(\s*lang\s*,/);
  });

  it('threads the language into the feed day line', () => {
    const src = read('app/(tabs)/feed.tsx');
    expect(src).toMatch(/function formatDayLine\(date: string \| null \| undefined, t: TFunc, lang\?: string\)/);
    expect(src).not.toMatch(/formatDayLine\([^)]*, t\)/);
  });
});

describe('the expiry picker', () => {
  it('keeps the gift-deadline window by default', () => {
    expect(pickerYears(2026, 2026)).toEqual([2026, 2027, 2028]);
  });

  it('offers past and far years when asked, and the chosen year outside them', () => {
    const years = pickerYears(2026, 2026, 5, 15);
    expect(years[0]).toBe(2021);
    expect(years[years.length - 1]).toBe(2041);
    expect(pickerYears(2026, 2050, 5, 15)).toContain(2050);
  });

  it('is opened with five years back and fifteen ahead from the vault', () => {
    const src = read('app/(tabs)/vault.tsx');
    expect(src).toMatch(/yearsBack=\{5\}/);
    expect(src).toMatch(/yearsAhead=\{15\}/);
  });

  it('reads back, in every language, the day the vault hands it', () => {
    for (const lang of ['en', 'es', 'fr', 'de']) {
      const locale = pickerLocale(lang);
      const shown = new Date(2031, 2, 14).toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' });
      const back = parseDisplayDate(shown, locale);
      expect(back && [back.getFullYear(), back.getMonth(), back.getDate()]).toEqual([2031, 2, 14]);
    }
    const src = read('app/(tabs)/vault.tsx');
    expect(src).toMatch(/toLocaleDateString\(pickerLocale\(lang\)/);
    expect(src).toMatch(/parseDisplayDate\(chosen, pickerLocale\(lang\)\)/);
  });
});

describe('long words wrap instead of being cut', () => {
  it('lets a Settings row say its subtitle and value in two lines', () => {
    const src = read('app/(tabs)/settings.tsx');
    expect(src).toMatch(/styles\.hubSub\} numberOfLines=\{2\}/);
    expect(src).toMatch(/styles\.hubValue\} numberOfLines=\{2\}/);
    expect(src).toMatch(/hubValue: \{[^}]*flexShrink: 1/);
  });

  it("keeps the child's name whole beside the message pill", () => {
    const src = read('app/(tabs)/kids.tsx');
    expect(src).toMatch(/styles\.focusTitle\} numberOfLines=\{2\}/);
    expect(src).toMatch(/focusTitle: \{ flex: 1, minWidth: 0/);
    // The pill keeps its words; the name gives way by wrapping, not the pill.
    expect(src).toMatch(/focusMsg: \{[^}]*flexShrink: 0/);
  });

  it("wraps a member's name in the header", () => {
    const src = read('app/member.tsx');
    expect(src).toMatch(/styles\.headName\} numberOfLines=\{2\}/);
  });

  it('gives the last onboarding button the whole row and room for French', () => {
    const src = read('app/onboarding.tsx');
    expect(src).not.toMatch(/\) : \(\s*<View style=\{\{ flex: 1 \}\} \/>\s*\)\}/);
    expect(src).toMatch(/nextBtn: \{[^}]*minHeight: 54, paddingHorizontal: 16/);
    expect(src).not.toMatch(/nextBtn: \{[^}]*\bheight: 54/);
    expect(src).toMatch(/nextText: \{[^}]*flexShrink: 1/);
  });
});

describe('English dates keep the phone’s own format', () => {
  it('lets English follow the device, other languages their own locale', () => {
    const { displayLocale } = require('../utils/date');
    expect(displayLocale('en')).toBeUndefined();
    expect(displayLocale(undefined)).toBeUndefined();
    expect(displayLocale('fr')).toBe('fr-FR');
    expect(displayLocale('de')).toBe('de-DE');
  });
});
