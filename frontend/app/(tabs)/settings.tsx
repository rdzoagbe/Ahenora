import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Alert, Image, Linking, Platform, Share, StyleSheet, Text, TextInput, View } from 'react-native';
import Constants from 'expo-constants';
import * as Updates from 'expo-updates';
import { useFocusEffect, useRouter } from 'expo-router';
import {
  BarChart3,
  Bell,
  CalendarDays,
  ChevronRight,
  Crown,
  FileText,
  Globe,
  Home,
  LifeBuoy,
  Link2,
  Lock,
  LogOut,
  Mail,
  MessageCircle,
  MessageSquare,
  MessageSquareHeart,
  Moon,
  PenLine,
  RotateCcw,
  Search as SearchIcon,
  Send,
  Share2,
  ShieldCheck,
  Smile,
  Sparkles,
  Star,
  Trash2,
  Users,
  UserPlus,
  X,
  ShieldAlert,
} from 'lucide-react-native';

import AppToast from '../../src/components/AppToast';
import { useToast } from '../../src/hooks/useToast';
import { SwipeableTabView } from '../../src/components/SwipeableTabView';
import { PressScale } from '../../src/components/PressScale';
import { HandoverPicker } from '../../src/components/HandoverPicker';
import { LanguageModal } from '../../src/components/LanguageModal';
import { SupportSheet } from '../../src/components/SupportSheet';
import { FeedbackSheet } from '../../src/components/FeedbackSheet';
import { HandOverSheet } from '../../src/components/HandOverSheet';
import KeyboardAwareBottomSheet from '../../src/components/KeyboardAwareBottomSheet';
import { TabScreen } from '../../src/components/TabScreen';
import { PremiumPreviewBanner } from '../../src/components/PremiumGate';
import { Card, Chevron, Divider, IconTile, MiniRow, NavRow, ScreenHeader, StatBox, ToggleRow, useUI, UIColors } from '../../src/components/Kit';
import { useStore } from '../../src/store';
import { openReview } from '../../src/reviewPrompt';
import { api, reportPushFailure, Card as CardType, Entitlements, FamilyInvite, FamilyMember, NotificationSettings } from '../../src/api';
import { isParentRole } from '../../src/household';
import { joinUrl } from '../../src/inviteShare';
import { LANG_NAMES } from '../../src/i18n';
import { personTone } from '../../src/homeFamily';
import { coParentLine, custodyValue } from '../../src/settingsHub';
import { appVersionInfo, ensureNotificationPermissions, registerForPushNotificationsAsync, sendLocalNotification, sendTestScheduledReminderNotification, syncCardReminderNotifications } from '../../src/notifications';
import { BUILD_TAG } from '../../src/buildInfo';
import { requestWebPush } from '../../src/webpush';
import { logger } from '../../src/logger';
import { apiErrorText } from '../../src/apiError';
import { inviteRefusalText } from '../../src/inviteRefusal';
import { SundayBriefModal } from '../../src/components/SundayBriefModal';
import { SECTION_ART } from '../../src/sectionArt';

/**
 * Which BUILD an error came from, in the words that decide what to do about it.
 *
 * The row used to print app_version, which reads 1.1.0 on every build ever
 * made and describes the OTA bundle rather than the installed app. A native
 * failure — Firebase, a missing module — belongs to the binary, so the
 * binary's number is what has to be on the line. native_build is the Android
 * versionCode, which EAS increments per build.
 *
 * Three states, deliberately distinct. A build number is actionable. An app
 * that reported a version but no build number is running JavaScript from
 * before this existed, which is itself a fact about its age. And nothing at
 * all is an install older than any stamp.
 */
function buildLabel(e: {
  native_build?: string; native_version?: string; app_version?: string;
}): string {
  if (e.native_build) {
    return e.native_version ? `${e.native_version} (${e.native_build})` : `build ${e.native_build}`;
  }
  if (e.app_version) return `${e.app_version}, build unknown`;
  return 'unknown build';
}

function formatBytes(bytes?: number | null) {
  const value = bytes || 0;
  if (value >= 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(1)} GB`;
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(0)} MB`;
  return `${Math.max(1, Math.round(value / 1024))} KB`;
}

// Teens are not adults. The server meters slots with ^(child|teen)$ and the
// kids screen lists teens alongside children, so counting "not child" as an
// adult made two parents and a teen read "3 adults" in the one place that
// summarises your own family — and disagreed with the server's own idea of who
// is a grown-up. Non-parent adults (a grandparent, a nanny) stay adults.
//
// Module scope on purpose: declared inside the component it would be a new
// function every render, which either defeats the useMemo that uses it or
// leaves an exhaustive-deps warning that is wrong to silence.
const YOUNG_ROLES = ['child', 'teen'];
const isYoung = (m: { role?: string }) =>
  YOUNG_ROLES.includes(m.role?.toLowerCase() || '');

/**
 * One row of a Settings panel: a small tile, the title, its value on the
 * right, and a chevron — pointing down when the row is open in place, right
 * when it goes somewhere.
 */
function HubRow({ styles, ui, testID, icon, title, sub, value, open, onPress }: {
  styles: ReturnType<typeof createStyles>; ui: UIColors; testID: string; icon: React.ReactNode;
  title: string; sub?: string; value?: string | null; open?: boolean; onPress: () => void;
}) {
  return (
    <PressScale testID={testID} onPress={onPress} style={styles.hubRow}>
      {icon}
      <View style={{ flex: 1, minWidth: 0 }}>
        {/* Two lines, not one: "Household and co-parents" beside "1 adult · 1 child"
            must not become "Household and co…" to make room for its value. */}
        <Text style={styles.hubTitle} numberOfLines={2}>{title}</Text>
        {sub ? <Text style={styles.hubSub} numberOfLines={2}>{sub}</Text> : null}
      </View>
      {value ? <Text style={styles.hubValue} numberOfLines={2}>{value}</Text> : null}
      {open === undefined ? <ChevronRight color={ui.muted} size={18} /> : <Chevron open={open} />}
    </PressScale>
  );
}

