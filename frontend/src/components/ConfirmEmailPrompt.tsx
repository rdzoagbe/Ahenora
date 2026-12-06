import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Modal, StyleSheet, Text, TextInput, View } from 'react-native';
import { MailCheck } from 'lucide-react-native';
import { useStore } from '../store';
import { api } from '../api';
import { logger } from '../logger';
import { PressScale } from './PressScale';

/**
 * Asks a signed-in account to prove it owns the address it signed up with.
 *
 * Anyone can type anyone's address into a sign-up form, so until the code
 * mailed to that inbox is entered the server holds back invitations addressed
 * to it. This card is how a person gets them (and how a squatted address stops
 * being squatted). Dismissable: nothing else in the app waits on it, and it
 * comes back the next time the app opens.
 *
 * `email_confirmed` is only ever `false` from a server that knows the field,
 * so an older server (undefined) never shows this.
 */
export function ConfirmEmailPrompt() {
  const { user, t, theme, refreshUser } = useStore();
  const c = theme.colors;
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  const [hidden, setHidden] = useState(false);
  // An account that predates the sign-up code was never mailed one, and the
  // card says one is on its way. Send it the first time the card appears in
  // this session; a new sign-up already has its code (sent by the server when
  // the account was made), so it is left alone.
  const autoSent = useRef(false);
  const needsCode = !!user && user.email_confirmed === false && !user.is_teen;
  const memberSince = user?.member_since ? Date.parse(user.member_since) : NaN;
  const predatesTheCode = Number.isFinite(memberSince) && Date.now() - memberSince > 2 * 60 * 60 * 1000;
  // The card is mounted for the life of the app, not per account: someone who
  // put it off and signed out must not leave the next account without it.
  const accountId = user?.user_id;
  useEffect(() => {
    setHidden(false);
    setCode('');
    setNote(null);
    autoSent.current = false;
  }, [accountId]);
  useEffect(() => {
    if (!needsCode || !predatesTheCode || autoSent.current) return;
    autoSent.current = true;
    api.sendEmailCode(true).catch((e: any) => logger.warn('email code auto-send failed', String(e?.message || e)));
  }, [needsCode, predatesTheCode]);

  if (!user || user.email_confirmed !== false || hidden) return null;
  // A restricted teen account is added by a parent, never by an emailed
  // invitation, so there is nothing here for it to unlock.
  if (user.is_teen) return null;

  const submit = async () => {
    const trimmed = code.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setNote(null);
    try {
      await api.confirmEmailCode(trimmed);
    } catch (e: any) {
      logger.warn('email confirmation failed', String(e?.message || e));
      setNote({ text: t('confirm_email_wrong'), bad: true });
      setBusy(false);
      return;
    }
    // The address IS confirmed from here on. Refreshing the user flips
    // `email_confirmed`, which closes this card and lets the invitation prompt
    // look again; if that read fails the next app open does it, and it must
    // not be reported as a wrong code.
    try {
      await refreshUser();
    } catch (e: any) {
      logger.warn('refresh after email confirmation failed', String(e?.message || e));
      setHidden(true);
    } finally {
      setBusy(false);
    }
  };

  const resend = async () => {
    if (busy) return;
    setBusy(true);
    setNote(null);
    try {
      const res = await api.sendEmailCode();
      // `email_configured` false means the server cannot send mail at all:
      // saying "a new code is on its way" would leave a person waiting for
      // something that is never coming.
      setNote(res?.sent === false || res?.email_configured === false
        ? { text: t('confirm_email_send_failed'), bad: true }
        : { text: t('confirm_email_sent'), bad: false });
    } catch (e: any) {
      logger.warn('email code resend failed', String(e?.message || e));
      setNote({ text: t('confirm_email_send_failed'), bad: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal visible transparent animationType="fade" onRequestClose={() => setHidden(true)}>
      <View style={styles.backdrop}>
        <View style={[styles.card, { backgroundColor: c.card, borderColor: c.cardBorder, shadowColor: c.shadow }]}>
          <View style={[styles.iconBubble, { backgroundColor: c.accentSoft }]}>
            <MailCheck color={c.accent} size={22} />
          </View>
          <Text style={[styles.title, { color: c.text }]}>{t('confirm_email_title')}</Text>
          <Text style={[styles.body, { color: c.textSoft }]}>
            {t('confirm_email_body').split('{email}').join(user.email)}
          </Text>
          <TextInput
            testID="confirm-email-code"
            value={code}
            onChangeText={(v) => setCode(v.replace(/\D/g, '').slice(0, 6))}
            placeholder={t('confirm_email_code')}
            placeholderTextColor={c.textSoft}
            keyboardType="number-pad"
            autoComplete="one-time-code"
            textContentType="oneTimeCode"
            maxLength={6}
            accessibilityLabel={t('confirm_email_code')}
            style={[styles.input, { color: c.text, borderColor: c.cardBorder, backgroundColor: c.bg }]}
          />
          {note ? (
            <Text style={[styles.note, { color: note.bad ? c.danger : c.textSoft }]}>{note.text}</Text>
          ) : null}
          <PressScale
            testID="confirm-email-submit"
            onPress={submit}
            disabled={busy || code.trim().length < 6}
            accessibilityRole="button"
            accessibilityLabel={t('confirm_email_cta')}
            style={[styles.primaryBtn, { backgroundColor: c.accent, opacity: busy || code.trim().length < 6 ? 0.6 : 1 }]}
          >
            {busy ? (
              <ActivityIndicator color={c.primaryText} size="small" />
            ) : (
              <Text style={[styles.primaryBtnText, { color: c.primaryText }]}>{t('confirm_email_cta')}</Text>
            )}
          </PressScale>
          <PressScale
            testID="confirm-email-resend"
            onPress={resend}
            disabled={busy}
            accessibilityRole="button"
            accessibilityLabel={t('confirm_email_resend')}
            style={styles.ghostBtn}
          >
            <Text style={[styles.ghostBtnText, { color: c.accent }]}>{t('confirm_email_resend')}</Text>
          </PressScale>
          <PressScale
            testID="confirm-email-later"
            onPress={() => setHidden(true)}
            disabled={busy}
            accessibilityRole="button"
            accessibilityLabel={t('confirm_email_later')}
            style={styles.ghostBtn}
          >
            <Text style={[styles.ghostBtnText, { color: c.textSoft }]}>{t('confirm_email_later')}</Text>
          </PressScale>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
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
  title: { fontFamily: 'Figtree_800ExtraBold', fontSize: 17, textAlign: 'center' },
  body: {
    fontFamily: 'Figtree_500Medium',
    fontSize: 13,
    lineHeight: 18,
    textAlign: 'center',
    marginTop: 8,
  },
  input: {
    alignSelf: 'stretch',
    marginTop: 16,
    borderWidth: 1,
    borderRadius: 14,
    paddingVertical: 12,
    paddingHorizontal: 16,
    fontFamily: 'Figtree_800ExtraBold',
    fontSize: 22,
    letterSpacing: 8,
    textAlign: 'center',
  },
  note: {
    fontFamily: 'Figtree_500Medium',
    fontSize: 13,
    lineHeight: 18,
    textAlign: 'center',
    marginTop: 10,
  },
  primaryBtn: {
    marginTop: 16,
    borderRadius: 16,
    paddingVertical: 13,
    paddingHorizontal: 24,
    alignSelf: 'stretch',
    alignItems: 'center',
  },
  primaryBtnText: { fontFamily: 'Figtree_800ExtraBold', fontSize: 15 },
  ghostBtn: { marginTop: 8, paddingVertical: 8, paddingHorizontal: 16 },
  ghostBtnText: { fontFamily: 'Figtree_600SemiBold', fontSize: 13 },
});
