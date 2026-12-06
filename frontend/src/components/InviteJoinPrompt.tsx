import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Modal, Platform, StyleSheet, Text, View } from 'react-native';
import * as Linking from 'expo-linking';
import { UserPlus } from 'lucide-react-native';
import { useStore } from '../store';
import { api } from '../api';
import type { HandoverCandidate, InvitedHousehold } from '../api';
import { extractInviteToken, readStoredInvite, rememberInvite, clearStoredInvite } from '../invite';
import { logger } from '../logger';
import { PressScale } from './PressScale';
import { InvitePreview } from './InvitePreview';

/**
 * Signed-in invite acceptance. Invite links open the app directly for users
 * who already have a session, and those users never pass through the sign-in
 * screen where invite tokens are otherwise consumed — without this prompt the
 * link would silently do nothing for them.
 */
export function InviteJoinPrompt() {
  const { user, t, theme, refreshUser, refreshSubscription } = useStore();
  const c = theme.colors;
  const [token, setToken] = useState<string | null>(null);
  // Which account the card was found for. Signing out (or in as somebody
  // else) must not leave the last account's invitation on screen.
  const [tokenOwner, setTokenOwner] = useState<string | null>(null);
  const [inviterName, setInviterName] = useState('');
  const [relationship, setRelationship] = useState('');
  // What this invitation put aside, and how big the household is. Asking
  // somebody to join without telling them what they are joining is the ask
  // that left 90 of 92 households with a single adult.
  const [handover, setHandover] = useState<HandoverCandidate | null>(null);
  const [household, setHousehold] = useState<InvitedHousehold | null>(null);
  const [busy, setBusy] = useState(false);
  const [joined, setJoined] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The invitation no longer stands (used, withdrawn, expired): there is
  // nothing left to retry, so the join button goes and only "Not now" stays.
  const [gone, setGone] = useState(false);
  // Which confirmation state the last look at the server was made in. An
  // unconfirmed account is told of nothing, so the look is repeated the moment
  // the address is confirmed.
  const checkedAs = useRef<string | null>(null);
  const confirmed = user?.email_confirmed !== false;
  const userId = user?.user_id ?? null;

  // A new invitation starts clean: "gone", an old error or a half-finished
  // join from the previous card must not stick to it.
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showInvite = (next: string) => {
    // The previous card's "joined, closing" timer must not close this one.
    if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null; }
    setGone(false); setError(null); setJoined(false); setBusy(false);
    setToken(next);
  };

  useEffect(() => {
    // Keyed on the account too: signing out and in as somebody else must
    // look again, not keep the previous account's answer.
    const key = userId ? `${userId}:${confirmed}` : null;
    if (!key) {
      // Signed out: the card goes, and the next sign-in (even the same
      // account) looks afresh, so a joined or withdrawn invite never comes
      // back with no timer left to close it.
      if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null; }
      setToken(null); setTokenOwner(null);
      setGone(false); setError(null); setJoined(false); setBusy(false);
      checkedAs.current = null;
      return;
    }
    if (checkedAs.current === key) return;
    checkedAs.current = key;
    let cancelled = false;

    // Links are best-effort — they get buried in junk folders and lose their
    // token across browser contexts. Signing in is enough: when no link token
    // is at hand, ask the server whether an invite is waiting for this email.
    const askServer = async () => {
      try {
        const waiting = await api.invitesForMe();
        const first = waiting?.[0];
        if (first?.token && !cancelled) {
          setInviterName(first.inviter_name);
          setRelationship(first.relationship || '');
          setTokenOwner(userId); showInvite(first.token);
          // invitesForMe answers who and what role, not what is waiting. One
          // more lookup so this card reads the same whichever route found the
          // invitation — and it is best effort, because failing it would turn
          // a join that works into a join that never appears.
          try {
            const full = await api.getInvite(first.token);
            if (!cancelled) {
              setHandover(full.handover || null);
              setHousehold(full.household || null);
            }
          } catch (e: any) {
            logger.warn('invite detail lookup failed', e?.message || e);
          }
        }
      } catch (e: any) {
        logger.warn('invites-for-me lookup failed', e?.message || e);
      }
    };

    const consider = async (candidate: string | null) => {
      if (cancelled) return;
      if (!candidate) {
        await askServer();
        return;
      }
      try {
        const info = await api.getInvite(candidate);
        if (info.status === 'accepted') {
          await clearStoredInvite();
          return;
        }
        if (!cancelled) {
          setInviterName(info.inviter_name);
          setRelationship(info.relationship || '');
          setHandover(info.handover || null);
          setHousehold(info.household || null);
          setTokenOwner(userId); showInvite(candidate);
        }
      } catch (e: any) {
        logger.warn('pending invite lookup failed', e?.message || e);
        await clearStoredInvite();
        await askServer();
      }
    };

    // A link beats storage, and is written to storage on the way past — this
    // prompt can be dismissed, and the app can be killed, before anyone taps
    // Join. Native reads the same store as web now; it used to read nothing.
    const arrive = async (fromLink: string | null) => {
      if (fromLink) {
        await rememberInvite(fromLink);
        await consider(fromLink);
        return;
      }
      await consider(await readStoredInvite());
    };

    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      arrive(extractInviteToken(window.location.href));
      return;
    }

    Linking.getInitialURL().then((url) => arrive(extractInviteToken(url)));
    const subscription = Linking.addEventListener('url', ({ url }) => {
      const fromLink = extractInviteToken(url);
      if (fromLink) arrive(fromLink);
    });
    return () => {
      cancelled = true;
      subscription.remove();
    };
  }, [userId, confirmed]);

  const dismiss = () => {
    clearStoredInvite();
    setToken(null);
  };

  const succeed = async () => {
    await clearStoredInvite();
    setJoined(true);
    await refreshUser().catch(() => undefined);
    refreshSubscription();
    // Longer than it was: the card now names what moved, and 1.8 seconds is
    // not enough to read it. Four seconds is still a confirmation rather than
    // something to dismiss.
    closeTimer.current = setTimeout(() => { closeTimer.current = null; setToken(null); }, 4000);
  };

  // A 200 alone is not a join: if a fallback lands on a server that ignores
  // its redeem marker, the discovery URL answers with the plain invite list.
  // Only an explicit join response counts.
  const confirmJoined = (res: { ok?: boolean; user?: unknown } | unknown) => {
    if (!res || (res as { ok?: boolean }).ok !== true) {
      throw new Error('unexpected response shape from join');
    }
  };

  /**
   * Three ways to say yes, tried in the order most likely to survive the
   * device in front of us.
   *
   * The discovery URL goes FIRST, which is the opposite of how this started.
   * It is not a fallback: this card is on screen only because GET
   * /family/updates just succeeded, so that exact URL and method are the one
   * request shape we have proof passes on this phone — and the token rides a
   * header, which content-blocker rules cannot see. The bland POST and its
   * GET twin follow for the invite-link path, where no discovery call
   * preceded us.
   *
   * Order matters more than it looks. Every attempt carries three retries
   * with backoff, so each dead route costs about 7s when the device refuses
   * fast ("Load failed") and about two minutes when it swallows the request
   * silently and each try has to time out. Leading with routes this phone
   * cannot use bought nothing but that wait — and a wait with no feedback is
   * how someone decides the app is broken.
   */
  const ROUTES: { name: string; call: (token: string) => Promise<unknown> }[] = [
    { name: 'discovery', call: api.acceptInviteViaDiscovery },
    { name: 'membership-post', call: api.acceptInvite },
    { name: 'membership-get', call: api.acceptInviteViaGet },
  ];

  const accept = async () => {
    if (!token || busy) return;
    setBusy(true);
    setError(null);
    // This tap is the yes the inviter's "Add now" waits for. Sent over the
    // read request that found the invitation, which gets through on a phone
    // that blocks writes, so the inviter can finish the join if every route
    // below fails. Best effort, and never awaited for long.
    api.invitesForMe(token).catch(() => undefined);

    let raw = '';
    for (const route of ROUTES) {
      try {
        confirmJoined(await route.call(token));
        logger.info('invite accepted via', route.name);
        await succeed();
        return;
      } catch (e: any) {
        raw = String(e?.message || '');
        logger.warn(`invite accept failed via ${route.name}`, raw || e);
        // An invite this user already accepted is a success, not a failure —
        // the family switch happened on the first tap.
        if (raw.startsWith('409')) {
          await succeed();
          return;
        }
        // A real HTTP answer (4xx/5xx) is a verdict, not a blocked pipe.
        // Only a network-layer death — no status at all — is worth trying a
        // different request shape for.
        if (/^\d{3}:/.test(raw)) break;
      }
    }

    // Anything else stays on screen with a retry: a silent close reads as
    // "nothing happened" and hides the actual problem.
    setBusy(false);
    const status = /^\d{3}:/.test(raw) ? Number(raw.slice(0, 3)) : 0;
    if (status === 404 || status === 410) {
      // Unknown or expired: a retry can never succeed, so say so in the
      // person's own language and forget the token.
      await clearStoredInvite();
      setGone(true);
      setError(t('invite_join_gone'));
      return;
    }
    // A real answer gets a translated sentence; the server's English detail
    // stays in the log. No answer at all means the request never got a
    // readable reply — keep the raw reason visible ("Load failed",
    // "aborted"...) so a user screenshot pinpoints network vs timeout vs
    // server without a debug session.
    const reason = status ? '' : raw.replace(/[{}"\\]/g, '').trim().slice(0, 90);
    setError(`${t('invite_join_error')}${reason ? ` (${reason})` : ''}`);
  };

  if (!token || !userId || tokenOwner !== userId) return null;

  return (
    <Modal visible transparent animationType="fade" onRequestClose={dismiss}>
      <View style={styles.backdrop}>
        <View style={[styles.card, { backgroundColor: c.card, borderColor: c.cardBorder, shadowColor: c.shadow }]}>
          <View style={[styles.iconBubble, { backgroundColor: c.accentSoft }]}>
            <UserPlus color={c.accent} size={22} />
          </View>
          {joined ? (
            <>
              <Text style={[styles.title, { color: c.text }]}>{relationship ? t('invite_joined_role').split('{role}').join(relationship) : t('invite_joined_ok')}</Text>
              {/* The arrival. Something has already moved — that is the whole
                  point of the handover, and saying so is what separates this
                  from landing in an empty app. */}
              <View style={styles.previewWrap}>
                <InvitePreview inviterName={inviterName} handover={handover} collected />
              </View>
            </>
          ) : (
            <>
              <Text style={[styles.title, { color: c.text }]}>{t('invite_join_title')}</Text>
              <Text style={[styles.question, { color: c.text }]}>
                {(relationship ? t('invite_join_q_role').split('{role}').join(relationship) : t('invite_join_q')).split('{name}').join(inviterName)}
              </Text>
              <View style={styles.previewWrap}>
                <InvitePreview inviterName={inviterName} handover={handover} household={household} />
              </View>
              <Text style={[styles.note, { color: c.textSoft }]}>{t('invite_join_note')}</Text>
              {error ? (
                <Text style={[styles.note, { color: c.danger, marginTop: 10 }]}>{error}</Text>
              ) : null}
              {gone ? null : (
              <PressScale
                testID="invite-join-accept"
                onPress={accept}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel={t('invite_join_cta')}
                style={[styles.primaryBtn, { backgroundColor: c.accent, opacity: busy ? 0.7 : 1 }]}
              >
                {busy ? (
                  <View style={styles.busyRow}>
                    <ActivityIndicator color={c.primaryText} size="small" />
                    <Text style={[styles.primaryBtnText, { color: c.primaryText }]}>{t('invite_joining')}</Text>
                  </View>
                ) : (
                  <Text style={[styles.primaryBtnText, { color: c.primaryText }]}>
                    {error ? t('invite_join_retry') : t('invite_join_cta')}
                  </Text>
                )}
              </PressScale>
              )}
              <PressScale
                testID="invite-join-later"
                onPress={dismiss}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel={t('invite_join_later')}
                style={styles.ghostBtn}
              >
                <Text style={[styles.ghostBtnText, { color: c.textSoft }]}>{t('invite_join_later')}</Text>
              </PressScale>
            </>
          )}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  previewWrap: { width: '100%', marginTop: 12 },
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(8,9,16,0.55)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  card: {
    width: '100%',
    maxWidth: 380,
    borderRadius: 24,
    borderWidth: 1,
    padding: 24,
    alignItems: 'center',
    shadowOpacity: 0.25,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 10 },
    elevation: 8,
  },
  iconBubble: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 14,
  },
  title: {
    fontFamily: 'Figtree_800ExtraBold',
    fontSize: 17,
    textAlign: 'center',
  },
  question: {
    fontFamily: 'Figtree_700Bold',
    fontSize: 15,
    textAlign: 'center',
    marginTop: 10,
  },
  note: {
    fontFamily: 'Figtree_500Medium',
    fontSize: 13,
    lineHeight: 18,
    textAlign: 'center',
    marginTop: 8,
  },
  primaryBtn: {
    marginTop: 18,
    borderRadius: 16,
    paddingVertical: 13,
    paddingHorizontal: 24,
    alignSelf: 'stretch',
    alignItems: 'center',
  },
  busyRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  primaryBtnText: {
    fontFamily: 'Figtree_800ExtraBold',
    fontSize: 15,
  },
  ghostBtn: {
    marginTop: 10,
    paddingVertical: 8,
    paddingHorizontal: 16,
  },
  ghostBtnText: {
    fontFamily: 'Figtree_600SemiBold',
    fontSize: 13,
  },
});
