/**
 * What changed, in the words of someone who uses the app.
 *
 * Keyed by the store version it belongs to, so a release announces itself once
 * and only to people who were already on an older one. The values are i18n
 * keys rather than sentences, because a family reading the app in French
 * should read this in French too.
 *
 * The rule for writing these: name the thing that changed and the tab it lives
 * on. "Fixed a race in the offline queue" is true and useless to a parent;
 * "Ticking something off with no signal no longer goes missing" is the same
 * fix, said usefully. Three bullets at most — a longer list gets dismissed
 * unread, which costs more than saying less.
 *
 * A version with no entry here simply shows nothing.
 */
export const WHATS_NEW: Record<string, string[]> = {
  // An App Store build made for new screenshots: nothing native changed. It
  // says what arrived over the air since 1.3.0 and was never announced.
  '1.3.1': [
    'wn_131_family',
    'wn_131_calendar',
    'wn_131_kitchen',
  ],
  // The 2026-11 store build. Its own changes are invisible, so it says what
  // arrived over the air since 1.2.2 and was never announced. "Recently
  // deleted" has its own notice (PolicyNotice).
  '1.3.0': [
    'wn_130_scan',
    'wn_130_health',
    'wn_130_digest',
  ],
  // 1.2.1's notes never showed: the dated release outranked them (see
  // announcement). Invitation links opening the app is still news to most.
  '1.2.2': [
    'wn_121_invites',
    'wn_122_meals',
  ],
  // The store version that opens invitation links in the app itself.
  '1.2.1': [
    'wn_121_invites',
    'wn_aisles',
  ],
  '1.2.0': [
    'wn_120_scan',
    'wn_120_speed',
    'wn_120_health',
  ],
  '1.1.0': [
    'wn_110_look',
    'wn_110_nav',
    'wn_110_household',
  ],
  '1.0.3': [
    'wn_103_updates',
    'wn_103_calendar',
    'wn_103_kids',
  ],
  '1.0.2': [
    'wn_102_calendar',
    'wn_102_kids',
    'wn_102_recipes',
  ],
};

/**
 * Releases that ship over the air, announced by date.
 *
 * WHATS_NEW is keyed by the store version, which an over-the-air update does
 * not change — so everything shipped between store builds (most of what
 * ships) arrived in silence. A release here is announced once to anyone who
 * had the app before it, exactly like a store version: a first run records it
 * without announcing it.
 *
 * To announce a release: add its notes here and set CURRENT_RELEASE to its
 * date. Same rules as above — three bullets at most, i18n keys, the tab to
 * look on. Set it to '' to fall back to announcing store versions only.
 */
export const RELEASE_NOTES: Record<string, string[]> = {
  // Aisles, and the lower prices again: a family that has not opened the app
  // since yesterday would otherwise never hear about them.
  '2026-10-01': [
    'wn_aisles',
    'wn_prices',
  ],
  '2026-09-30': [
    'wn_prices',
    'wn_camera',
  ],
  // The new look and Duo ship in the same update. Three lines at most, so the
  // share-link fix gives its place to Duo. wn_duo is left out on an iPhone
  // until the App Store sells Duo (see UpdateNotice).
  '2026-09-28': [
    'wn_2609_look',
    'wn_duo',
    'wn_2609_feedback',
  ],
};

export const CURRENT_RELEASE = '2026-10-01';

/**
 * The day a store version reached the stores.
 *
 * It decides which is the news: the store version's own notes, or a dated
 * release. A dated release LATER than the store version supersedes its notes;
 * one from before it does not come back. Add the date with the notes when a
 * store build ships. A version with no date here keeps the older behaviour
 * (its notes first, dated ones in whatever room is left).
 */
export const STORE_RELEASED: Record<string, string> = {
  // Google Play at 100%; the App Store followed within the week.
  '1.3.0': '2026-11-14',
  // The day the build was made, App Store only. Set the real date when it is
  // live, before this merges.
  '1.3.1': '2026-12-05',
};

/** What the banner announces: the current release if one is set, else the store version. */
export function announcement(
  version: string,
  // The release in force. Only the tests pass another one, to see what the
  // next dated release will do before it is written.
  release: string = CURRENT_RELEASE,
): { key: string; items: string[]; byDate: boolean } {
  const dated = release ? RELEASE_NOTES[release] || [] : [];
  const own = WHATS_NEW[version] || [];
  // The NEWEST store version announces its own notes too. A dated release used
  // to outrank them completely, so 1.2.1's "invitation links open the app"
  // never reached anybody. Older store versions keep the dated notes only:
  // their store notes were announced (or skipped) long ago.
  if (own.length && version === newestStoreVersion()) {
    // 1.3.0 has three notes of its own, which is all the banner holds: a
    // dated release set after it found no room, the key stayed "1.3.0", and
    // somebody who had dismissed the 1.3.0 notes was never told anything
    // again. Dates compare as text (YYYY-MM-DD).
    const released = STORE_RELEASED[version];
    if (released && dated.length && release > released) {
      return { key: release, items: dated, byDate: true };
    }
    const items = Array.from(new Set([...own, ...dated])).slice(0, 3);
    // The key names the dated release only if one of its notes made the list:
    // otherwise somebody who never saw those notes would be recorded as
    // having seen them.
    const datedShown = dated.some((k) => items.includes(k));
    return { key: datedShown ? `${version}+${release}` : version, items, byDate: false };
  }
  if (dated.length) {
    return { key: release, items: dated, byDate: true };
  }
  return { key: version, items: own, byDate: false };
}

function versionParts(v: string): number[] {
  return v.split('.').map((n) => parseInt(n, 10) || 0);
}

/** The highest version WHATS_NEW has notes for. */
export function newestStoreVersion(): string {
  return Object.keys(WHATS_NEW).sort((a, b) => {
    const x = versionParts(a), y = versionParts(b);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
    }
    return 0;
  }).pop() || '';
}

