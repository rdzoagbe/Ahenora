/**
 * Small points left after the review of 2026-12-06. Each check reads the source
 * the way the app is built, so a regression to the old shape fails here.
 */
import * as fs from 'fs';
import * as path from 'path';

const root = path.join(__dirname, '..', '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');
const between = (src: string, start: string, end: string) => {
  const i = src.indexOf(start);
  expect(i).toBeGreaterThanOrEqual(0);
  const j = src.indexOf(end, i + start.length);
  expect(j).toBeGreaterThan(i);
  return src.slice(i, j);
};

describe('signing out leaves no invitation behind', () => {
  const store = read('src/store.tsx');

  it('forgets a pending invite link on sign-out and on account deletion', () => {
    expect(store).toMatch(/import \{ clearStoredInvite \} from '\.\/invite'/);
    const logout = between(store, 'const logout = useCallback', 'const deleteAccount = useCallback');
    expect(logout).toMatch(/await clearStoredInvite\(\)/);
    const del = between(store, 'const deleteAccount = useCallback', 'const refreshUnreadChats');
    expect(del).toMatch(/await clearStoredInvite\(\)/);
  });

  it('drops the join card the moment nobody is signed in', () => {
    const src = read('src/components/InviteJoinPrompt.tsx');
    expect(src).toMatch(/if \(!key\) \{[\s\S]{0,600}checkedAs\.current = null;/);
    // Even the same account signing back in must not find a joined or
    // withdrawn card still up, with no timer left to close it.
    expect(src).toMatch(/if \(!key\) \{[\s\S]{0,600}setToken\(null\); setTokenOwner\(null\);/);
    // The card belongs to the account it was found for, and only that one.
    expect(src.match(/setTokenOwner\(userId\); showInvite\(/g)?.length).toBe(2);
    expect(src).toMatch(/if \(!token \|\| !userId \|\| tokenOwner !== userId\) return null;/);
  });
});

describe('kid mode does not ask for the parents’ chat list', () => {
  it('skips the unread-chat call while a child holds the phone', () => {
    const store = read('src/store.tsx');
    const fn = between(store, 'const refreshUnreadChats = useCallback', '}, []);');
    expect(fn).toMatch(/kidMode\.isActive\(\)/);
    expect(fn).toMatch(/if \(inKidMode\) return;/);
    expect(fn.indexOf('kidMode.isActive()')).toBeLessThan(fn.indexOf('api.chatThreads()'));
  });
});

describe('the Stars tile answers with fresh numbers', () => {
  const api = read('src/api.ts');

  it('forgets the cached member list when an approval pays stars or a reward is handed over', () => {
    const approve = between(api, 'resolveTeenApproval:', 'teenMe:');
    expect(approve).toMatch(/cache\.invalidate\('familyMembers'\)/);
    const fulfil = between(api, 'fulfilRedemption:', 'cancelRedemption:');
    expect(fulfil).toMatch(/cache\.invalidate\('familyMembers'\)/);
  });

  it('pull-to-refresh on Home drops the cached member list before loading', () => {
    const feed = read('app/(tabs)/feed.tsx');
    const refresh = between(feed, 'const handleRefresh = useCallback', '}, [load, showToast, t]);');
    expect(refresh.indexOf("cache.invalidate('familyMembers')")).toBeGreaterThanOrEqual(0);
    expect(refresh.indexOf("cache.invalidate('familyMembers')")).toBeLessThan(refresh.indexOf('await load()'));
  });
});

describe('helpers swipe only between the tabs they have', () => {
  it('leaves the Vault out of a helper’s swipe order', () => {
    const src = read('src/hooks/useSwipeTabs.ts');
    expect(src).toMatch(/HELPER_TAB_ORDER = TAB_ORDER\.filter\(\(tab\) => tab !== '\/vault'\)/);
    expect(src).toMatch(/user\?\.is_helper \? HELPER_TAB_ORDER : TAB_ORDER/);
    // Navigation and bounds read the chosen order, never the full list.
    const body = src.slice(src.indexOf('export function useSwipeTabs'));
    expect(body).not.toMatch(/TAB_ORDER\[|TAB_ORDER\.length|TAB_ORDER\.findIndex/);
  });
});

describe('retrying setup does not add everything twice', () => {
  it('seeds once and lets Retry repeat only the final save', () => {
    const src = read('app/onboarding.tsx');
    const fn = between(src, 'const finish = async () => {', 'const skip = async');
    expect(fn).toMatch(/if \(!seeded\.current\) \{/);
    expect(fn).toMatch(/seeded\.current = \{ madeKids, kidFailed, inviteFailed, email \};/);
    // Every seeding call sits inside the once-only block.
    const once = between(fn, 'if (!seeded.current) {', 'seeded.current = {');
    for (const call of ['api.createFamilyMember', 'api.createChore', 'api.createCard', 'api.bulkAddShopping', 'api.setCustody', 'api.invite(']) {
      expect(once).toContain(call);
      expect(fn.split(call).length - 1).toBe(1);
    }
    expect(fn.indexOf('api.completeOnboarding()')).toBeGreaterThan(fn.indexOf('seeded.current = {'));
  });
});

describe('the admin Usage page lets go on time', () => {
  const src = read('app/metrics.tsx');

  it('never waits past the 30s cap', () => {
    expect(src).toMatch(/Math\.min\(FOLLOW_MS, Math\.max\(0, FOLLOW_MAX_MS - \(Date\.now\(\) - started\)\)\)/);
    expect(src).toMatch(/followStop\.current = setTimeout\(quiet, nextWait\(\)\);/);
    expect(src).not.toMatch(/setTimeout\(quiet, FOLLOW_MS\)/);
  });

  it('stops its timer when it lets go', () => {
    const stop = between(src, 'const stopFollowing = useCallback', '}, []);');
    expect(stop).toMatch(/clearTimeout\(followStop\.current\)/);
    expect(src).toMatch(/const quiet = \(\) => \{\s*if \(!following\.current\) return;/);
  });

  it('hears keyboard scrolling on the web even with nothing focused', () => {
    expect(src).toMatch(/window\.addEventListener\('keydown', stopFollowing, true\)/);
    expect(src).toMatch(/window\.removeEventListener\('keydown', stopFollowing, true\)/);
  });
});
