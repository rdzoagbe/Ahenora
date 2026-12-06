/**
 * Full review, 2026-12-06: the inviter's "Add now" could pull an account in as
 * soon as the invitation card had merely been SHOWN in the invited person's
 * app. Now only their tap on Join tells the server they said yes.
 *
 * Also from that review: a card for a new invitation kept the "gone" or error
 * state of the previous one, and signing in as somebody else did not look
 * again for that account's invitations.
 */
import fs from 'fs';
import path from 'path';

const prompt = fs.readFileSync(
  path.join(__dirname, '..', 'components', 'InviteJoinPrompt.tsx'), 'utf8');

describe('the invited person’s own yes', () => {
  it('is sent when they tap Join, not when the card is shown', () => {
    const accept = prompt.slice(prompt.indexOf('const accept = async'));
    expect(accept).toMatch(/api\.invitesForMe\(token\)\.catch/);
    const discovery = prompt.slice(prompt.indexOf('const askServer'), prompt.indexOf('const consider'));
    expect(discovery).not.toMatch(/invitesForMe\(first\.token\)/);
  });

  it('starts each new invitation with a clean card', () => {
    expect(prompt).toMatch(/const showInvite = \(next: string\) => \{[\s\S]{0,200}setGone\(false\); setError\(null\); setJoined\(false\); setBusy\(false\);\s*setToken\(next\);/);
    // A "joined, closing" timer from the previous card is cancelled.
    expect(prompt).toMatch(/const showInvite[\s\S]{0,200}clearTimeout\(closeTimer\.current\)/);
    expect(prompt).toContain('showInvite(first.token);');
    expect(prompt).toContain('showInvite(candidate);');
  });

  it('looks again when a different account signs in', () => {
    expect(prompt).toMatch(/\[userId, confirmed\]/);
  });
});
