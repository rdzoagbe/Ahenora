/**
 * "A household cancelled" opens the admin page at Billing, not at the top.
 *
 * Reported 2026-11-29: the tap opened the page and Billing was nowhere on it.
 * The page jumped once, on the section's first layout, while the dozen
 * reports above it were still empty; every report that then arrived pushed
 * the section further below the screen (4,560 px in the browser check).
 *
 * The behaviour is measured in a browser by scripts/e2e_billing_screen.py.
 * This holds the shape that makes it work, so a tidy-up cannot quietly put
 * the one-shot jump back.
 */
import fs from 'fs';
import path from 'path';

const src = fs.readFileSync(path.join(__dirname, '../../app/metrics.tsx'), 'utf8');

describe('an alert opens the admin page at its section', () => {
  it('follows the section while the page above it grows', () => {
    expect(src).toMatch(/onContentSizeChange=\{follow\}/);
  });

  it('measures where the section is instead of remembering a first layout', () => {
    expect(src).toMatch(/measureInWindow/);
    expect(src).not.toMatch(/jumpedBilling/);
  });

  it('both sections a notification can ask for are followed', () => {
    expect(src).toMatch(/ref=\{billingRef\}/);
    expect(src).toMatch(/ref=\{supportRef\}/);
  });

  it('lets go the moment the reader touches the page, and after a while anyway', () => {
    expect(src).toMatch(/onScrollBeginDrag=\{stopFollowing\}/);
    expect(src).toMatch(/onTouchStart=\{stopFollowing\}/);
    expect(src).toMatch(/stopFollowing\(\);\s*\}\s*\};\s*followStop\.current = setTimeout\(quiet, nextWait\(\)\)/);
  });

  it('counts the quiet spell from the last time the page grew, up to a cap', () => {
    // A window counted from the first layout let go while a slow report was
    // still on its way, and Billing ended up below the screen (2026-12-06).
    expect(src).toMatch(/if \(followStop\.current\) clearTimeout\(followStop\.current\);/);
    expect(src).toMatch(/followStop\.current = setTimeout\(quiet, nextWait\(\)\)/);
    expect(src).toMatch(/now - followStart\.current > FOLLOW_MAX_MS/);
    expect(src).not.toMatch(/if \(!followStop\.current\) followStop\.current = setTimeout/);
  });

  it('keeps following while a report is still on its way', () => {
    expect(src).toMatch(/pendingLoads\.current > 0 && Date\.now\(\) - started < FOLLOW_MAX_MS/);
    // Every request the page makes is counted, not just some of them.
    const load = src.slice(src.indexOf('const load = useCallback'), src.indexOf('useFocusEffect('));
    expect(load).not.toMatch(/[^(]api\.get\w+\([^)]*\)\.then/);
    expect(load).toMatch(/await track\(api\.getMetricsSummary/);
  });

  it('on the web, a key, a click or a pointer also lets go', () => {
    expect(src).toMatch(/onKeyDown: stopFollowing, onMouseDown: stopFollowing, onPointerDown: stopFollowing/);
  });

  it('only the newest measurement moves the page', () => {
    expect(src).toMatch(/const seq = \+\+followSeq\.current;/);
    expect(src).toMatch(/if \(following\.current && seq === followSeq\.current\)/);
  });
});