export default function Settings() {
  const { user, t, lang, logout, subscription, refreshSubscription, appearanceMode, setAppearance, inviteRequested, clearInviteRequest, membersRequested, clearMembersRequest, requestCustody } = useStore();
  const router = useRouter();
  const ui = useUI();
  const styles = useMemo(() => createStyles(ui), [ui]);
  const [members, setMembers] = useState<FamilyMember[]>([]);
  const [invites, setInvites] = useState<FamilyInvite[]>([]);
  const [showLang, setShowLang] = useState(false);
  const [showSupport, setShowSupport] = useState(false);
  const [showHandOver, setShowHandOver] = useState(false);
  const [showFeedback, setShowFeedback] = useState(false);
  // isUpdatePending is only exposed through the hook, and it is the piece that
  // distinguishes "nothing new" from "new build already downloaded, waiting
  // for a restart" — two states checkForUpdateAsync reports identically.
  const { isUpdatePending } = Updates.useUpdates();
  const [updateState, setUpdateState] = useState<'idle' | 'checking' | 'downloading'>('idle');
  const [updateNote, setUpdateNote] = useState<string | null>(null);
  const [showInvite, setShowInvite] = useState(false);
  const { toast, showToast } = useToast(2600);
  const [inviteMethod, setInviteMethod] = useState<'email' | 'phone' | 'link'>('email');
  // 'coparent' is the one-tap path inside Manage members; 'family' is the
  // generic invite with a free-text relationship (grandparent, nanny...).
  const [inviteMode, setInviteMode] = useState<'coparent' | 'family' | 'helper'>('coparent');
  const [inviteRole, setInviteRole] = useState('');
  const [inviteLabel, setInviteLabel] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  // The one thing this invitation hands over, if the sender picks one. It is
  // optional: Roland, 2026-10-03, "Why do they have to get access to
  // something? Can't I just send the invitation?" Making it required forced a
  // helper to be handed something like "Medication" just to be invited.
  const [handoverCardId, setHandoverCardId] = useState<string | null>(null);
  const [invitePhone, setInvitePhone] = useState('');
  const [sending, setSending] = useState(false);
  const [inviteResult, setInviteResult] = useState<string | null>(null);
  const [inviteError, setInviteError] = useState(false);
  const [lastInviteUrl, setLastInviteUrl] = useState<string | null>(null);
  const [expandClientErrors, setExpandClientErrors] = useState(false);
  const [clientErrors, setClientErrors] = useState<Awaited<ReturnType<typeof api.listClientErrors>>>([]);
  const [notificationPrefs, setNotificationPrefs] = useState<NotificationSettings>({ card_reminders: false, deadline_alerts: false, new_card_alerts: false, chat_messages: false });
  const [notificationStatus, setNotificationStatus] = useState<string | null>(null);
  const [savingNotifications, setSavingNotifications] = useState(false);
  const [entitlements, setEntitlements] = useState<Entitlements | null>(null);

  const [refreshing, setRefreshing] = useState(false);
  const [expandMembers, setExpandMembers] = useState(false);
  const [expandUsage, setExpandUsage] = useState(false);
  // Settings is a hub now: each group is a row that opens on tap, so the
  // screen is a short list of homes rather than a long scroll of everything.
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const [settingsQuery, setSettingsQuery] = useState('');
  const toggleGroup = (id: string) => setOpenGroups((g) => ({ ...g, [id]: !g[id] }));

  const load = useCallback(async () => {
    try {
      // Each call is individually fault-tolerant so one failing endpoint
      // (offline / cold backend) can't blank the whole Settings screen.
      const [memberRows, inviteRows, notificationRows, entitlementRows] = await Promise.all([
        api.familyMembers().catch(() => null),
        api.listInvites().catch(() => null),
        api.getNotificationSettings().catch(() => ({ card_reminders: false, deadline_alerts: false, new_card_alerts: false, chat_messages: false })),
        api.getEntitlements().catch(() => null),
      ]);
      // Only overwrite on success — keep existing data if a call failed.
      if (memberRows) setMembers(memberRows);
      if (inviteRows) setInvites(inviteRows);
      setNotificationPrefs(notificationRows);
      setEntitlements(entitlementRows);

    } catch (error) {
      logger.warn('settings load failed', error);
    }
  }, []);

  /**
   * What this device is actually running.
   *
   * The store version alone is not the answer, because updates land over the
   * air on top of it — two phones on the same store build can be showing
   * different apps. The update's own id is the part that distinguishes them,
   * so it is shown alongside, short enough to read out.
   */
  const versionLabel = useMemo(() => {
    const store = Constants.expoConfig?.version || '—';
    const update = Updates.isEmbeddedLaunch ? null : (Updates.updateId || '').slice(0, 8);
    // The build stamp, stamped into every deployed export at CI time. On the
    // web there is no OTA update id, so without this a redeploy is invisible —
    // the version stayed "1.1.0" forever and there was no way to tell which
    // build you were actually looking at. Now the short commit shows, so
    // "am I on the latest?" has a readable answer on every platform.
    const build = BUILD_TAG && BUILD_TAG !== 'dev' ? BUILD_TAG.slice(0, 7) : null;
    return [store, update, build].filter(Boolean).join(' · ');
  }, []);

  /**
   * Why the update banner is (or is not) showing.
   *
   * Roland reported the app asking him to update on every launch when there
   * was nothing to update to, and the three banners are three different
   * branches — a stranded runtime, a staged bundle, or release notes. From
   * outside the phone they look identical, and I cannot see production, so
   * guessing which one fires meant guessing which bug to fix.
   *
   * This states the four facts that decide it, in one line you can read out or
   * screenshot: what runtime this build is, what the server currently demands,
   * whether a bundle is staged, and whether this is the shipped bundle or an
   * over-the-air one.
   */
  const [minRuntime, setMinRuntime] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    api.appVersionInfo()
      .then((info) => { if (!cancelled) setMinRuntime(info.min_runtime || null); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, []);

  const updateDiagnostics = useMemo(() => {
    const runtime = Updates.runtimeVersion || '—';
    const channel = (Updates as { channel?: string }).channel || '—';
    return [
      `runtime ${runtime}`,
      `server needs ${minRuntime || '—'}`,
      `channel ${channel}`,
      `staged ${isUpdatePending ? 'yes' : 'no'}`,
      Updates.isEmbeddedLaunch ? 'shipped bundle' : 'over-the-air bundle',
      Updates.isEnabled ? 'updates on' : 'updates off',
    ].join(' · ');
  }, [minRuntime, isUpdatePending]);

  /**
   * Fetch the newest published build and restart into it.
   *
   * Updates otherwise arrive silently and apply on the NEXT launch, which from
   * the outside looks exactly like nothing happening — you close the app,
   * reopen it, and the old screen is still there because the download only
   * just finished. This does the whole thing on demand and says which of the
   * three outcomes happened, so "am I up to date?" is answerable.
   */
  const checkForUpdates = useCallback(async () => {
    if (__DEV__ || !Updates.isEnabled) {
      setUpdateNote(t('set_update_unavailable'));
      return;
    }
    setUpdateNote(null);
    setUpdateState('checking');
    try {
      const check = await Updates.checkForUpdateAsync();
      if (!check.isAvailable) {
        // "Not available" also means "already downloaded, waiting for a
        // restart" — which is exactly the state this button exists to resolve.
        // Reporting it as up to date told people they had the newest version
        // while they were still looking at the old one.
        if (isUpdatePending) {
          await Updates.reloadAsync();
          return;
        }
        setUpdateState('idle');
        setUpdateNote(t('set_update_current'));
        return;
      }
      setUpdateState('downloading');
      await Updates.fetchUpdateAsync();
      // Restarting is the only way the new bundle takes effect; doing it here
      // rather than asking the user to close the app twice is the entire point.
      await Updates.reloadAsync();
    } catch (e: any) {
      logger.warn('update check failed', e);
      setUpdateState('idle');
      setUpdateNote(t('set_update_failed'));
    }
  }, [t, isUpdatePending]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }, [load]);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  const memberLimit = entitlements?.max_members ?? subscription?.limits?.max_members ?? 0;
  const memberSlotsUsed = entitlements?.member_slots_used ?? members.length + invites.filter((invite) => invite.status === 'pending').length;
  // A paid plan's ceiling is a guard against a runaway loop, not a budget, so
  // it is shown as one. "3 / 100000" invites a household to wonder what
  // happens at 99999; the answer is that they will never get there.
  const aiScansUsed = entitlements?.ai_scans_used ?? subscription?.ai_scans_used ?? 0;
  const aiScansLimit = entitlements?.ai_scans_limit ?? subscription?.limits?.ai_scans_per_month;
  const aiScansStat = !aiScansLimit || aiScansLimit >= 1000
    ? `${aiScansUsed} / ∞`
    : `${aiScansUsed}/${aiScansLimit}`;
  // Case-insensitive on purpose: the backend queries roles with ^child$/i,
  // so the client must not be stricter than the server about casing. The
  // kids page already compares this way.
  // Children AND teens: both are young people in the household, and the
  // summary line counts them together so adults + young people = everyone.
  const childMembers = useMemo(() => members.filter(isYoung), [members]);
  const adultCount = Math.max(1, members.filter((m) => !isYoung(m)).length);
  // Adults with their own sign-in AND a parenting role are the co-parents;
  // a grandparent or nanny with an account is family, not a co-parent.
  const coParents = useMemo(
    () => members.filter((m) => {
      const role = m.role?.toLowerCase() || '';
      return m.has_account && isParentRole(role);
    }),
    [members],
  );
  // What this group actually contains, in its own words. It used to read
  // "N slots" from member_slots_used, which is every family_members row plus
  // every pending invite — children included. So a household of two adults and
  // three children announced "5 slots" above a list showing two people, and the
  // header described a different set than the thing underneath it. Slots are a
  // billing concept and still belong on the plan row, where the limit is shown
  // beside them and the number means something.
  const householdSummary = useMemo(() => {
    // The repo's plural convention: a dedicated _one key, chosen at the call
    // site. "1 adults" in the one place that summarises your own family would
    // be a small thing done carelessly.
    const n = (key: string, count: number) =>
      t(count === 1 ? `${key}_one` : key, { count });
    const pending = invites.filter((i) => i.status === 'pending').length;
    const parts = [n('set_adults_count', adultCount)];
    if (childMembers.length) parts.push(n('set_children_count', childMembers.length));
    if (pending) parts.push(n('set_invites_pending_count', pending));
    return parts.join(' · ');
  }, [adultCount, childMembers.length, invites, t]);
  // The same names the plans screen uses, so Settings and "View all plans"
  // can never disagree. This used to hard-code "Executive Family" for the
  // middle tier (the plans screen says "Family"), had no case at all for the
  // top tier (a paying Household customer read "Village"), and showed the
  // retired "Family Office" to every member of an admin household.
  const planLabel =
    subscription?.plan === 'household' || subscription?.plan === 'family_office' ? t('plan_household')
    : subscription?.plan === 'executive' ? t('plan_executive')
    : subscription?.plan === 'duo' ? t('plan_duo')
    : t('plan_village');
  // The children's sections: shown, hidden by choice, or hidden by Duo.
  // Locked only when Duo is what hides them: an admin household on Duo keeps
  // every section, and its toggle stays its own.
  const kidsOnDuo = subscription?.plan === 'duo' && !!subscription?.kids_sections_hidden;
  const kidsShown = !subscription?.kids_sections_hidden;
  const [kidsSaving, setKidsSaving] = useState(false);
  const toggleKidsSections = async () => {
    if (kidsOnDuo || kidsSaving) return;
    setKidsSaving(true);
    try {
      await api.setKidsSectionsHidden(kidsShown);
      await refreshSubscription().catch(() => undefined);
    } catch {
      showToast(t('set_error'), 'error');
    } finally {
      setKidsSaving(false);
    }
  };
  const weeklyBrief = Boolean(entitlements?.weekly_brief || subscription?.limits?.weekly_brief);
  // The brief had a backend, an API method and a finished 230-line screen,
  // and nothing anywhere imported it — so the stat below told a paying
  // household "Weekly brief: On" about something they could not open. This
  // is the door, put where the claim is made.
  const [showSundayBrief, setShowSundayBrief] = useState(false);
  const initial = (user?.name?.[0] || 'C').toUpperCase();
  // The same colour this person wears on Home, the Calendar and the Family tab.
  const myTone = personTone(user?.name || '', members);



  // The inviter completes the join from their own device — built for the
  // household whose invitee's phone could read the invite but never deliver
  // the acceptance. Plain function (React Compiler: no manual useCallback).
  const completeInvite = (invite: FamilyInvite) => {
    Alert.alert(
      t('set_invite_add_now_title'),
      `${t('set_invite_add_now_msg')} ${invite.email}`,
      [
        { text: t('cancel'), style: 'cancel' },
        {
          text: t('set_invite_add_now'),
          onPress: async () => {
            try {
              await api.completeInvite(invite.invite_id);
              showToast(t('set_invite_add_now_done'), 'success');
              await load();
            } catch (error) {
              showToast(inviteRefusalText(error, t), 'error');
            }
          },
        },
      ],
    );
  };

  const revokeInvite = useCallback((invite: FamilyInvite) => {
    Alert.alert(
      t('set_revoke_invite_title'),
      `${t('set_revoke_invite_msg')}${invite.email ? ` (${invite.email})` : ''}`,
      [
        { text: t('cancel'), style: 'cancel' },
        {
          text: t('set_revoke'),
          style: 'destructive',
          onPress: async () => {
            const prev = invites;
            setInvites((list) => list.filter((i) => i.invite_id !== invite.invite_id));
            try {
              await api.deleteInvite(invite.invite_id);
            } catch (error: any) {
              setInvites(prev);
              Alert.alert(t('set_error'), apiErrorText(error, t, 'set_please_try_again'));
            }
          },
        },
      ],
    );
  }, [invites]);

  const shareInviteLink = useCallback(async (rawInviteUrl?: string | null, email?: string | null) => {
    // Shared as the invitation page in the sender's language, not the web app.
    const inviteUrl = rawInviteUrl ? joinUrl(rawInviteUrl, lang) : rawInviteUrl;
    if (!inviteUrl) {
      setInviteResult(email ? `${t('set_invite_link_unavailable_for')} ${email}.` : t('set_invite_link_unavailable'));
      return;
    }
    try {
      if (Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(inviteUrl);
        setInviteResult(email ? `${t('set_invite_link_copied_for')} ${email}.` : t('set_invite_link_copied'));
        return;
      }
      await Share.share({
        title: t('set_join_household_coo'),
        message: `${user?.name || t('set_a_family_member')} ${t('set_invited_you')}\n\n${inviteUrl}`,
        url: inviteUrl,
      });
    } catch {
      setInviteResult(`${t('set_share_sheet_error')} ${inviteUrl}`);
    }
  }, [user?.name, lang]);

  /** Ask the server to push to this account right now, and say what came back.
   *
   *  Deliberately reports the token count. "Sent" with zero tokens is the
   *  actual failure most of the time — permission was never granted, or the
   *  device registered under an account that has since been logged out — and
   *  a cheerful "sent!" over nothing is how you end up believing the system
   *  works when it does not. */
  const sendTestNotification = useCallback(async () => {
    setNotificationStatus(t('set_notif_test_sending'));
    try {
      const res = await api.testNotification();
      // `devices`, not `tokens`: on the web app there is no Expo token by
      // design, and reading the phone count alone told a browser user they had
      // no device registered while their subscription was working perfectly.
      setNotificationStatus(
        res.devices === 0 ? t('set_notif_test_no_device')
          : !res.reminders_enabled ? t('set_notif_test_muted')
          : t('set_notif_test_sent'));
    } catch (e: unknown) {
      logger.warn('test notification failed', e);
      setNotificationStatus(apiErrorText(e, t, 'set_notif_test_failed'));
    }
  }, [t]);

  const updateNotificationPrefs = useCallback(async (changes: Partial<NotificationSettings>) => {
    const nextPrefs = { ...notificationPrefs, ...changes };
    setSavingNotifications(true);
    setNotificationStatus(null);
    setNotificationPrefs(nextPrefs);

    let webPushNote = '';
    try {
      if (nextPrefs.card_reminders || nextPrefs.new_card_alerts) {
        if (Platform.OS === 'web') {
          // Browser push: request permission on this tap and subscribe. Even if
          // the browser declines, the in-app bell still works, so we don't
          // revert the toggle — we just note it below.
          // A co-parent on an iPhone had every toggle ON and never got a single
          // notification: Safari refuses to create a push subscription for a
          // plain tab, so the switch was promising something the browser was
          // never going to do. Say so, and say what fixes it — and say it for
          // every way this can fail, not just that one. A dismissed prompt, a
          // server with no VAPID keys and a service worker that never
          // registered all left the user reading "Reminder alerts are on" over
          // no subscription at all.
          const reason = await requestWebPush();
          if (reason === 'ios-home-screen') webPushNote = t('set_notif_web_ios_home');
          else if (reason === 'denied') webPushNote = t('set_notif_permission_denied_long');
          else if (reason === 'dismissed' || reason === 'not-asked') webPushNote = t('set_notif_web_dismissed');
          else if (reason === 'unsupported') webPushNote = t('set_notif_web_unsupported');
          else if (reason !== 'ok') webPushNote = t('set_notif_web_failed');
        } else {
          const granted = await ensureNotificationPermissions();
          if (!granted) {
            // Revert the optimistic toggle so it doesn't stay ON while
            // notifications are actually off.
            setNotificationPrefs(notificationPrefs);
            setNotificationStatus(t('set_notif_permission_denied_long'));
            return;
          }
        }
      }

      // The browser's own verdict outranks a cheerful "reminders are on":
      // saying both would be the exact confusion this note exists to end.
      let warning = webPushNote;
      // Expo's push registration is native-only: on web it throws a raw
      // developer error about app.json's vapidPublicKey, which was being shown
      // verbatim to the user. Browser push is handled by requestWebPush above.
      if (nextPrefs.new_card_alerts && Platform.OS !== 'web') {
        const push = await registerForPushNotificationsAsync().catch((e) => ({ granted: false, error: e?.message || t('set_push_registration_failed') }));
        const expoPushToken = 'expoPushToken' in push ? push.expoPushToken : undefined;
        const pushError = 'error' in push ? push.error : undefined;
        if (expoPushToken) {
          const { appVersion, runtimeVersion } = await appVersionInfo();
          await api.registerNotificationToken(expoPushToken, Platform.OS, appVersion, runtimeVersion);
        }
        else if (pushError) { warning = String(pushError); reportPushFailure(String(pushError)); }
      }

      const saved = await api.updateNotificationSettings(nextPrefs).catch(() => nextPrefs as NotificationSettings);
      setNotificationPrefs(saved);

      if (nextPrefs.card_reminders) {
        const cards = await api.listCards();
        const result = await syncCardReminderNotifications(cards, true, t('notif_due_soon'));
        setNotificationStatus(warning || (result.scheduled
          ? `${result.scheduled} reminder notification${result.scheduled === 1 ? '' : 's'} scheduled.`
          : t('set_reminder_alerts_on')));
      } else {
        await syncCardReminderNotifications([], false).catch(() => undefined);
        setNotificationStatus(nextPrefs.new_card_alerts ? warning || t('set_new_card_alerts_on') : t('set_notifications_off'));
      }
    } catch (error: any) {
      logger.warn('notification settings failed', error);
      setNotificationStatus(apiErrorText(error, t, 'set_notif_update_error'));
    } finally {
      setSavingNotifications(false);
    }
  }, [notificationPrefs]);

  const testReminderNotification = useCallback(async () => {
    const granted = await ensureNotificationPermissions();
    if (!granted) { setNotificationStatus(t('set_notif_permission_denied')); return; }
    await sendTestScheduledReminderNotification();
    setNotificationStatus(t('set_test_reminder_scheduled'));
  }, []);

  const testNewCardAlert = useCallback(async () => {
    const granted = await ensureNotificationPermissions();
    if (!granted) { setNotificationStatus(t('set_notif_permission_denied')); return; }
    await sendLocalNotification(t('set_test_alert_title'), t('set_test_alert_body'));
    setNotificationStatus(t('set_test_alert_sent'));
  }, []);


  const doLogout = async () => {
    await logout();
    router.replace('/');
  };

  const openInvite = (email = '', mode: 'coparent' | 'family' | 'helper' = 'coparent') => {
    setInviteMethod('email');
    setInviteMode(mode);
    setInviteRole('');
    setInviteLabel('');
    setInviteEmail(email);
    setInvitePhone('');
    setInviteResult(null);
    setInviteError(false);
    setLastInviteUrl(null);
    setShowInvite(true);
  };

  // The Feed's co-parent nudge navigates here with this flag raised; open the
  // invite sheet on arrival and clear it so it fires once.
  useEffect(() => {
    if (!inviteRequested) return;
    openInvite('', 'coparent');
    clearInviteRequest();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inviteRequested]);

  // The Family screen's Members button lands here. Managing members sits two
  // collapsed layers down — inside the Household group, then behind the Manage
  // members row — so arriving at the top of Settings meant hunting for it.
  // Open both on arrival, and clear the flag so it fires once.
  useEffect(() => {
    if (!membersRequested) return;
    setOpenGroups((g) => ({ ...g, household: true }));
    setExpandMembers(true);
    clearMembersRequest();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [membersRequested]);

  // Two parents is the ceiling — a parent and a co-parent. A third would-be
  // parent is redirected to the family-member invite, where they get a role.
  const tryInviteCoparent = useCallback(() => {
    if (coParents.length >= 2) {
      Alert.alert(
        t('set_two_parents_title'),
        t('set_two_parents_msg'),
        [
          { text: t('cancel'), style: 'cancel' },
          { text: t('set_invite_family_member'), onPress: () => openInvite('', 'family') },
        ],
      );
      return;
    }
    openInvite();
  }, [coParents.length]);

  const inviteMessage = useCallback(
    (url: string) => `${user?.name || t('set_a_family_member')} ${t('set_invited_you')}\n\n${url}`,
    [user?.name],
  );

  // Email: send directly through the backend and confirm — no extra steps.
  // Plain function: a manual useCallback here makes the React Compiler
  // skip the whole component (same lesson as the kids page).
  const sendEmailInvite = async () => {
    const submitted = inviteEmail.trim();
    if (!submitted || !submitted.includes('@')) {
      setInviteError(true);
      setInviteResult(t('set_invite_valid_email'));
      return;
    }
    setSending(true);
    setInviteResult(null);
    setInviteError(false);
    try {
      const res = await api.invite(
        submitted,
        inviteMode === 'family' || inviteMode === 'helper' ? inviteRole.trim() || undefined : undefined,
        {
          ...(inviteMode === 'helper' ? { is_helper: true } : {}),
          ...(handoverCardId ? { handover_card_id: handoverCardId } : {}),
        },
      );
      if (res.sent) {
        // Success gets out of the way: close the sheet and confirm with a
        // toast. Leaving the form open with a note buried mid-sheet read as
        // "did it work?" and invited double-sends.
        setInviteResult(null);
        setInviteError(false);
        setInviteEmail('');
        setHandoverCardId(null);
        setShowInvite(false);
        showToast(`${t('set_invite_email_sent')} ${submitted}.`, 'success');
      } else {
        // Delivery not configured / failed — fall back to the shareable link.
        setInviteError(true);
        // Show the provider's exact reason to admins so email issues are
        // debuggable (e.g. unverified domain) without digging through logs.
        const detail = user?.is_admin ? (res.email_error || res.message) : '';
        setInviteResult(detail ? `${t('set_invite_email_failed')}\n\n${detail}` : t('set_invite_email_failed'));
        if (res.invite_url) setLastInviteUrl(res.invite_url);
      }
      await load();
    } catch (error: any) {
      setInviteError(true);
      setInviteResult(apiErrorText(error, t, 'set_invite_failed'));
    } finally {
      setSending(false);
    }
  };

  // Phone: create a link, then hand off to the device's SMS app pre-filled.
  // Plain function: manual useCallback trips the React Compiler here.
  const sendPhoneInvite = async () => {
    const phone = invitePhone.trim();
    if (phone.replace(/[^0-9]/g, '').length < 6) {
      setInviteError(true);
      setInviteResult(t('set_invite_valid_phone'));
      return;
    }
    setSending(true);
    setInviteResult(null);
    setInviteError(false);
    try {
      const res = await api.createInviteLink({
        relationship: inviteMode === 'family' || inviteMode === 'helper' ? inviteRole.trim() || undefined : undefined,
        label: phone,
        is_helper: inviteMode === 'helper' || undefined,
        handover_card_id: handoverCardId || undefined,
      });
      const url = res.invite_url;
      setLastInviteUrl(url);
      // Spent here too: the invitation exists on the server the moment the
      // link is created, whether or not the SMS app then opens.
      setHandoverCardId(null);
      const sep = Platform.OS === 'ios' ? '&' : '?';
      const smsUrl = `sms:${phone}${sep}body=${encodeURIComponent(inviteMessage(url))}`;
      try {
        // Attempt directly — canOpenURL can falsely report false on Android 11+
        // because of package visibility rules.
        await Linking.openURL(smsUrl);
        setInviteResult(null);
        setShowInvite(false);
        showToast(t('set_invite_sms_opened'), 'success');
      } catch {
        // No SMS app (e.g. a tablet) — fall back to the share sheet.
        await shareInviteLink(url, null);
      }
      await load();
    } catch (error: any) {
      setInviteError(true);
      setInviteResult(apiErrorText(error, t, 'set_invite_failed'));
    } finally {
      setSending(false);
    }
  };

  // Link: create a named, role-carrying link. On web it goes straight to the
  // clipboard; on native the share sheet opens (its own Copy included).
  // Plain function: manual useCallback trips the React Compiler here.
  const shareNewLink = async () => {
    setSending(true);
    setInviteResult(null);
    setInviteError(false);
    try {
      const res = await api.createInviteLink({
        relationship: inviteMode === 'family' || inviteMode === 'helper' ? inviteRole.trim() || undefined : undefined,
        label: inviteLabel.trim() || undefined,
        is_helper: inviteMode === 'helper' || undefined,
        handover_card_id: handoverCardId || undefined,
      });
      setLastInviteUrl(res.invite_url);
      // Spent, like the email path already did. Without this a second link or
      // text from the same open sheet silently re-promises the same card to
      // two different people, and only the first of them can be given it.
      setHandoverCardId(null);
      if (Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.clipboard) {
        try {
          await navigator.clipboard.writeText(res.invite_url);
          showToast(t('set_link_copied'), 'success');
        } catch {
          await shareInviteLink(res.invite_url, null);
        }
      } else {
        await shareInviteLink(res.invite_url, null);
      }
      await load();
    } catch (error: any) {
      setInviteError(true);
      setInviteResult(apiErrorText(error, t, 'set_invite_failed'));
    } finally {
      setSending(false);
    }
  };

  const q = settingsQuery.trim().toLowerCase();
  // Keywords per group, so a search reaches settings by the words people use
  // for them, not the labels we happened to pick.
  const GK = {
    subscription: 'subscription plan plans upgrade premium billing pay payment manage cancel tier household family price pricing',
    notifications: 'notifications push sign slip weekly digest email alert reminder',
    appearance: 'appearance theme light dark system display',
    household: 'household members co-parent co parent children child pin invite family custody weeks hand over kid mode phone',
    preferences: 'preferences language translation locale',
    more: 'more history completed cards usage limits version update metrics deleted recently trash bin restore undo supprimés corbeille restaurer',
    help: 'help support contact replay setup onboarding rate review',
    privacy: 'privacy security terms policy sign out devices sessions',
  };
  // Settings is a short list again — the final design Roland chose
  // (2026-10-26): the profile, then Family, App, and Help and privacy as
  // three panels of rows, each row saying its value before it is opened. A
  // row opens in place (the household, notifications, appearance, the
  // history, privacy, help) or goes somewhere (custody, an invitation, the
  // plan, the language). A search still hides the rows it does not match,
  // and the matched row is always open.
  const groupOpen = (id: string, keywords: string) => !!openGroups[id] || (q.length > 0 && keywords.includes(q));
  const groupVisible = (keywords: string) => q.length === 0 || keywords.includes(q);
  const sectionVisible = (ids: (keyof typeof GK)[]) => ids.some((id) => groupVisible(GK[id]));
  const tile = (bg: string, child: React.ReactNode) => <IconTile bg={bg} size={34} radius={10}>{child}</IconTile>;
  const groupHead = (id: string, icon: React.ReactNode, title: string, value: string, keywords: string) => (
    <HubRow styles={styles} ui={ui} testID={`settings-group-${id}`} icon={icon} title={title} value={value} open={groupOpen(id, keywords)} onPress={() => toggleGroup(id)} />
  );
  // The rows of a panel, with a line between each pair and none after the last.
  const panel = (rows: React.ReactNode[]) => {
    const shown = rows.filter(Boolean);
    return (
      <Card style={styles.panel}>
        {shown.map((row, i) => <React.Fragment key={i}>{i > 0 ? <Divider /> : null}{row}</React.Fragment>)}
      </Card>
    );
  };
  // Parents set custody, never helpers or teens (the server's write gate), and
  // only while the children's side of the app is shown at all.
  const canSetCustody = !!user && !user.is_helper && !user.is_teen && kidsShown;
  // A helper cannot leave kid mode (that needs a parent's PIN), so the
  // hand-over is not theirs to start.
  const canHandOver = canSetCustody;

  return (
    <SwipeableTabView style={styles.container}>
      <TabScreen
        tab="Settings"
        refreshing={refreshing}
        onRefresh={handleRefresh}
        scrollViewProps={{ contentContainerStyle: styles.scroll, keyboardShouldPersistTaps: 'handled' }}
      >
          <ScreenHeader
          showAdd={false} eyebrow={t('set_manage')} title={t('set_settings')} art={SECTION_ART.settings} />

          {/* Profile: who is signed in, in their own colour, and the door to
              their account. */}
          <PressScale testID="settings-open-account" onPress={() => router.push('/account')} style={styles.headerGap}>
            <Card style={styles.profileCard}>
              {user?.picture ? (
                <Image source={{ uri: user.picture }} style={styles.avatarImg} />
              ) : (
                <View style={[styles.avatar, { backgroundColor: ui[myTone.bg] }]}><Text style={[styles.avatarText, { color: ui[myTone.fg] }]}>{initial}</Text></View>
              )}
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.profileName} numberOfLines={1}>{user?.name || t('set_household_member')}</Text>
                <Text style={styles.profileEmail} numberOfLines={1}>{user?.email || t('set_not_signed_in')}</Text>
                <Text style={styles.profileLink}>{t('set_manage_account')}</Text>
                {user?.is_admin ? (
                  <View style={styles.adminBadge}>
                    <Crown color={ui.orange} size={13} />
                    <Text style={styles.adminBadgeText}>{t('set_admin_tester')}</Text>
                  </View>
                ) : null}
              </View>
              <ChevronRight color={ui.muted} size={18} />
            </Card>
          </PressScale>

          {/* Everyone visits Settings, so this is where the free-preview state
              must be unmissable: while billing is off, say plainly that Premium
              is free for now and what it will cost — so it's never a surprise
              takeaway. Renders nothing once billing is live. */}
          <View style={{ marginTop: 12 }}>
            <PremiumPreviewBanner />
          </View>

          {/* Search across every setting — the escape hatch that makes
              grouping safe: nothing being one tap deeper matters when it is
              also one search away. */}
          <View style={[styles.searchWrap, styles.sectionGap]}>
            <SearchIcon color={ui.muted} size={18} />
            <TextInput
              testID="settings-search"
              value={settingsQuery}
              onChangeText={setSettingsQuery}
              placeholder={t('set_search')}
              placeholderTextColor={ui.muted}
              style={styles.searchInput}
              autoCapitalize="none"
              autoCorrect={false}
            />
            {settingsQuery.length > 0 ? (
              <PressScale accessibilityRole="button" accessibilityLabel={t('cancel')} onPress={() => setSettingsQuery('')} hitSlop={10}>
                <X color={ui.muted} size={16} />
              </PressScale>
            ) : null}
          </View>

          {/* Family: the household, custody, an invitation, the plan. */}
          {sectionVisible(['household', 'subscription']) ? (
            <View testID="settings-section-family" style={styles.section}>
              <Text style={styles.sectionLabel}>{t('set_section_family')}</Text>
              {panel([
                groupVisible(GK.household) ? (
                  <View key="household">
                    {groupHead('household',
                      tile(ui.blue, <Users color={ui.blueText} size={18} />),
                      t('set_household_coparents'),
                      coParentLine(coParents) || householdSummary,
                      GK.household)}
                    {groupOpen('household', GK.household) ? (
                      <View style={styles.inset}>
                        <NavRow
                          testID="settings-household-toggle"
                          tile={<IconTile bg={ui.orangeSoft}><Users color={ui.orange} size={18} /></IconTile>}
                          title={t('set_invites')}
                          subtitle={t('set_invites_sub')}
                          right={<Chevron open={expandMembers} />}
                          onPress={() => setExpandMembers((v) => !v)}
                          divider={!user?.is_helper}
                        />
                        {expandMembers ? (
                          <View style={styles.expandBox}>
                            {invites.filter((i) => i.status === 'pending').map((invite) => (
                              <View key={invite.invite_id} style={styles.inviteRow}>
                                <MiniRow
                                  initial={((invite.email || invite.label)?.[0] || '?').toUpperCase()}
                                  name={invite.email || invite.label || t('set_invite_link')}
                                  sub={`${invite.relationship ? `${invite.relationship} · ` : ''}${t('set_invite')} · ${t('set_invite_status_pending')}`}
                                />
                                <View style={styles.inviteActions}>
                                {invite.email ? (
                                  <PressScale
                                    testID={`complete-invite-${invite.invite_id}`}
                                    onPress={() => completeInvite(invite)}
                                    style={[styles.ghostBtn, { backgroundColor: ui.orangeSoft }]}
                                  >
                                    <UserPlus color={ui.orange} size={14} />
                                    <Text style={[styles.ghostBtnText, { color: ui.orangeText }]}>{t('set_invite_add_now')}</Text>
                                  </PressScale>
                                ) : null}
                                {invite.invite_url ? (
                                  <PressScale
                                    onPress={async () => {
                                      if (Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.clipboard) {
                                        try {
                                          await navigator.clipboard.writeText(invite.invite_url!);
                                          showToast(t('set_link_copied'), 'success');
                                          return;
                                        } catch { /* fall through to share */ }
                                      }
                                      await shareInviteLink(invite.invite_url, invite.email);
                                    }}
                                    style={styles.ghostBtn}
                                  >
                                    <Share2 color={ui.text} size={14} />
                                    <Text style={styles.ghostBtnText}>{Platform.OS === 'web' ? t('set_copy') : t('set_share')}</Text>
                                  </PressScale>
                                ) : null}
                                <PressScale
                              accessibilityRole="button"
                              accessibilityLabel={t('a11y_delete')} testID={`revoke-invite-${invite.invite_id}`} onPress={() => revokeInvite(invite)} style={styles.iconGhostBtn}>
                                  <Trash2 color={ui.danger} size={16} />
                                </PressScale>
                                </View>
                              </View>
                            ))}
                            <PressScale testID="invite-coparent" onPress={tryInviteCoparent} style={styles.expandAction}>
                              <UserPlus color={ui.text} size={18} />
                              <Text style={styles.expandActionText}>{t('set_invite_coparent')}</Text>
                            </PressScale>
                            <PressScale testID="invite-helper" onPress={() => openInvite('', 'helper')} style={styles.expandAction}>
                              <UserPlus color={ui.text} size={18} />
                              <Text style={styles.expandActionText}>{t('set_invite_helper')}</Text>
                            </PressScale>
                          </View>
                        ) : null}
                        {/* A couple, or flatmates, can put the children's side away.
                            Hidden, never deleted; on Duo it is always hidden. */}
                        {!user?.is_helper ? (
                          <ToggleRow
                            testID="settings-kids-sections"
                            tile={<IconTile bg={ui.mint}><Star color={ui.mintText} size={18} /></IconTile>}
                            title={t('set_kids_sections')}
                            subtitle={kidsOnDuo ? t('set_kids_sections_duo')
                              : kidsShown ? t('set_kids_sections_on') : t('set_kids_sections_off')}
                            on={kidsShown}
                            onPress={toggleKidsSections}
                            disabled={kidsOnDuo || kidsSaving}
                            divider={false}
                          />
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                ) : null,
                // Custody is set up on the Calendar, where its weeks are drawn;
                // this row says what it is set to and takes you there.
                groupVisible(GK.household) && canSetCustody ? (
                  <HubRow key="custody" styles={styles} ui={ui} testID="settings-custody"
                    icon={tile(ui.soft, <Home color={ui.orangeText} size={18} />)}
                    title={t('set_custody_weeks')}
                    value={custodyValue(subscription?.custody, t)}
                    onPress={() => { requestCustody(); router.push('/(tabs)/calendar'); }} />
                ) : null,
                // Handing the phone to a child lived in the More drawer; the
                // drawer is gone (2026-10-31), so it sits with the household,
                // and on each child's own page.
                groupVisible(GK.household) && canHandOver ? (
                  <HubRow key="handover" styles={styles} ui={ui} testID="settings-hand-over"
                    icon={tile(ui.mint, <Smile color={ui.mintText} size={18} />)}
                    title={t('kid_hand_over')}
                    sub={t('kid_hand_over_sub')}
                    onPress={() => setShowHandOver(true)} />
                ) : null,
                groupVisible(GK.household) ? (
                  <HubRow key="invite" styles={styles} ui={ui} testID="settings-invite"
                    icon={tile(ui.mint, <Mail color={ui.mintText} size={18} />)}
                    title={t('set_invite_someone')}
                    onPress={() => openInvite('', 'family')} />
                ) : null,
                groupVisible(GK.subscription) ? (
                  <HubRow key="plan" styles={styles} ui={ui} testID="open-pricing"
                    icon={tile(ui.orangeSoft, <Crown color={ui.orange} size={18} />)}
                    title={t('subscription')}
                    value={user?.is_admin ? t('set_admin_tester') : planLabel}
                    onPress={() => router.push('/pricing')} />
                ) : null,
              ])}
            </View>
          ) : null}

          {/* App: notifications, appearance, language, history and usage. */}
          {sectionVisible(['notifications', 'appearance', 'preferences', 'more']) ? (
            <View testID="settings-section-app" style={styles.section}>
              <Text style={styles.sectionLabel}>{t('set_section_app')}</Text>
              {panel([
                groupVisible(GK.notifications) ? (
                  <View key="notifications">
                    {groupHead('notifications',
                      tile(ui.gold, <Bell color={ui.goldText} size={18} />),
                      t('set_notifications'),
                      notificationPrefs.card_reminders ? t('set_on') : t('set_off'),
                      GK.notifications)}
                    {groupOpen('notifications', GK.notifications) ? (
                      <View style={styles.inset}>
                        <ToggleRow
                          testID="notif-push"
                          tile={<IconTile bg={ui.orangeSoft}><Bell color={ui.orange} size={18} /></IconTile>}
                          title={t('set_push_notifications')}
                          subtitle={t('set_push_notifications_sub')}
                          on={notificationPrefs.card_reminders}
                          disabled={savingNotifications}
                          onPress={() => updateNotificationPrefs({ card_reminders: !notificationPrefs.card_reminders })}
                        />
                        {/* Its own row, because it is not a daily nudge. Everything the
                            push toggle above gates is about today; this is a passport
                            expiring and a vaccination falling due — a deadline with money
                            and a cancelled holiday behind it. Somebody switching off chore
                            reminders has not asked to stop hearing about that, and until
                            now it was the same switch. */}
                        <ToggleRow
                          testID="notif-deadlines"
                          tile={<IconTile bg={ui.gold}><ShieldAlert color={ui.goldText} size={18} /></IconTile>}
                          title={t('set_deadline_alerts')}
                          subtitle={t('set_deadline_alerts_sub')}
                          on={notificationPrefs.deadline_alerts}
                          disabled={savingNotifications}
                          onPress={() => updateNotificationPrefs({ deadline_alerts: !notificationPrefs.deadline_alerts })}
                        />
                        <ToggleRow
                          testID="notif-sign"
                          tile={<IconTile bg={ui.lavender}><PenLine color={ui.lavenderText} size={18} /></IconTile>}
                          title={t('set_sign_slip_alerts')}
                          subtitle={t('set_sign_slip_alerts_sub')}
                          on={notificationPrefs.new_card_alerts}
                          disabled={savingNotifications}
                          onPress={() => updateNotificationPrefs({ new_card_alerts: !notificationPrefs.new_card_alerts })}
                        />
                        <ToggleRow
                          testID="notif-chat"
                          tile={<IconTile bg={ui.mint}><MessageSquare color={ui.mintText} size={18} /></IconTile>}
                          title={t('set_chat_alerts')}
                          subtitle={t('set_chat_alerts_sub')}
                          on={notificationPrefs.chat_messages}
                          disabled={savingNotifications}
                          onPress={() => updateNotificationPrefs({ chat_messages: !notificationPrefs.chat_messages })}
                        />
                        <ToggleRow
                          testID="notif-digest"
                          tile={<IconTile bg={ui.soft}><Mail color={ui.muted} size={18} /></IconTile>}
                          title={t('set_weekly_digest')}
                          subtitle={weeklyBrief ? t('set_weekly_digest_sub') : t('set_upgrade_to_unlock')}
                          on={weeklyBrief}
                          onPress={() => router.push('/pricing')}
                        />
                        {/* The server has had a test endpoint the whole time and the app
                            never offered a way to reach it. So "did I get no notifications
                            because there was nothing to say, or because they are broken?"
                            had no answer short of reading the code — which is exactly the
                            question that came back from a real morning. One tap settles
                            it, and it settles it on the phone that is actually in doubt. */}
                        <NavRow
                          testID="notif-send-test"
                          tile={<IconTile bg={ui.mint}><Bell color={ui.mintText} size={18} /></IconTile>}
                          title={t('set_notif_test')}
                          subtitle={t('set_notif_test_sub')}
                          right={<ChevronRight color={ui.muted} size={18} />}
                          onPress={sendTestNotification}
                          divider={false}
                        />
                        {notificationStatus ? <Text style={styles.note}>{notificationStatus}</Text> : null}
                      </View>
                    ) : null}
                  </View>
                ) : null,
                groupVisible(GK.appearance) ? (
                  <View key="appearance">
                    {groupHead('appearance',
                      tile(ui.lavender, <Moon color={ui.lavenderText} size={18} />),
                      t('set_appearance'),
                      t('set_appearance_' + appearanceMode),
                      GK.appearance)}
                    {groupOpen('appearance', GK.appearance) ? (
                      <View style={[styles.inset, styles.seg]}>
                        {(['light', 'dark', 'system'] as const).map((mode) => {
                          const active = appearanceMode === mode;
                          return (
                            <PressScale key={mode} testID={`appearance-${mode}`} onPress={() => setAppearance(mode)} style={[styles.segBtn, active && styles.segOn]}>
                              <Text style={[styles.segText, active && styles.segTextOn]}>{t('set_appearance_' + mode)}</Text>
                            </PressScale>
                          );
                        })}
                      </View>
                    ) : null}
                  </View>
                ) : null,
                // One row, no heading over it, the value shown once.
                groupVisible(GK.preferences) ? (
                  <HubRow key="lang" styles={styles} ui={ui} testID="settings-lang"
                    icon={tile(ui.mint, <Globe color={ui.mintText} size={18} />)}
                    title={t('language')}
                    value={LANG_NAMES[lang]}
                    onPress={() => setShowLang(true)} />
                ) : null,
                groupVisible(GK.more) ? (
                  <View key="more">
                    {/* "More · 1.1.0" — the least descriptive label in the app, on the
                        group holding Usage analytics, which is where the billing screen
                        lives. It also collided with the More in the tab bar: same word,
                        a different destination, one nested inside the other. A version
                        number as a subtitle says nothing about what is behind the row,
                        and the version is shown properly on the App version row inside. */}
                    <HubRow styles={styles} ui={ui} testID="settings-group-more"
                      icon={tile(ui.soft, <BarChart3 color={ui.text} size={18} />)}
                      title={t('set_tools')}
                      sub={t('set_tools_sub')}
                      open={groupOpen('more', GK.more)}
                      onPress={() => toggleGroup('more')} />
                    {groupOpen('more', GK.more) ? (
                      <View style={styles.inset}>
                        {/* The list itself lives on its own screen now, reached from the
                            Done card on Home as well as from here: what you ticked off is
                            found from the page you ticked it off on, not from Settings. */}
                        <NavRow
                          testID="settings-completed-history"
                          tile={<IconTile bg={ui.soft}><CalendarDays color={ui.text} size={18} /></IconTile>}
                          title={t('set_completed_history')}
                          subtitle={t('set_completed_history_sub')}
                          right={<ChevronRight color={ui.muted} size={18} />}
                          onPress={() => router.push('/history' as never)}
                        />
                        <NavRow
                          testID="settings-trash"
                          tile={<IconTile bg={ui.soft}><RotateCcw color={ui.text} size={18} /></IconTile>}
                          title={t('trash_settings_row')}
                          subtitle={t('trash_sub')}
                          right={<ChevronRight color={ui.muted} size={18} />}
                          onPress={() => router.push('/trash' as never)}
                        />

                        {user?.is_admin ? (
                          <NavRow
                            testID="settings-metrics"
                            tile={<IconTile bg={ui.mint}><BarChart3 color={ui.mintText} size={18} /></IconTile>}
                            title="Usage analytics"
                            subtitle="Active users & feature usage (admin)"
                            onPress={() => router.push('/metrics')}
                          />
                        ) : null}

                        {user?.is_admin ? (
                          <>
                            <NavRow
                              testID="settings-client-errors"
                              tile={<IconTile bg={ui.orangeSoft}><RotateCcw color={ui.orange} size={18} /></IconTile>}
                              title="Device errors"
                              subtitle="Failed requests from family devices (admin)"
                              right={<Chevron open={expandClientErrors} />}
                              onPress={() => {
                                setExpandClientErrors((v) => !v);
                                if (!expandClientErrors) {
                                  api.listClientErrors().then(setClientErrors).catch(() => setClientErrors([]));
                                }
                              }}
                            />
                            {expandClientErrors ? (
                              <View style={styles.expandBox}>
                                {clientErrors.length === 0 ? (
                                  <Text style={styles.emptyText}>No device errors recorded.</Text>
                                ) : clientErrors.map((e) => (
                                  <View key={e.error_id} style={{ paddingVertical: 6 }}>
                                    {/* The build is on the FIRST line, beside the
                                        platform, because it is what decides whether a row
                                        needs acting on at all. An error from an old APK
                                        and a fault on current code look identical without
                                        it — which is how three Android push failures read
                                        as a live outage on 2026-09-14, six days after the
                                        fix had shipped. */}
                                    <Text style={styles.ghostBtnText}>
                                      {`${e.name || '?'} · ${e.platform || '?'} · ${buildLabel(e)} · ${e.method || ''} ${e.endpoint}${e.status ? ` · ${e.status}` : ''}`}
                                    </Text>
                                    <Text style={[styles.emptyText, { marginTop: 2 }]} numberOfLines={2}>
                                      {`${(e.created_at || '').replace('T', ' ').slice(0, 16)} — ${e.message || ''}`}
                                    </Text>
                                  </View>
                                ))}
                              </View>
                            ) : null}
                          </>
                        ) : null}

                        <NavRow
                          tile={<IconTile bg={ui.soft}><Sparkles color={ui.text} size={18} /></IconTile>}
                          title={t('set_plan_usage')}
                          subtitle={t('set_plan_usage_sub')}
                          right={<Chevron open={expandUsage} />}
                          onPress={() => setExpandUsage((v) => !v)}
                        />
                        {expandUsage ? (
                          <View style={styles.statGrid}>
                            <StatBox label={t('set_stat_members')} value={`${memberSlotsUsed}/${memberLimit || '∞'}`} />
                            <StatBox label={t('set_stat_ai_scans')} value={aiScansStat} />
                            <StatBox label={t('set_stat_vault')} value={formatBytes(entitlements?.vault_bytes_used ?? subscription?.vault_bytes_used)} />
                            <StatBox label={t('set_stat_weekly_brief')} value={weeklyBrief ? t('set_on') : t('set_locked')} />
                            {weeklyBrief ? (
                              <View style={styles.testRow}>
                                <PressScale
                                  testID="open-sunday-brief"
                                  onPress={() => setShowSundayBrief(true)}
                                  style={styles.ghostBtnWide}
                                >
                                  <Text style={styles.ghostBtnText}>{t('sunday_brief')}</Text>
                                </PressScale>
                              </View>
                            ) : null}
                            <View style={styles.testRow}>
                              <PressScale onPress={testReminderNotification} style={styles.ghostBtnWide}><Text style={styles.ghostBtnText}>{t('set_test_reminder')}</Text></PressScale>
                              <PressScale onPress={testNewCardAlert} style={styles.ghostBtnWide}><Text style={styles.ghostBtnText}>{t('set_test_alert')}</Text></PressScale>
                            </View>
                          </View>
                        ) : null}

                        {/* App version + a way to pull the latest one in by hand.
                            Updates arrive over the air and apply on the NEXT launch, which
                            from the outside is indistinguishable from nothing happening —
                            there was no way to see which version you were on or to ask for
                            a newer one, so "is my app up to date?" had no answer. This gives
                            both: the version you are running, and a button that fetches and
                            restarts into the newest build on the spot. */}
                        <View style={styles.updateRow}>
                          <View style={{ flex: 1, minWidth: 0 }}>
                            <Text style={styles.updateTitle}>{t('set_app_version')}</Text>
                            <Text style={styles.updateVersion} numberOfLines={2}>{versionLabel}</Text>
                          </View>
                          <PressScale
                            testID="check-updates"
                            accessibilityRole="button"
                            onPress={checkForUpdates}
                            disabled={updateState === 'checking' || updateState === 'downloading'}
                            style={styles.updateBtn}
                          >
                            {updateState === 'checking' || updateState === 'downloading' ? (
                              <ActivityIndicator color={ui.orangeText} size="small" />
                            ) : (
                              <Text style={styles.updateBtnText}>{t('set_check_updates')}</Text>
                            )}
                          </PressScale>
                        </View>
                        {updateNote ? <Text style={styles.updateNote}>{updateNote}</Text> : null}
                        {/* Selectable so it can be copied into a message rather than
                            retyped from a photograph. */}
                        <Text
                          testID="update-diagnostics"
                          selectable
                          style={styles.updateDiagnostics}
                        >
                          {updateDiagnostics}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                ) : null,
              ])}
            </View>
          ) : null}

          {/* Help and privacy: where to ask, and what is yours. */}
          {sectionVisible(['help', 'privacy']) ? (
            <View testID="settings-section-help" style={styles.section}>
              <Text style={styles.sectionLabel}>{t('set_section_help')}</Text>
              {panel([
                groupVisible(GK.privacy) ? (
                  <View key="privacy">
                    <HubRow styles={styles} ui={ui} testID="settings-group-privacy"
                      icon={tile(ui.soft, <Lock color={ui.muted} size={18} />)}
                      title={t('set_privacy_security')}
                      open={groupOpen('privacy', GK.privacy)}
                      onPress={() => toggleGroup('privacy')} />
                    {groupOpen('privacy', GK.privacy) ? (
                      <View style={styles.inset}>
                        {/* Changing your password already ends other sessions, but that is the
                            wrong tool when nothing is wrong with the password — a phone left
                            somewhere, a tablet handed on. Sessions renew themselves while they
                            are used, so there has to be a way to say "not that device". */}
                        <NavRow
                          testID="sign-out-everywhere"
                          tile={<IconTile bg={ui.soft}><LogOut color={ui.muted} size={18} /></IconTile>}
                          title={t('set_sign_out_everywhere')}
                          subtitle={t('set_sign_out_everywhere_sub')}
                          right={<ChevronRight color={ui.muted} size={18} />}
                          onPress={async () => {
                            try {
                              const r = await api.signOutEverywhere();
                              showToast(t('set_signed_out_everywhere', { n: r.ended }), 'success');
                            } catch (e: any) {
                              showToast(apiErrorText(e, t, 'set_please_try_again'), 'error');
                            }
                          }}
                        />
                        <NavRow
                          testID="settings-terms"
                          tile={<IconTile bg={ui.orangeSoft}><FileText color={ui.orange} size={18} /></IconTile>}
                          title={t('acc_terms')}
                          onPress={() => router.push('/terms')}
                        />
                        <NavRow
                          testID="settings-privacy-policy"
                          tile={<IconTile bg={ui.orangeSoft}><ShieldCheck color={ui.orange} size={18} /></IconTile>}
                          title={t('acc_privacy')}
                          onPress={() => router.push('/privacy')}
                          divider={false}
                        />
                      </View>
                    ) : null}
                  </View>
                ) : null,
                groupVisible(GK.help) ? (
                  <View key="help">
                    <HubRow styles={styles} ui={ui} testID="settings-group-help"
                      icon={tile(ui.soft, <MessageCircle color={ui.muted} size={18} />)}
                      title={t('set_help_support')}
                      open={groupOpen('help', GK.help)}
                      onPress={() => toggleGroup('help')} />
                    {groupOpen('help', GK.help) ? (
                      <View style={styles.inset}>
                        {/* The form opens here. It lived on the Account screen,
                            reached by a flag from this row; since 2026-10-31 it
                            is said once, where Help and support is. */}
                        <NavRow
                          testID="settings-contact-support"
                          tile={<IconTile bg={ui.orangeSoft}><LifeBuoy color={ui.orange} size={18} /></IconTile>}
                          title={t('acc_contact_support')}
                          onPress={() => setShowSupport(true)}
                        />
                        <NavRow
                          testID="settings-send-feedback"
                          tile={<IconTile bg={ui.lavender}><MessageSquareHeart color={ui.lavenderText} size={18} /></IconTile>}
                          title={t('fb_title')}
                          subtitle={t('fb_more_sub')}
                          onPress={() => setShowFeedback(true)}
                        />
                        <NavRow
                          testID="settings-replay-setup"
                          tile={<IconTile bg={ui.orangeSoft}><Sparkles color={ui.orange} size={18} /></IconTile>}
                          title={t('set_replay_setup')}
                          subtitle={t('set_replay_setup_sub')}
                          right={<ChevronRight color={ui.muted} size={18} />}
                          onPress={() => router.push('/onboarding')}
                        />
                        <NavRow
                          testID="settings-rate-app"
                          tile={<IconTile bg={ui.mint}><Star color={ui.mintText} size={18} /></IconTile>}
                          title={t('set_rate_app')}
                          subtitle={t('set_rate_app_sub')}
                          onPress={() => { openReview().catch(() => undefined); }}
                          divider={false}
                        />
                      </View>
                    ) : null}
                  </View>
                ) : null,
              ])}
            </View>
          ) : null}

          {/* Logout */}
          <PressScale testID="logout" onPress={doLogout} style={styles.logoutBtn}>
            <LogOut color={ui.danger} size={20} />
            <Text style={styles.logoutText}>{t('log_out')}</Text>
          </PressScale>

          <View style={{ height: 70 }} />
      </TabScreen>

      <LanguageModal visible={showLang} onClose={() => setShowLang(false)} />
      <SupportSheet visible={showSupport} onClose={() => setShowSupport(false)} />
      <FeedbackSheet visible={showFeedback} onClose={() => setShowFeedback(false)} />
      <HandOverSheet visible={showHandOver} onClose={() => setShowHandOver(false)} />
      <KeyboardAwareBottomSheet visible={showInvite} onClose={() => setShowInvite(false)} contentStyle={styles.sheet}>
        <View style={styles.sheetHeader}>
          <Text style={styles.sheetTitle}>
            {/* Three modes, three titles. This had two, so a grandparent or
                carer being invited as a helper was headed "Invite co-parent" —
                read by the parent sending it as though they were handing over
                a co-parent's access, which a helper account deliberately
                does not have. */}
            {inviteMode === 'family'
              ? t('set_send_invite_title')
              : inviteMode === 'helper'
                ? t('set_invite_helper_title')
                : t('set_invite_coparent')}
          </Text>
          <PressScale
                  accessibilityRole="button"
                  accessibilityLabel={t('close')} testID="close-invite" onPress={() => setShowInvite(false)} style={styles.iconBtn}>
            <X color={ui.text} size={22} />
          </PressScale>
        </View>
        <Text style={styles.sheetHelp}>{t('set_invite_help')}</Text>

        {/* Method selector: Email · Phone · Link — three distinct paths. */}
        <View style={styles.inviteMethodRow}>
          {([
            { key: 'email', icon: Mail, label: t('set_invite_via_email') },
            { key: 'phone', icon: MessageSquare, label: t('set_invite_via_phone') },
            { key: 'link', icon: Link2, label: t('set_invite_via_link') },
          ] as const).map((m) => {
            const active = inviteMethod === m.key;
            const Icon = m.icon;
            return (
              <PressScale
                key={m.key}
                testID={`invite-method-${m.key}`}
                onPress={() => { setInviteMethod(m.key); setInviteResult(null); setInviteError(false); setLastInviteUrl(null); }}
                style={[styles.inviteMethodBtn, active && styles.inviteMethodBtnActive]}
              >
                <Icon color={active ? ui.bg : ui.muted} size={18} />
                <Text style={[styles.inviteMethodLabel, { color: active ? ui.bg : ui.muted }]}>{m.label}</Text>
              </PressScale>
            );
          })}
        </View>

        {inviteMethod === 'email' ? (
          <>
            <TextInput
              testID="invite-email"
              value={inviteEmail}
              onChangeText={setInviteEmail}
              placeholder={t('set_email_placeholder')}
              placeholderTextColor={ui.muted}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              style={styles.input}
              returnKeyType="send"
              onSubmitEditing={sendEmailInvite}
            />
            <Text style={styles.inviteHint}>{t('set_invite_email_hint')}</Text>
          </>
        ) : inviteMethod === 'phone' ? (
          <>
            <TextInput
              testID="invite-phone"
              value={invitePhone}
              onChangeText={setInvitePhone}
              placeholder={t('set_phone_placeholder')}
              placeholderTextColor={ui.muted}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="phone-pad"
              style={styles.input}
              returnKeyType="send"
              onSubmitEditing={sendPhoneInvite}
            />
            <Text style={styles.inviteHint}>{t('set_invite_phone_hint')}</Text>
          </>
        ) : (
          <>
            <TextInput
              testID="invite-label" returnKeyType="done" onSubmitEditing={() => shareNewLink()}
              value={inviteLabel}
              onChangeText={setInviteLabel}
              placeholder={t('set_invite_link_for_ph')}
              placeholderTextColor={ui.muted}
              autoCapitalize="words"
              autoCorrect={false}
              style={styles.input}
              maxLength={48}
            />
            <Text style={styles.inviteHint}>{t('set_invite_link_hint')}</Text>
          </>
        )}

        {/* The handover. An adult invitation cannot be sent without one — the
            ask that names nothing is the ask that left 90 of 92 households
            with a single adult. A teen invitation is not a co-parent handover,
            so it is not offered there. */}
        <View style={styles.handoverBlock}>
          <HandoverPicker
            value={handoverCardId}
            onChange={(id) => { setHandoverCardId(id); setInviteError(false); setInviteResult(null); }}
          />
        </View>

        {inviteMode === 'family' ? (
          <>
            <TextInput
              testID="invite-role"
              value={inviteRole}
              onChangeText={setInviteRole}
              placeholder={t('set_invite_role_ph')}
              placeholderTextColor={ui.muted}
              autoCapitalize="words"
              autoCorrect={false}
              style={styles.input}
              returnKeyType={inviteMethod === 'email' ? 'send' : 'done'}
              onSubmitEditing={inviteMethod === 'email' ? sendEmailInvite : undefined}
              maxLength={32}
            />
            <Text style={styles.inviteHint}>{t('set_invite_role_hint')}</Text>
          </>
        ) : null}

        {inviteResult ? (
          <Text style={[styles.note, inviteError && { color: ui.danger }]}>{inviteResult}</Text>
        ) : null}
        {inviteError && lastInviteUrl ? (
          <PressScale testID="invite-share-fallback" onPress={() => shareInviteLink(lastInviteUrl, null)} style={styles.expandAction}>
            <Share2 color={ui.text} size={18} />
            <Text style={styles.expandActionText}>{t('set_share_invite_link')}</Text>
          </PressScale>
        ) : null}

        <View style={styles.sheetFooter}>
          <PressScale onPress={() => setShowInvite(false)} style={styles.cancelBtn}>
            <Text style={styles.cancelText}>{t('cancel')}</Text>
          </PressScale>
          <PressScale
            testID="send-invite"
            onPress={inviteMethod === 'email' ? sendEmailInvite : inviteMethod === 'phone' ? sendPhoneInvite : shareNewLink}
            disabled={sending || (inviteMethod === 'email' && !inviteEmail.trim()) || (inviteMethod === 'phone' && !invitePhone.trim())}
            style={[styles.primaryButton, (sending || (inviteMethod === 'email' && !inviteEmail.trim()) || (inviteMethod === 'phone' && !invitePhone.trim())) && { opacity: 0.5 }]}
          >
            {inviteMethod === 'link' ? <Share2 color="#FFFFFF" size={18} /> : <Send color="#FFFFFF" size={18} />}
            <Text style={styles.primaryButtonText}>
              {sending ? t('set_sending') : inviteMethod === 'email' ? t('set_send_invite') : inviteMethod === 'phone' ? t('set_invite_send_text') : t('set_invite_share_link_cta')}
            </Text>
          </PressScale>
        </View>
      </KeyboardAwareBottomSheet>

      <SundayBriefModal visible={showSundayBrief} onClose={() => setShowSundayBrief(false)} />

      <AppToast visible={Boolean(toast)} message={toast?.message || null} tone={toast?.tone || 'info'} />
    </SwipeableTabView>
  );
}

const createStyles = (ui: UIColors) => StyleSheet.create({
  container: { flex: 1, backgroundColor: ui.bg },
  scroll: { paddingHorizontal: 20, paddingTop: 8, paddingBottom: 60 },
  headerGap: { marginTop: 18 },

  profileCard: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, backgroundColor: ui.soft, borderColor: ui.soft },
  avatar: { width: 54, height: 54, borderRadius: 99, borderWidth: 3, borderColor: ui.card, backgroundColor: ui.orangeDeep, alignItems: 'center', justifyContent: 'center' },
  avatarImg: { width: 54, height: 54, borderRadius: 99, borderWidth: 3, borderColor: ui.card },
  // The tone's ink on its tint, like every other avatar in the app: a white
  // letter on the ink reads in light mode and fails in dark, where the inks
  // are pale.
  avatarText: { fontFamily: 'Figtree_800ExtraBold', fontSize: 22 },
  profileName: { color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 18 },
  profileEmail: { color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 13, marginTop: 1 },
  profileLink: { color: ui.orangeText, fontFamily: 'Figtree_800ExtraBold', fontSize: 13, marginTop: 3 },
  adminBadge: { flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 6, alignSelf: 'flex-start', backgroundColor: ui.orangeSoft, paddingHorizontal: 9, paddingVertical: 4, borderRadius: 99 },
  adminBadgeText: { color: ui.orangeText, fontFamily: 'Figtree_800ExtraBold', fontSize: 11 },

  sectionGap: { marginTop: 18, marginBottom: 4 },
  section: { marginTop: 14, gap: 6 },
  sectionLabel: { color: ui.muted, fontFamily: 'Figtree_800ExtraBold', fontSize: 12.5, letterSpacing: 0.4, textTransform: 'uppercase', paddingLeft: 4 },
  panel: { paddingHorizontal: 14, paddingVertical: 2 },
  hubRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 11 },
  hubTitle: { color: ui.text, fontFamily: 'Figtree_700Bold', fontSize: 15.5 },
  hubSub: { color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 12.5, marginTop: 1 },
  hubValue: { color: ui.muted, fontFamily: 'Figtree_600SemiBold', fontSize: 14, maxWidth: '42%', flexShrink: 1, textAlign: 'right' },
  inset: { paddingBottom: 8 },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    backgroundColor: ui.soft,
    borderRadius: 14,
    paddingHorizontal: 13,
    paddingVertical: 11,
  },
  searchInput: {
    flex: 1,
    color: ui.text,
    fontFamily: 'Figtree_500Medium',
    fontSize: 15,
    padding: 0,
  },
  seg: { flexDirection: 'row', gap: 2, padding: 3, borderRadius: 14, backgroundColor: ui.soft, marginBottom: 12 },
  segBtn: { flex: 1, height: 36, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  segOn: { backgroundColor: ui.card, borderWidth: 1, borderColor: ui.line },
  segText: { fontFamily: 'Figtree_700Bold', fontSize: 14, color: ui.muted },
  segTextOn: { color: ui.text, fontFamily: 'Figtree_800ExtraBold' },

  expandBox: { paddingBottom: 10, gap: 2 },
  expandAction: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, marginTop: 10, paddingVertical: 12, borderRadius: 14, borderWidth: 1, borderColor: ui.line, backgroundColor: ui.soft },
  expandActionText: { color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 14 },
  // Name on its own line, the actions under it: side by side, three buttons
  // left the address and role unreadable ("co…", or just "(" in French).
  inviteRow: { gap: 8, paddingVertical: 4 },
  inviteActions: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  ghostBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, borderWidth: 1, borderColor: ui.line, backgroundColor: ui.soft, borderRadius: 99, paddingHorizontal: 12, paddingVertical: 8 },
  historyBtnRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  historyDeleteBtn: { padding: 8, borderRadius: 99, borderWidth: 1, borderColor: ui.line, backgroundColor: ui.soft },
  iconGhostBtn: { alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: ui.line, backgroundColor: ui.soft, borderRadius: 99, width: 34, height: 34, marginLeft: 8 },
  ghostBtnWide: { flex: 1, alignItems: 'center', borderWidth: 1, borderColor: ui.line, backgroundColor: ui.soft, borderRadius: 12, paddingVertical: 11 },
  ghostBtnText: { color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 12.5 },

  note: { color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 13, lineHeight: 19, marginTop: 10 },
  emptyText: { color: ui.muted, fontFamily: 'Figtree_600SemiBold', fontSize: 13, lineHeight: 19, paddingVertical: 8 },

  statGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, paddingTop: 4, paddingBottom: 10 },
  testRow: { flexDirection: 'row', gap: 10, width: '100%', marginTop: 2 },

  updateRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  updateTitle: { color: ui.text, fontFamily: 'Figtree_700Bold', fontSize: 14 },
  updateVersion: { color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 12.5, marginTop: 3 },
  updateBtn: { paddingHorizontal: 14, paddingVertical: 10, borderRadius: 999, borderWidth: 1, borderColor: ui.orange, minWidth: 104, alignItems: 'center' },
  updateBtnText: { color: ui.orangeText, fontFamily: 'Figtree_800ExtraBold', fontSize: 13 },
  updateNote: { color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 12.5, lineHeight: 18, marginTop: 10 },
  updateDiagnostics: { color: ui.muted, fontFamily: 'Figtree_400Regular', fontSize: 11, lineHeight: 16, marginTop: 8, opacity: 0.85 },
  logoutBtn: { marginTop: 26, minHeight: 54, borderRadius: 99, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 9, backgroundColor: ui.dangerSoft },
  logoutText: { color: ui.danger, fontFamily: 'Figtree_800ExtraBold', fontSize: 16 },

  handoverBlock: { marginTop: 6, marginBottom: 2 },
  sheet: { backgroundColor: ui.card, borderTopLeftRadius: 30, borderTopRightRadius: 30, borderWidth: 1, borderColor: ui.line, padding: 24, paddingBottom: 120 },
  sheetHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 },
  sheetTitle: { color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 24 },
  iconBtn: { width: 42, height: 42, borderRadius: 9999, borderWidth: 1, borderColor: ui.line, alignItems: 'center', justifyContent: 'center' },
  sheetHelp: { color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 15, lineHeight: 22, marginBottom: 18 },
  input: { borderWidth: 1, borderColor: ui.line, borderRadius: 18, paddingHorizontal: 16, paddingVertical: 14, fontFamily: 'Figtree_500Medium', fontSize: 16, color: ui.text, backgroundColor: ui.soft },
  inviteMethodRow: { flexDirection: 'row', gap: 8, marginBottom: 16 },
  inviteMethodBtn: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 11, borderRadius: 14, borderWidth: 1, borderColor: ui.line, backgroundColor: ui.soft },
  inviteMethodBtnActive: { backgroundColor: ui.text, borderColor: ui.text },
  inviteMethodLabel: { fontFamily: 'Figtree_700Bold', fontSize: 13 },
  inviteHint: { color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 13, lineHeight: 19, marginTop: 10 },
  sheetFooter: { flexDirection: 'row', gap: 12, marginTop: 18 },
  cancelBtn: { flex: 1, minHeight: 54, borderRadius: 99, borderWidth: 1, borderColor: ui.line, alignItems: 'center', justifyContent: 'center' },
  cancelText: { color: ui.muted, fontFamily: 'Figtree_800ExtraBold', fontSize: 15 },
  primaryButton: { flex: 1, minHeight: 54, borderRadius: 99, paddingHorizontal: 18, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 9, backgroundColor: ui.orangeDeep },
  primaryButtonText: { color: '#FFFFFF', fontFamily: 'Figtree_800ExtraBold', fontSize: 15 },

  expSummary: { borderRadius: 14, backgroundColor: ui.soft, padding: 12, gap: 6, marginBottom: 6 },
  expSumRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  expSumName: { color: ui.text, fontFamily: 'Figtree_700Bold', fontSize: 14 },
  expSumAmt: { color: ui.orangeText, fontFamily: 'Figtree_800ExtraBold', fontSize: 14 },
  expCatRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 12 },
  expCatChip: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 99, borderWidth: 1, borderColor: ui.line, backgroundColor: ui.soft },
  expCatChipActive: { backgroundColor: ui.gold, borderColor: ui.goldText },
  expCatChipText: { color: ui.muted, fontFamily: 'Figtree_700Bold', fontSize: 13 },
  expCatChipTextActive: { color: ui.goldText },
});
