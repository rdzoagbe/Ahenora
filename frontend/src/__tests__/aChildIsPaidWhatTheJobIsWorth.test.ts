/**
 * Three things a parent hit in the review of 2026-12-06:
 *
 *  - a chore set at 4 stars could only be approved for 1, 3 or 5, so the
 *    child who saw "+4" was paid 3;
 *  - pocket money typed as 5.50 was saved as 550 a week (the input dropped
 *    the decimal point);
 *  - a child in kid mode who lost signal and tapped a job was handed the
 *    parent's full app with no PIN asked: any failed load ended kid mode.
 */
import fs from 'fs';
import path from 'path';

import { STAR_CHOICES, starChoicesFor } from '../starChoices';
import { cleanMoney, moneyValue } from '../moneyInput';
import { shouldLeaveKidMode } from '../kidLoad';
import { TRANSLATIONS } from '../i18n';

const read = (...p: string[]) => fs.readFileSync(path.join(__dirname, '..', '..', ...p), 'utf8');

describe('approving a job offers what it is worth', () => {
  it('adds the job’s own value to the usual three and picks it out', () => {
    expect(starChoicesFor(4)).toEqual({ choices: [1, 3, 4, 5], main: 4 });
    expect(starChoicesFor(10)).toEqual({ choices: [1, 3, 5, 10], main: 10 });
  });
  it('keeps the usual three, with 3 picked out, when the value is one of them or unknown', () => {
    expect(starChoicesFor(5)).toEqual({ choices: [1, 3, 5], main: 5 });
    expect(starChoicesFor(undefined)).toEqual({ choices: [...STAR_CHOICES], main: 3 });
    expect(starChoicesFor(0)).toEqual({ choices: [...STAR_CHOICES], main: 3 });
    expect(starChoicesFor(99)).toEqual({ choices: [...STAR_CHOICES], main: 3 });
  });
  it('is used on Home and on the Family tab', () => {
    expect(read('src', 'components', 'HomeApprovals.tsx')).toContain('starChoicesFor(r.stars)');
    expect(read('app', '(tabs)', 'kids.tsx')).toContain('approveWithStars(a.card_id, a.stars)');
  });
});

describe('pocket money keeps its decimals', () => {
  it('keeps one separator and two decimals as typed', () => {
    expect(cleanMoney('5.50')).toBe('5.50');
    expect(cleanMoney('5,50')).toBe('5,50');
    expect(cleanMoney('5.5.0')).toBe('5.50');
    expect(cleanMoney('5.505')).toBe('5.50');
    expect(cleanMoney('€ 7')).toBe('7');
  });
  it('reads the amount it stands for', () => {
    expect(moneyValue('5.50')).toBe(5.5);
    expect(moneyValue('5,50')).toBe(5.5);
    expect(moneyValue('5.')).toBe(5);
    expect(moneyValue('10')).toBe(10);
    expect(Number.isNaN(moneyValue(''))).toBe(true);
    expect(Number.isNaN(moneyValue('.'))).toBe(true);
  });
  it('is what the allowance sheet uses', () => {
    const kids = read('app', '(tabs)', 'kids.tsx');
    expect(kids).toContain('const amount = moneyValue(alwAmount);');
    expect(kids).toContain('onChangeText={(v) => setAlwAmount(cleanMoney(v))} keyboardType="decimal-pad"');
    expect(kids).not.toContain('parseInt(alwAmount');
  });
});

describe('kid mode ends only when the session is gone', () => {
  it('leaves on a 401 and stays on anything else', () => {
    expect(shouldLeaveKidMode({ status: 401 })).toBe(true);
    expect(shouldLeaveKidMode({ status: 500 })).toBe(false);
    expect(shouldLeaveKidMode({ status: 403 })).toBe(false);
    expect(shouldLeaveKidMode(new TypeError('Network request failed'))).toBe(false);
    expect(shouldLeaveKidMode(null)).toBe(false);
  });
  it('the kid screen asks before leaving, and offers a retry otherwise', () => {
    const kid = read('app', 'kid.tsx');
    expect(kid).toContain('if (shouldLeaveKidMode(e)) {');
    expect(kid).toContain('setLoadFailed(true);');
    expect(kid).toContain('testID="kid-load-retry"');
  });
  it('says so in every language', () => {
    (Object.keys(TRANSLATIONS) as (keyof typeof TRANSLATIONS)[]).forEach((lang) => {
      expect((TRANSLATIONS[lang] as Record<string, string>).kid_couldnt_load || '').not.toBe('');
    });
  });
});

describe('the medicine’s remove button is translated', () => {
  it('uses a key that exists', () => {
    expect(read('app', 'member.tsx')).not.toContain("t('remove')");
  });
});
