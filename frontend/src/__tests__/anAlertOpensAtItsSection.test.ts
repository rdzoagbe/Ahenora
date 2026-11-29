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
    expect(src).toMatch(/setTimeout\(stopFollowing, FOLLOW_MS\)/);
  });
});
