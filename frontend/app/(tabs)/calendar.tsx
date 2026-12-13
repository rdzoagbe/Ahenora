import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, AppState, Linking, Platform, Pressable, StyleSheet, Switch, Text, TextInput, useWindowDimensions, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import * as Google from 'expo-auth-session/providers/google';
import * as AuthSession from 'expo-auth-session';
import * as WebBrowser from 'expo-web-browser';
import { googleClientIds } from '../../src/googleClientIds';
import { GoogleSignin } from '@react-native-google-signin/google-signin';
import { CalendarDays, Car, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Clock, ExternalLink, Eye, Gift, Lock, MapPin, Plus, Trash2, User, Users, Video, X, Pencil } from 'lucide-react-native';

import { SwipeableTabView } from '../../src/components/SwipeableTabView';
import KeyboardAwareBottomSheet from '../../src/components/KeyboardAwareBottomSheet';
import { CARPOOL_DAYS, carpoolReady, normaliseCarpoolTime, sortCarpools } from '../../src/carpool';
import { refreshOutcome } from '../../src/refreshOutcome';
import { webConfirm } from '../../src/confirm';
import { PressScale } from '../../src/components/PressScale';
import { logger } from '../../src/logger';
import { apiErrorText } from '../../src/apiError';
import { TabScreen } from '../../src/components/TabScreen';
import { Card as KitCard, IconTile, ScreenHeader, UI, useUI, UIColors } from '../../src/components/Kit';
import { useStore } from '../../src/store';
import { useKidsSectionsHidden } from '../../src/kidsSections';
import { api, logEvent, CalendarImportResult, Card, Carpool, FamilyMember, GiftPot } from '../../src/api';
import { PersonAvatar } from '../../src/components/PersonAvatar';
import { personTone } from '../../src/homeFamily';
import { calendarPeople, dayTones, firstNameOf, isTheirs, onlyTheirs } from '../../src/calendarPeople';
import { isEarlier, minutesUntil, nextAfter, nowIndex, to24, untilParts, weekRangeLabel } from '../../src/agendaDay';
import { usePremiumGate, LockBadge, PremiumPreviewBanner } from '../../src/components/PremiumGate';
import { AddCardModal } from '../../src/components/AddCardModal';
import AppToast from '../../src/components/AppToast';
import { ReviewImportSheet } from '../../src/components/ReviewImportSheet';
import { setSelectedCalendarDay } from '../../src/calendarSelection';
import { useToast } from '../../src/hooks/useToast';
import { localeFor, isoWeek, custodyIsOurs, buildMonthDays } from '../../src/utils/date';
import { glyphFor } from '../../src/cardIcons';
import { sendLocalNotification, syncCalendarNightly } from '../../src/notifications';
import { cleanText, openExternal, parseDescription } from '../../src/eventDescription';
import { SECTION_ART } from '../../src/sectionArt';

WebBrowser.maybeCompleteAuthSession();

const GOOGLE_CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events.readonly';

// Microsoft/Outlook import via expo-auth-session (public-client PKCE, no secret).
// Client ID is public (ships in the app, like the Google IDs); env override wins.
const MS_CLIENT_ID =
  process.env.EXPO_PUBLIC_MICROSOFT_CLIENT_ID?.trim() || 'd9a47680-a27e-4b02-8013-bd946c099f9e';
const MS_DISCOVERY = {
  authorizationEndpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
  tokenEndpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
};
const MS_SCOPES = ['openid', 'profile', 'email', 'offline_access', 'Calendars.Read', 'User.Read'];

// Morning auto-sync: at most once a day, and only on the first open from 7am
// local onwards, so the calendar is already pulled in when someone looks in
// the morning. A true 7am-while-closed fetch is not possible — the app keeps
// no server-side calendar credentials (offlineAccess: false) and mobile OSes
// do not grant reliable scheduled background execution — so this fires on the
// first morning open instead, which is when a person actually looks. The seen
// set remembers which upcoming items were already surfaced so "new on your
// agenda" only fires for genuinely new events, never on an idempotent re-pull.
const AUTOSYNC_DAY_KEY = 'coo_cal_autosync_day';   // YYYY-MM-DD of the last morning pull
const CAL_SEEN_KEY = 'coo_cal_seen_ids';
const MORNING_HOUR = 7;
// Week or month, as last chosen on this device.
const CAL_VIEW_KEY = 'coo_cal_view';

function localDayKey(date: Date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function startOfLocalDay(date: Date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

function dateKey(date: Date) {
  const d = startOfLocalDay(date);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function cardDateKey(card: Card) {
  if (!card.due_date) return '';
  return dateKey(new Date(card.due_date));
}

function timeParts(value?: string | null, timeSet?: boolean | null) {
  if (!value) return { time: '', ampm: '' };
  // A day, not a moment: no clock to show. (An imported all-day event used to
  // read "5:00 AM" in Montreal and "1:00 PM" in Paris.)
  if (timeSet === false) return { time: '', ampm: '' };
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { time: '', ampm: '' };
  let h = date.getHours();
  const m = date.getMinutes();
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12;
  if (h === 0) h = 12;
  return { time: `${h}:${String(m).padStart(2, '0')}`, ampm };
}

function groupByDay(cards: Card[], selectedDay: string | null) {
  const groups: Record<string, Card[]> = {};
  cards.forEach((card) => {
    const key = cardDateKey(card);
    if (!key) return;
    if (selectedDay && key !== selectedDay) return;
    groups[key] = groups[key] || [];
    groups[key].push(card);
  });

  return Object.keys(groups)
    .sort()
    .map((day) => ({
      day,
      // An all-day event leads its day: it has a day and no moment, and the
      // hour it is stored at (noon) used to drop it between the morning and
      // the afternoon, under the "Now" line with what had gone by.
      items: groups[day].sort((a, b) => {
        const allA = a.time_set === false ? 0 : 1;
        const allB = b.time_set === false ? 0 : 1;
        if (allA !== allB) return allA - allB;
        return new Date(a.due_date || '').getTime() - new Date(b.due_date || '').getTime();
      }),
    }));
}

export default function Calendar() {
  const { t, lang, dataVersion, user, subscription, refreshSubscription, custodyRequested, clearCustodyRequest, openQuickAdd } = useStore();
  const { toast, showToast } = useToast();
  const { isLocked, promptUpgrade } = usePremiumGate();
  const router = useRouter();
  const carpoolLocked = isLocked('carpool');
  // Custody and carpool are the children's side; on Duo (or when the
  // household put that side away) they are not shown. Nothing is deleted.
  const kidsHidden = useKidsSectionsHidden();
  const { width: windowWidth } = useWindowDimensions();

  // Alternating custody (garde alternée). The config lives on the subscription
  // payload; parents (never helpers/teens, matching the server's write gate)
  // set it, and it tints whose ISO week it is across the month.
  const custody = subscription?.custody;
  const custodyOn = !!custody?.enabled && !kidsHidden;
  const isParent = !!user && !user.is_helper && !user.is_teen;
  const [custodyOpen, setCustodyOpen] = useState(false);
  const [custEnabled, setCustEnabled] = useState(false);
  const [custWeeks, setCustWeeks] = useState<'even' | 'odd'>('even');
  const [custLabel, setCustLabel] = useState('');
  const [custSaving, setCustSaving] = useState(false);

  const openCustody = useCallback(() => {
    const c = subscription?.custody;
    setCustEnabled(!!c?.enabled);
    setCustWeeks(c?.our_weeks === 'odd' ? 'odd' : 'even');
    setCustLabel(c?.away_label || '');
    setCustodyOpen(true);
  }, [subscription]);

  const saveCustody = useCallback(async () => {
    setCustSaving(true);
    try {
      await api.setCustody({ enabled: custEnabled, our_weeks: custWeeks, away_label: custLabel.trim() });
      await refreshSubscription();
      setCustodyOpen(false);
      showToast(t('custody_saved'));
    } catch (e) {
      logger.warn('save custody failed:', e);
      showToast(t('cal_try_again_moment'));
    } finally {
      setCustSaving(false);
    }
  }, [custEnabled, custWeeks, custLabel, refreshSubscription, showToast, t]);
  const [cards, setCards] = useState<Card[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<CalendarImportResult | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  // How many proposed events are waiting. Without this the review list is
  // something you have to remember exists: the scan sheet says "head to your
  // Calendar", and the calendar said nothing when you got there.
  const [pendingCount, setPendingCount] = useState(0);
  // Shown after the morning auto-pull: a quiet, dismissible note that the day
  // came in on its own, with a nudge to the Import button to double-check.
  const [morningNotice, setMorningNotice] = useState(false);
  // Lets the user back out of a sync that is taking too long. The in-flight
  // request is allowed to finish server-side (the import is an idempotent
  // upsert, so a late completion is harmless), but once cancelled its result
  // is ignored and the screen is handed straight back — no more staring at a
  // spinner with no way out.
  // A generation counter, not a flag. With a single boolean, kicking off a
  // second import reset it — so the import the user had just CANCELLED
  // sailed through its own check, announced 'synced', and cleared the
  // spinner while the new one was still running. Each run keeps its own
  // number and only acts if it is still the current one.
  const syncGenRef = useRef(0);
  const [calendarSyncStatus, setCalendarSyncStatus] = useState<string | null>(null);
  const cancelSync = useCallback(() => {
    syncGenRef.current += 1;
    setSyncing(false);
    setCalendarSyncStatus(null);
    logEvent('calendar_import_cancelled');
  }, []);
  // Guards the prerender — see the comment above the early return below.
  const [mounted, setMounted] = useState(Platform.OS !== 'web');
  useEffect(() => { setMounted(true); }, []);

  const [activeMonth, setActiveMonth] = useState(() => new Date());
  const [selectedDay, setSelectedDay] = useState<string | null>(dateKey(new Date()));
  // Publish the selection so the tab-bar "+" can prefill the day being looked
  // at instead of today, and clear it on unmount so "+" elsewhere in the app
  // never inherits a stale date from a screen nobody is on.
  useEffect(() => {
    setSelectedCalendarDay(selectedDay);
    return () => setSelectedCalendarDay(null);
  }, [selectedDay]);


  // Read by handleRefresh for its "before" snapshot. Refs rather than deps:
  // putting cards in the callback's dependency list would rebuild the handler
  // on every load, and the RefreshControl would take a new function mid-pull.
  const cardsRef = useRef<Card[]>([]);
  const pendingRef = useRef(0);

  const refreshPending = useCallback(async (): Promise<number | null> => {
    try {
      const out = await api.listEventCandidates();
      setPendingCount(out.count);
      return out.count;
    } catch {
      // Best effort: a count that fails to load must never break the calendar.
      setPendingCount(0);
      // null, not 0: "we could not ask" is not "there is nothing waiting", and
      // reporting it as nothing would announce that a queue had emptied.
      return null;
    }
  }, []);
  useEffect(() => { cardsRef.current = cards; }, [cards]);
  useEffect(() => { pendingRef.current = pendingCount; }, [pendingCount]);

  const [selectedCard, setSelectedCard] = useState<Card | null>(null);
  // The day, and possibly the one thing, a tapped notification was about.
  // "Tomorrow: 3 things planned" opened on TODAY — the single day the message
  // is not about — so the reader arrived and saw none of what they had just
  // been told. The dateKey format here and the one the server sends are both
  // YYYY-MM-DD in the household's own timezone.
  const { day: notifiedDay, cardId: notifiedCardId } =
    useLocalSearchParams<{ day?: string; cardId?: string }>();
  const openedFromNotification = useRef<string | null>(null);
  // Go to the day a notification named, and open the one thing on it when the
  // message was about one thing. The day is applied before the cards arrive —
  // it needs no data — while the card waits for the list it must be found in.
  //
  // Spent once honoured, latch released only when the parameter is gone: the
  // same shape as the Vault and the Kitchen, so a second tap on the same
  // reminder opens it again rather than silently doing nothing.
  useEffect(() => {
    if (!notifiedDay && !notifiedCardId) {
      openedFromNotification.current = null;
      return;
    }
    const key = notifiedDay || notifiedCardId || '';
    if (openedFromNotification.current === key) return;
    if (notifiedDay) setSelectedDay(notifiedDay);
    if (!notifiedCardId) {
      openedFromNotification.current = key;
      router.setParams({ day: undefined });
      return;
    }
    if (loading) return;
    const found = cards.find((c) => c.card_id === notifiedCardId);
    // Not finding it is not an error: it can be completed or deleted between
    // the evening it was announced and the morning it is tapped.
    if (!found) return;
    openedFromNotification.current = key;
    setSelectedCard(found);
    router.setParams({ day: undefined, cardId: undefined });
  }, [notifiedDay, notifiedCardId, loading, cards, router]);
  // Gift pots keyed by the birthday card they belong to, so a BIRTHDAY row can
  // show its pot's progress inline without a per-row fetch.
  const [giftPotByCard, setGiftPotByCard] = useState<Record<string, GiftPot>>({});
  // The card being edited. Until now a card could not be corrected at all -
  // a typo, a date that moved, the wrong person - short of deleting it and
  // starting again, which took its history with it.
  const [editing, setEditing] = useState<Card | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [carpools, setCarpools] = useState<Carpool[]>([]);
  const [carpoolOpen, setCarpoolOpen] = useState(false);
  const [cpTitle, setCpTitle] = useState('');
  const [cpDay, setCpDay] = useState<string>('monday');
  const [cpTime, setCpTime] = useState('08:00');
  const [cpDriver, setCpDriver] = useState('');
  const [cpKids, setCpKids] = useState<string[]>([]);
  const [cpNotes, setCpNotes] = useState('');
  const [cpSaving, setCpSaving] = useState(false);
  const [childNames, setChildNames] = useState<Set<string>>(new Set());
  // The set above is lowercased for matching. The carpool sheet offers the
  // children as chips, and a chip has to read the way the name was typed.
  const [kidNames, setKidNames] = useState<string[]>([]);
  // Everyone in the household, for the row of faces above the month and for
  // the colour each person's events wear — the same colour they have on Home.
  const [members, setMembers] = useState<FamilyMember[]>([]);
  // One person's calendar, or everyone's. A choice for this visit only: it
  // narrows what is shown and never what is stored.
  const [personId, setPersonId] = useState<string | null>(null);
  const [importPickerOpen, setImportPickerOpen] = useState(false);
  const [shareCounts, setShareCounts] = useState<{ shared_out: number; shared_in: number; private: number } | null>(null);
  // Collapsed by default: a family sharing twenty items would otherwise put
  // a list between the month and the carpools.
  const [shareExpanded, setShareExpanded] = useState(false);
  // The agenda panel: "My agenda" (my own events) vs "Shared agenda" (the whole
  // shared pool — what I shared and what a co-parent shared). Both derive from
  // the calendar's own `cards`, split by whether an item was shared to me.
  const [agendaTab, setAgendaTab] = useState<'mine' | 'shared'>('mine');
  const [makingPrivate, setMakingPrivate] = useState<string | null>(null);
  // Week or month. The page opens on the week (Roland, 2026-11-22): a strip
  // of seven days leaves room for today's events on the first screen, where
  // the month grid used to fill it. The month is one tap away, and whichever
  // was last chosen is what the page opens on next time.
  const [viewMode, setViewMode] = useState<'month' | 'week'>('week');
  useEffect(() => {
    AsyncStorage.getItem(CAL_VIEW_KEY)
      .then((v) => { if (v === 'month' || v === 'week') setViewMode(v); })
      .catch(() => undefined);
  }, []);
  const toggleView = () => {
    setViewMode((v) => {
      const next = v === 'week' ? 'month' : 'week';
      AsyncStorage.setItem(CAL_VIEW_KEY, next).catch(() => undefined);
      return next;
    });
  };
  // Whose agenda: the sheet behind the faces beside the day's name.
  const [peopleOpen, setPeopleOpen] = useState(false);
  // The minute, for the "Now" line and "in 1 h 20". Re-read each minute.
  // On the minute rather than sixty seconds from whenever the page mounted
  // (which left the line up to a minute behind), and again when the app
  // comes back from the background, where timers do not run.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let every: ReturnType<typeof setInterval> | undefined;
    const first = setTimeout(() => {
      setNow(new Date());
      every = setInterval(() => setNow(new Date()), 60_000);
    }, 60_000 - (Date.now() % 60_000) + 50);
    const back = AppState.addEventListener('change', (state) => {
      if (state === 'active') setNow(new Date());
    });
    return () => {
      clearTimeout(first);
      if (every) clearInterval(every);
      back.remove();
    };
  }, []);
  // Add an event to the day the calendar is already on, instead of leaving for
  // the Feed to capture it — the gesture everyone expects here.
  const [addOpen, setAddOpen] = useState(false);
  const [addDraft, setAddDraft] = useState<{ transcript: string; type: Card['type']; title: string; description: string; assignee: string; due_date: string } | null>(null);
  const handledCalendarResponseRef = useRef(false);


  // On the web, Google checks the redirect_uri against the console's allow-list.
  // Without one set here, expo-auth-session generated a default (the bare
  // origin) that isn't registered, so calendar sync failed with
  // redirect_uri_mismatch — while native worked (it uses the app scheme). Reuse
  // the SAME 'oauthredirect' URL that web Google sign-in already uses and that
  // is therefore already registered; native keeps its default (undefined).
  const webCalendarRedirect = useMemo(
    () => (Platform.OS === 'web'
      ? AuthSession.makeRedirectUri({ scheme: 'householdcoo', path: 'oauthredirect' })
      : undefined),
    [],
  );
  // Every platform's own client id, always present. This used to pass only the
  // web and Android ids and add the iOS one when the environment had it — and
  // the environment that builds over-the-air updates never did, because until
  // 2026-09-07 no OTA had ever reached an iPhone. That day one did, and this
  // hook was called on iOS with no `iosClientId` and no `clientId`, so
  // expo-auth-session's invariant threw INSIDE RENDER. Every iOS user who
  // opened the calendar got the error boundary instead of the calendar.
  //
  // The ids live in one module now, each platform's own, with the environment
  // still winning when set. See src/googleClientIds.ts.
  // The two ids the rest of this file still names directly (sync, token
  // exchange, the settings row) — same source, so they cannot disagree.
  const { webClientId, androidClientId, iosClientId } = googleClientIds();
  // Availability is a pre-flight check for the sheet, never a reason to skip
  // the hook above: the hook must run with a full config on every render.
  const googleCalendarAvailable = Platform.OS !== 'ios' || Boolean(iosClientId);
  const [calendarRequest, calendarResponse, promptCalendarAsync] = Google.useAuthRequest({
    ...googleClientIds(),
    scopes: ['openid', 'profile', 'email', GOOGLE_CALENDAR_SCOPE],
    redirectUri: webCalendarRedirect,
  });

  const msRedirectUri = useMemo(() => AuthSession.makeRedirectUri({ scheme: 'householdcoo', path: 'auth' }), []);
  const [msRequest, msResponse, msPromptAsync] = AuthSession.useAuthRequest(
    { clientId: MS_CLIENT_ID, scopes: MS_SCOPES, redirectUri: msRedirectUri, usePKCE: true },
    MS_DISCOVERY,
  );
  const handledMsResponseRef = useRef(false);

  const ui = useUI();
  const styles = useMemo(() => createStyles(ui), [ui]);

  // The week-number gutter down the left edge. A French custody judgment is
  // written in semaines paires / impaires, so the number of the week IS the
  // schedule — and until now the app computed the parity, coloured the month
  // with it, and never showed the parent the number their court document
  // actually refers to.
  const WEEK_GUTTER = 22;
  const calendarContentWidth = Math.max(280, windowWidth - 84 - WEEK_GUTTER);
  const daySize = Math.max(40, Math.min(52, Math.floor(calendarContentWidth / 7)));
  const gridWidth = daySize * 7 + WEEK_GUTTER;

  // One sentence for every sync outcome. "0 events imported" alone reads as
  // "nothing happened" when a meeting actually moved — say what changed.
  const syncSummary = useCallback((r: CalendarImportResult) => {
    const parts = [`${r.imported} ${t('cal_events_imported')}`];
    if (r.updated) parts.push(`${r.updated} ${t('cal_events_updated')}`);
    if (r.removed) parts.push(`${r.removed} ${t('cal_events_removed')}`);
    parts.push(`${r.contacts_found} ${t('cal_people_found')}`);
    // Say how far ahead the sync looked: "all imported" with an anniversary
    // missing read as a bug when the anniversary was simply past the window.
    if (r.days) parts.push(t('cal_sync_window', { days: r.days }));
    // A cancelled meeting whose card is shared is kept (it is the family's
    // now) — but said, so nobody waits for an event the school called off.
    if (r.cancelled_kept) parts.push(t('cal_cancelled_kept', { n: r.cancelled_kept }));
    return `${parts.join(' · ')}.`;
  }, [t]);

  const load = useCallback(async (): Promise<number | null> => {
    logEvent('calendar_open');
    let loaded: number | null = null;
    try {
      const [cardsRes, carpoolRes, membersRes, sharedRes, potsRes] = await Promise.allSettled([
        api.listCards(), api.listCarpools(), api.familyMembers(),
        // The banner's number has to come from the same place the panel's
        // does. Counting `cards` looked equivalent and was not: /api/cards
        // returns the whole family's shared items, so a co-parent's items
        // inflated a figure that claims to describe yours — and it dropped
        // undated ones, which the panel shows. Two numbers for one idea,
        // disagreeing one tap apart, on a privacy control.
        api.sharingSummary(),
        api.listGiftPots().catch(() => []),
      ]);
      if (sharedRes.status === 'fulfilled') setShareCounts(sharedRes.value);
      if (potsRes.status === 'fulfilled') {
        const map: Record<string, GiftPot> = {};
        for (const p of potsRes.value) if (p.card_id) map[p.card_id] = p;
        setGiftPotByCard(map);
      }
      if (cardsRes.status === 'fulfilled') {
        const open = cardsRes.value.filter((card) => card.status === 'OPEN' && card.due_date);
        setCards(open);
        // Reported rather than read back off state: a caller in the same tick
        // would see the OLD count, which is how a refresh comes to claim
        // nothing arrived when something did.
        loaded = open.length;
      }
      if (carpoolRes.status === 'fulfilled') setCarpools(carpoolRes.value);
      if (membersRes.status === 'fulfilled') {
        setMembers(membersRes.value);
        const children = membersRes.value.filter((m) => /^child$/i.test(m.role) && m.name);
        setChildNames(new Set(children.map((m) => m.name.trim().toLowerCase())));
        setKidNames(children.map((m) => m.name.trim()).filter(Boolean));
      }
      // The events (cards) are the calendar's core — if that call fails, "No
      // events" is a lie even when the other three succeed. Flag it on the cards
      // failure specifically, not only when all four fail.
      if (cardsRes.status === 'rejected') {
        showToast(t('load_failed_pull'), 'error');
      }
    } catch (e) {
      logger.warn('calendar load failed', e);
      showToast(t('load_failed_pull'), 'error');
    } finally {
      setLoading(false);
    }
    return loaded;
  }, [showToast, t]);

  /**
   * Pulling down has to refresh everything opening the tab would.
   *
   * It used to call `load()` alone, while the focus effect called `load()` AND
   * `refreshPending()` — so the "events waiting for review" count was updated
   * by switching tabs and not by the gesture that exists to update things. The
   * custody shading was worse: it comes off the subscription, which nothing
   * here refreshed at all, so a co-parent changing the alternating-week
   * schedule left the other parent's month grid wrong until the app was
   * restarted.
   *
   * A spinner that runs, finishes, and leaves the screen saying the same thing
   * is worse than no spinner: it is an answer, and the answer is wrong.
   *
   * allSettled, not all: the review count and the subscription are both
   * best-effort, and neither failing should leave the spinner turning or stop
   * the cards — the calendar's actual content — from arriving.
   */
  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    const before = { items: cardsRef.current.length, waiting: pendingRef.current };
    const [cardsOut, pendingOut] = await Promise.allSettled([
      load(),
      refreshPending(),
      Promise.resolve(refreshSubscription?.()),
    ]);
    setRefreshing(false);

    // And then SAY so. The spinner turning and stopping is not an answer:
    // on a day when nothing has changed it is indistinguishable from a
    // gesture that never fired, which is exactly how this was reported —
    // "I pull down and get no popup, that's why I think it's not working."
    const items = cardsOut.status === 'fulfilled' && cardsOut.value !== null
      ? cardsOut.value : before.items;
    const waiting = pendingOut.status === 'fulfilled' && pendingOut.value !== null
      ? pendingOut.value : before.waiting;
    const said = refreshOutcome(before, { items, waiting });
    showToast(t(said.key, said.params), said.key === 'refresh_up_to_date' ? 'info' : 'success');
  }, [load, refreshPending, refreshSubscription, showToast, t]);

  /**
   * Pull a shared item back to private, from the reassurance view itself.
   *
   * Only ever offered on your own items (the "they see of you" side), so the
   * server's owner check always passes; the list updates in place so the item
   * visibly leaves the co-parent's view the moment you tap.
   */
  const makePrivateFromView = useCallback(async (card: Card) => {
    setMakingPrivate(card.card_id);
    try {
      // Non-queueable on purpose: offline this must fail loudly rather than
      // hide the row while the co-parent can still see the item.
      await api.unshareCard(card.card_id);
      setShareCounts((c) => (c ? { ...c, shared_out: Math.max(0, c.shared_out - 1), private: c.private + 1 } : c));
      setCards((prev) => prev.map((c) => (c.card_id === card.card_id ? { ...c, shared: false } : c)));
      await load();
    } catch (e) {
      logger.warn('make private failed', e);
      // Failing quietly leaves the item visible to the co-parent while the row
      // suggests otherwise — the one outcome this panel must never produce.
      Alert.alert(t('cal_error'), t('cal_could_not_update'));
    } finally {
      setMakingPrivate(null);
    }
  }, [load]);

  useFocusEffect(useCallback(() => { load(); refreshPending(); }, [load, refreshPending]));

  // The Custody weeks row in Settings lands here with this flag raised: open
  // the sheet as the tab comes into focus, and clear it so it fires once.
  useFocusEffect(useCallback(() => {
    if (!custodyRequested) return;
    openCustody();
    clearCustodyRequest();
  }, [custodyRequested, openCustody, clearCustodyRequest]));

  // Reload in place after a capture from the global "+". A scan lands as a
  // CANDIDATE rather than a card, so the review count has to come with it —
  // otherwise the one capture whose result lives entirely in that count is the
  // one capture that leaves the screen unchanged.
  useEffect(() => {
    if (dataVersion) { load(); refreshPending(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataVersion]);

  useEffect(() => {
    const importCalendar = async () => {
      if (!calendarResponse || handledCalendarResponseRef.current) return;
      if (calendarResponse.type !== 'success') {
        if (calendarResponse.type === 'error') Alert.alert(t('cal_calendar_sync_failed'), t('cal_permission_not_granted'));
        return;
      }
      handledCalendarResponseRef.current = true;
      const accessToken = calendarResponse.authentication?.accessToken || calendarResponse.params?.access_token;
      if (!accessToken) {
        Alert.alert(t('cal_calendar_sync_failed'), t('cal_google_no_access_token'));
        handledCalendarResponseRef.current = false;
        return;
      }
      const myGen = ++syncGenRef.current;
      setSyncing(true);
      try {
        // review: the events are staged, not written. Nothing reaches the
        // calendar until the person says which ones belong there.
        const result = await api.importGoogleCalendar(accessToken, 30, true);
        if (myGen !== syncGenRef.current) return;
        setSyncResult(result);
        await load();
        // Staged imports open the review list instead of announcing a total.
        // A count of things already done is not something a person can act on;
        // a list they can edit is.
        if (result.imported > 0) setReviewOpen(true);
        else Alert.alert(t('cal_calendar_synced'), syncSummary(result));
      } catch (e: any) {
        logger.warn('calendar sync failed', e);
        Alert.alert(t('cal_calendar_sync_failed'), apiErrorText(e, t, 'cal_please_try_again'));
      } finally {
        // Only the run that is still current may take the spinner down;
        // a superseded or cancelled one clearing it stranded the user
        // with no Cancel button while an import was still going.
        if (myGen === syncGenRef.current) setSyncing(false);
        handledCalendarResponseRef.current = false;
      }
    };
    importCalendar();
  }, [calendarResponse, load]);

  // Silent auto-sync — runs once when the calendar opens (native only). If the
  // user has connected Google before, it quietly refreshes tokens and re-imports
  // WITHOUT any popup or button tap, then notifies only about genuinely new
  // upcoming items. If they've never connected, it stays completely silent (no
  // sign-in prompt). Throttled to at most once every 6 hours.
  const autoSyncedRef = useRef(false);
  const autoSyncCalendar = useCallback(async () => {
    if (Platform.OS === 'web') return;
    if (autoSyncedRef.current) return;
    autoSyncedRef.current = true;
    try {
      // Morning only, once a day. Before 7am we leave it for later; after,
      // the first open of the day does the pull and nothing else does.
      const now = new Date();
      if (now.getHours() < MORNING_HOUR) return;
      const today = localDayKey(now);
      const lastDay = await AsyncStorage.getItem(AUTOSYNC_DAY_KEY).catch(() => null);
      if (lastDay === today) return;
      if (!webClientId) return;

      GoogleSignin.configure({ webClientId, scopes: ['profile', 'email', GOOGLE_CALENDAR_SCOPE], offlineAccess: false });
      const g = GoogleSignin as any;

      let currentUser: any = null;
      try { if (typeof g.getCurrentUser === 'function') currentUser = await g.getCurrentUser(); } catch {}
      if (!currentUser) {
        try { if (typeof g.signInSilently === 'function') currentUser = await g.signInSilently(); } catch {}
      }
      if (!currentUser) return; // never connected — never prompt in auto mode

      let tokens: { accessToken?: string | null } = {};
      try { tokens = await GoogleSignin.getTokens(); } catch { return; }
      if (!tokens.accessToken) return;

      const result = await api.importGoogleCalendar(tokens.accessToken, 30);
      await AsyncStorage.setItem(AUTOSYNC_DAY_KEY, today).catch(() => undefined);
      setSyncResult(result);
      // Say plainly that it happened, and point at the button to double-check.
      setMorningNotice(true);

      const list = await api.listCards();
      const open = list.filter((card) => card.status === 'OPEN' && card.due_date);
      setCards(open);

      // Diff upcoming items against what we've already surfaced.
      const todayStart = startOfLocalDay(new Date()).getTime();
      const upcoming = open.filter((c) => new Date(c.due_date as string).getTime() >= todayStart);
      const seenRaw = await AsyncStorage.getItem(CAL_SEEN_KEY).catch(() => null);
      let seen: string[] = [];
      try { seen = seenRaw ? JSON.parse(seenRaw) : []; } catch { seen = []; }
      const seenSet = new Set(seen);
      const fresh = upcoming.filter((c) => !seenSet.has(c.card_id));
      await AsyncStorage.setItem(CAL_SEEN_KEY, JSON.stringify(upcoming.map((c) => c.card_id).slice(0, 300))).catch(() => undefined);

      // Only buzz once we have a baseline (don't notify on the first-ever sync).
      if (seen.length > 0 && fresh.length > 0) {
        const title = t('cal_new_agenda_title');
        const body = fresh.length === 1
          ? (fresh[0].title || t('cal_new_agenda_generic'))
          : t('cal_new_agenda_count', { count: fresh.length });
        await sendLocalNotification(title, body);
      }
    } catch (e) {
      logger.warn('calendar auto-sync skipped', e);
    }
  }, [webClientId, t]);

  useEffect(() => { autoSyncCalendar(); }, [autoSyncCalendar]);

  // The nightly agenda (~20:15 local) is sent by the server now. It used to be
  // scheduled here, from this effect — which meant it only existed for someone
  // who had opened the Calendar tab that day, and it carried the agenda as it
  // looked at that moment. send_daily_local_pushes builds it from the current
  // agenda at 20:15 in the person's own zone instead. Cancelling here is what
  // stops two arriving.
  useEffect(() => {
    syncCalendarNightly(false, null).catch(() => undefined);
  }, []);

  const monthDays = useMemo(() => buildMonthDays(activeMonth), [activeMonth]);
  // Seven at a time, each row carrying its ISO week number. The grid starts on
  // Monday, so a row IS an ISO week and one number describes all of it.
  const monthRows = useMemo(() => {
    const rows: { key: string; week: number; days: typeof monthDays }[] = [];
    for (let i = 0; i < monthDays.length; i += 7) {
      const days = monthDays.slice(i, i + 7);
      rows.push({ key: dateKey(days[0].date), week: isoWeek(days[0].date).week, days });
    }
    return rows;
  }, [monthDays]);
  // The row of faces: everyone on Home, in Home's order, the children only
  // while the household shows that side. One person is nothing to narrow to,
  // so the row appears from two.
  const people = useMemo(() => calendarPeople(members, kidsHidden), [members, kidsHidden]);
  const person = useMemo(
    () => (personId ? people.find((m) => m.member_id === personId) || null : null),
    [people, personId],
  );
  // What the month and the list below it are made of: everyone's events, or
  // the chosen person's. The agenda panel keeps the whole list — it is about
  // what is shared, not about who.
  const visibleCards = useMemo(() => onlyTheirs(cards, person), [cards, person]);

  // The dots under each day, one per person with something on it, in that
  // person's colour; a card nobody is named on keeps the brand dot.
  const tonesByDay = useMemo(() => {
    const byDay: Record<string, Card[]> = {};
    visibleCards.forEach((card) => {
      const key = cardDateKey(card);
      if (!key) return;
      (byDay[key] = byDay[key] || []).push(card);
    });
    const out: Record<string, ReturnType<typeof dayTones>> = {};
    for (const key of Object.keys(byDay)) out[key] = dayTones(byDay[key], members);
    return out;
  }, [visibleCards, members]);

  const todayKey = dateKey(new Date());
  // Today is the day the screen opens on. Until 2026-11-22 the list under it
  // ran a week ahead (Today, Tomorrow, then the dates); it is now today
  // alone, with one card for what comes next. The week is in the strip
  // above, a dot per person on each day.
  const weekAhead = selectedDay === todayKey;
  const groups = useMemo(() => groupByDay(visibleCards, selectedDay), [visibleCards, selectedDay]);
  // What comes after the shown day, soonest first: "Next".
  const nextUp = useMemo(
    () => (selectedDay ? nextAfter(visibleCards, selectedDay, todayKey, cardDateKey, now) : null),
    [visibleCards, selectedDay, todayKey, now],
  );

  // Past days, held back.
  //
  // With no day picked this list is headed "Upcoming" and, until now, listed
  // every open dated card oldest first — so the top of it was the most overdue
  // thing in the house, and what was actually coming up sat below however many
  // months of it. The screen said one thing and showed another.
  //
  // They are held back, never hidden and never completed. A date passing is not
  // evidence that a job was done, and the app has no business deciding it was:
  // that judgement belongs to the person, which is why the row below counts
  // them and opens.
  //
  // Only in the undated view. Picking a day is asking for that day, and an
  // answer that quietly drops half of it would be a worse lie than the one this
  // fixes.
  const [showEarlier, setShowEarlier] = useState(false);
  const earlierGroups = useMemo(
    () => (selectedDay ? [] : groups.filter((g) => g.day < todayKey)),
    [groups, selectedDay, todayKey],
  );
  const aheadGroups = useMemo(
    () => (selectedDay ? groups : groups.filter((g) => g.day >= todayKey)),
    [groups, selectedDay, todayKey],
  );
  const earlierCount = useMemo(
    () => earlierGroups.reduce((n, g) => n + g.items.length, 0),
    [earlierGroups],
  );
  // What the timeline actually draws: the earlier ones only once asked for.
  const shownGroups = showEarlier ? [...earlierGroups, ...aheadGroups] : aheadGroups;
  // Nothing on the chosen day, and nothing earlier to show: the empty card.
  const dayIsEmpty = !loading && shownGroups.length === 0 && earlierCount === 0;

  // The seven days of the week the selection sits in, Sunday first.
  const weekDays = useMemo(() => {
    const anchor = selectedDay ? new Date(`${selectedDay}T00:00:00`) : new Date();
    const start = new Date(anchor);
    // Back to Monday, matching the month grid and the ISO week the custody
    // colours are computed from.
    start.setDate(anchor.getDate() - ((anchor.getDay() + 6) % 7));
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(start);
      d.setDate(start.getDate() + i);
      return d;
    });
  }, [selectedDay]);

  const shiftWeek = (amount: number) => {
    const anchor = selectedDay ? new Date(`${selectedDay}T00:00:00`) : new Date();
    anchor.setDate(anchor.getDate() + amount * 7);
    setSelectedDay(dateKey(anchor));
    setActiveMonth(new Date(anchor.getFullYear(), anchor.getMonth(), 1));
  };

  // One place that opens the create sheet on a given day, so the button and
  // the day-tap cannot drift into prefilling different dates.
  const openAddEventOn = (date: Date) => {
    const base = new Date(date);
    base.setHours(12, 0, 0, 0);
    setAddDraft({ transcript: '', type: 'APPOINTMENT', title: '', description: '', assignee: '', due_date: base.toISOString() });
    setAddOpen(true);
  };

  /**
   * Open the sheet for a new run, from a clean draft.
   *
   * Defaults to Monday at 08:00 because the overwhelming case is the school
   * run, and a sheet that opens already half-filled is one a tired parent
   * will actually finish.
   */
  const openCarpool = () => {
    setCpTitle('');
    setCpDay('monday');
    setCpTime('08:00');
    setCpDriver('');
    setCpKids([]);
    setCpNotes('');
    setCarpoolOpen(true);
  };

  const toggleCarpoolKid = (name: string) => {
    setCpKids((prev) => (prev.includes(name)
      ? prev.filter((n) => n !== name)
      : [...prev, name]));
  };

  const saveCarpool = async () => {
    const when = normaliseCarpoolTime(cpTime);
    if (!carpoolReady(cpTitle, cpDay, cpTime) || !when) {
      showToast(t('cal_carpool_needs_time'), 'error');
      return;
    }
    setCpSaving(true);
    try {
      const created = await api.createCarpool({
        title: cpTitle.trim(),
        day_of_week: cpDay,
        time: when,
        driver_name: cpDriver.trim(),
        pickup_kids: cpKids,
        notes: cpNotes.trim() || undefined,
      });
      setCarpools((prev) => [...prev, created]);
      setCarpoolOpen(false);
      showToast(t('cal_carpool_added'), 'success');
    } catch (e: any) {
      logger.warn('create carpool failed', e);
      showToast(apiErrorText(e, t, 'set_error'), 'error');
    } finally {
      setCpSaving(false);
    }
  };

  /**
   * Remove a run, having asked.
   *
   * The prompt used to be a bare `Alert.alert`, which renders nothing at all
   * on React Native Web — so on ahenora.com the delete button did nothing,
   * silently, and the row stayed.
   */
  const confirmDeleteCarpool = (cp: Carpool) => {
    const remove = async () => {
      setCarpools((prev) => prev.filter((c) => c.carpool_id !== cp.carpool_id));
      try { await api.deleteCarpool(cp.carpool_id); }
      catch { load(); showToast(t('set_error'), 'error'); }
    };
    if (Platform.OS === 'web') {
      if (webConfirm(t('cal_carpool_delete_msg'))) remove();
      return;
    }
    Alert.alert(t('cal_carpool_delete_title'), t('cal_carpool_delete_msg'), [
      { text: t('cancel'), style: 'cancel' },
      { text: t('set_delete'), style: 'destructive', onPress: () => remove() },
    ]);
  };

  const openAddEvent = () => {
    openAddEventOn(selectedDay ? new Date(`${selectedDay}T12:00:00`) : new Date());
  };

  const locale = localeFor(lang);
  const monthTitle = activeMonth.toLocaleDateString(locale, { month: 'long', year: 'numeric' });

  // The heading over a day's cards when the list runs over several days:
  // "Today", "Tomorrow", then the date, the way a person would say it.
  const dayHeading = (day: string) => {
    const date = new Date(`${day}T00:00:00`);
    const today = startOfLocalDay(new Date());
    const diffDays = Math.round((startOfLocalDay(date).getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
    if (diffDays === 0) return t('feed_today');
    if (diffDays === 1) return t('feed_tomorrow');
    return date.toLocaleDateString(locale, { weekday: 'long', month: 'long', day: 'numeric' });
  };

  const formatDayFull = (day: string) => {
    const date = new Date(`${day}T00:00:00`);
    const today = startOfLocalDay(new Date());
    const diffDays = Math.round((startOfLocalDay(date).getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
    const full = date.toLocaleDateString(locale, { weekday: 'long', month: 'long', day: 'numeric' });
    // Through the dictionary, not a ladder of three languages. The ladder
    // had no German arm, so a German household read "Today · Sonntag,
    // 13. September" — the one word the app wrote itself, in the wrong
    // language, above a date it had translated correctly.
    if (diffDays === 0) return `${t('feed_today')} · ${full}`;
    if (diffDays === 1) return `${t('feed_tomorrow')} · ${full}`;
    return full;
  };

  const formatDateTime = (value?: string | null) => {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleDateString(locale, { weekday: 'long', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  };

  /**
   * The same moment, short enough to sit beside a tag without truncating.
   *
   * The sharing rows carry an icon, a title, a "Shared" tag and an action, so
   * the long form ("Saturday, August 8 at 03:00 PM") had nowhere to go and
   * ellipsized away the time — the one part a co-parent actually reads.
   */
  const formatDateTimeShort = (value?: string | null) => {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleDateString(locale, { weekday: 'short', month: 'short', day: 'numeric' })
      + ' · ' + date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
  };

  const syncCalendar = async () => {
    setSyncResult(null);
    // Claimed once for the whole call so every branch — and every finally —
    // is talking about the same run.
    const myGen = ++syncGenRef.current;

    if (Platform.OS !== 'web') {
      if (!webClientId) {
        Alert.alert(t('cal_google_not_configured'), t('cal_missing_web_client_id'));
        setCalendarSyncStatus(t('cal_web_client_id_missing'));
        return;
      }

      try {
        setSyncing(true);
        setCalendarSyncStatus(t('cal_opening_native_permission'));

        GoogleSignin.configure({ webClientId, scopes: ['profile', 'email', GOOGLE_CALENDAR_SCOPE], offlineAccess: false });
        await GoogleSignin.hasPlayServices({ showPlayServicesUpdateDialog: true });

        const googleSigninAny = GoogleSignin as any;
        let currentUser: any = null;

        try {
          if (typeof googleSigninAny.getCurrentUser === 'function') currentUser = await googleSigninAny.getCurrentUser();
        } catch {}

        if (!currentUser) {
          try {
            if (typeof googleSigninAny.signInSilently === 'function') currentUser = await googleSigninAny.signInSilently();
          } catch {}
        }

        if (!currentUser) currentUser = await GoogleSignin.signIn();

        if (typeof googleSigninAny.addScopes === 'function') {
          await googleSigninAny.addScopes({ scopes: [GOOGLE_CALENDAR_SCOPE] });
        }

        let tokens: { accessToken?: string | null; idToken?: string | null } = {};

        try {
          tokens = await GoogleSignin.getTokens();
        } catch {
          try { await GoogleSignin.signOut(); } catch {}

          GoogleSignin.configure({ webClientId, scopes: ['profile', 'email', GOOGLE_CALENDAR_SCOPE], offlineAccess: false });
          await GoogleSignin.signIn();

          if (typeof googleSigninAny.addScopes === 'function') {
            await googleSigninAny.addScopes({ scopes: [GOOGLE_CALENDAR_SCOPE] });
          }

          tokens = await GoogleSignin.getTokens();
        }

        if (!tokens.accessToken) {
          setCalendarSyncStatus(t('cal_connected_no_access_token'));
          Alert.alert(t('cal_calendar_sync_failed'), t('cal_connected_no_access_token'));
          return;
        }

        setCalendarSyncStatus(t('cal_importing_events'));
        const result = await api.importGoogleCalendar(tokens.accessToken, 30);
        if (myGen !== syncGenRef.current) return;
        setSyncResult(result);
        await load();
        setCalendarSyncStatus(syncSummary(result));
        Alert.alert(t('cal_calendar_synced'), syncSummary(result));
      } catch (e: any) {
        // User cancelled the Google chooser — not an error, say nothing scary.
        const code = e?.code || '';
        if (code === 'SIGN_IN_CANCELLED' || code === '-5' || code === '12501') {
          setCalendarSyncStatus(null);
          return;
        }
        logger.warn('native google calendar sync failed', e);
        const message = e?.message || e?.code || t('cal_native_permission_failed');
        setCalendarSyncStatus(`${t('cal_calendar_sync_failed')}: ${message}`);
        Alert.alert(t('cal_calendar_sync_failed'), message);
      } finally {
        // Only the run that is still current may take the spinner down;
        // a superseded or cancelled one clearing it stranded the user
        // with no Cancel button while an import was still going.
        if (myGen === syncGenRef.current) setSyncing(false);
      }

      return;
    }

    // googleCalendarAvailable covers iOS specifically: an Android OAuth client is
    // refused for an iOS request, so without an iOS client there is no usable
    // client id and the sheet could only fail. Refuse here, with the wording that
    // is actually true, rather than opening it.
    if (!webClientId || !androidClientId || !googleCalendarAvailable) {
      Alert.alert(t('cal_google_not_configured'), t('cal_missing_oauth_client_ids'));
      setCalendarSyncStatus(t('cal_oauth_client_ids_missing'));
      return;
    }

    if (!calendarRequest) {
      Alert.alert(t('cal_google_not_ready'), t('cal_try_again_moment'));
      setCalendarSyncStatus(t('cal_connection_preparing'));
      return;
    }

    try {
      setCalendarSyncStatus(t('cal_opening_connection'));
      // Claim the response before prompting. promptCalendarAsync also pushes a
      // new calendarResponse into state, which fires the import effect above —
      // and this handler already imports below with its own status and cancel
      // handling. Leaving the ref false let both run, importing the same events
      // twice. Marking it handled keeps this path the single importer.
      handledCalendarResponseRef.current = true;

      const result = (await promptCalendarAsync()) as any;
      const accessToken = result?.authentication?.accessToken || result?.params?.access_token || result?.params?.accessToken;

      if (!accessToken) {
        logger.warn('calendar auth returned no access token', result);
        setCalendarSyncStatus(t('cal_connected_no_access_token'));
        Alert.alert(t('cal_calendar_sync_failed'), t('cal_connected_no_access_token'));
        return;
      }

      setSyncing(true);
      setCalendarSyncStatus(t('cal_importing_events'));

      const importResult = await api.importGoogleCalendar(accessToken, 30);
      if (myGen !== syncGenRef.current) return;
      setSyncResult(importResult);
      await load();

      setCalendarSyncStatus(syncSummary(importResult));
      Alert.alert(t('cal_calendar_synced'), syncSummary(importResult));
    } catch (e: any) {
      logger.warn('calendar sync failed', e);
      const message = apiErrorText(e, t, 'cal_please_try_again');
      setCalendarSyncStatus(`${t('cal_calendar_sync_failed')}: ${message}`);
      Alert.alert(t('cal_calendar_sync_failed'), message);
    } finally {
      // Only the run that is still current may take the spinner down;
      // a superseded or cancelled one clearing it stranded the user
      // with no Cancel button while an import was still going.
      if (myGen === syncGenRef.current) setSyncing(false);
    }
  };

  // Microsoft/Outlook: exchange the PKCE code for a token, then import via Graph.
  useEffect(() => {
    const importMs = async () => {
      if (!msResponse || handledMsResponseRef.current) return;
      if (msResponse.type !== 'success') {
        if (msResponse.type === 'error') Alert.alert(t('cal_calendar_sync_failed'), t('cal_permission_not_granted'));
        return;
      }
      const code = msResponse.params?.code;
      if (!code || !msRequest) return;
      handledMsResponseRef.current = true;
      const myGen = ++syncGenRef.current;
      setSyncing(true);
      try {
        const tokenResult = await AuthSession.exchangeCodeAsync(
          {
            clientId: MS_CLIENT_ID,
            code,
            redirectUri: msRedirectUri,
            extraParams: msRequest.codeVerifier ? { code_verifier: msRequest.codeVerifier } : {},
          },
          MS_DISCOVERY,
        );
        const accessToken = tokenResult.accessToken;
        if (!accessToken) {
          Alert.alert(t('cal_calendar_sync_failed'), t('cal_google_no_access_token'));
          return;
        }
        const result = await api.importMicrosoftCalendar(accessToken, 30, true);
        if (myGen !== syncGenRef.current) return;
        setSyncResult(result);
        await load();
        // Staged imports open the review list instead of announcing a total.
        // A count of things already done is not something a person can act on;
        // a list they can edit is.
        if (result.imported > 0) setReviewOpen(true);
        else Alert.alert(t('cal_calendar_synced'), syncSummary(result));
      } catch (e: any) {
        logger.warn('microsoft calendar sync failed', e);
        Alert.alert(t('cal_calendar_sync_failed'), apiErrorText(e, t, 'cal_please_try_again'));
      } finally {
        // Only the run that is still current may take the spinner down;
        // a superseded or cancelled one clearing it stranded the user
        // with no Cancel button while an import was still going.
        if (myGen === syncGenRef.current) setSyncing(false);
        handledMsResponseRef.current = false;
      }
    };
    importMs();
  }, [msResponse, load]);

  const syncMicrosoft = async () => {
    setSyncResult(null);
    if (!msRequest) {
      Alert.alert(t('cal_google_not_ready'), t('cal_try_again_moment'));
      return;
    }
    await msPromptAsync();
  };

  // "Import calendar" → pick a provider. Google keeps its existing flow; Outlook
  // runs the Microsoft PKCE flow; Both runs Google then Outlook.
  /**
   * Where to import from — as a sheet, not a system alert.
   *
   * Android's Alert renders at most three buttons and silently drops the rest,
   * so the "Cancel" written below the three sources never appeared: tapping
   * Import opened a dialog offering Google, Outlook and Both with no way out
   * except to pick one. A sheet has room for every option plus a way to leave,
   * and it looks like the rest of the app rather than a grey OS dialog.
   */
  const openImportPicker = () => setImportPickerOpen(true);

  const chooseImport = (which: 'google' | 'outlook' | 'both') => {
    setImportPickerOpen(false);
    if (which === 'google') { syncCalendar(); return; }
    if (which === 'outlook') { syncMicrosoft(); return; }
    (async () => { await syncCalendar(); await syncMicrosoft(); })();
  };

  const shiftMonth = (amount: number) => {
    setActiveMonth((current) => new Date(current.getFullYear(), current.getMonth() + amount, 1));
    setSelectedDay(null);
  };

  // Tapping a day the second time adds to it. Every other calendar people use
  // lets you put something on a date by touching the date; here the only way
  // in was to tap the day, then find a separate "Add event" button — so the
  // gesture everyone already knows did nothing but filter a list.
  //
  // The second tap rather than the first, because the first tap has a job:
  // showing what is already on that day. Opening a create sheet before the
  // person has seen the day would talk over the answer to "what's on".
  const onSelectDay = (key: string, date: Date) => {
    if (selectedDay === key) {
      openAddEventOn(date);
      return;
    }
    selectDayOnly(key, date);
  };

  const selectDayOnly = (key: string, date: Date) => {
    setSelectedDay(key);
    if (date.getMonth() !== activeMonth.getMonth() || date.getFullYear() !== activeMonth.getFullYear()) {
      setActiveMonth(new Date(date.getFullYear(), date.getMonth(), 1));
    }
  };

  const syncDisabled = syncing || (Platform.OS === 'web' && !calendarRequest);
  const totalSelectedEvents = groups.reduce((sum, g) => sum + g.items.length, 0);

  // Today, three ways: on the tile in the corner, and under "Today".
  const todayDate = new Date();
  const todayMonth = todayDate.toLocaleDateString(locale, { month: 'short' }).replace('.', '').toUpperCase();
  const todayWeekday = todayDate.toLocaleDateString(locale, { weekday: 'short' });
  // "Sunday 22": the weekday, then the day. Asked for together, English
  // answers "22 Sunday".
  const todayLong = `${todayDate.toLocaleDateString(locale, { weekday: 'long' })} ${todayDate.getDate()}`;
  const goToday = () => {
    const d = new Date();
    setSelectedDay(dateKey(d));
    setActiveMonth(new Date(d.getFullYear(), d.getMonth(), 1));
  };
  const weekRange = weekRangeLabel(weekDays, locale);
  const weekNumber = isoWeek(weekDays[0]).week;
  const weekdayOf = (day: string) => new Date(`${day}T00:00:00`).toLocaleDateString(locale, { weekday: 'long' });
  // "today", "tomorrow", else "Fri 27": the day over the time on the "Next" card.
  const shortDay = (day: string) => {
    const date = new Date(`${day}T00:00:00`);
    const diff = Math.round((startOfLocalDay(date).getTime() - startOfLocalDay(new Date()).getTime()) / 86_400_000);
    if (diff === 0) return t('feed_today').toLowerCase();
    if (diff === 1) return t('feed_tomorrow').toLowerCase();
    return date.toLocaleDateString(locale, { weekday: 'short', day: 'numeric' });
  };

  // Where today has got to.
  const nowLine = (
    <View style={styles.nowLine} testID="calendar-now-line" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Text style={styles.nowClock}>
        {lang === 'en'
          ? now.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' })
          : `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`}
      </Text>
      <View style={styles.nowDot} />
      <View style={styles.nowRule} />
      <Text style={styles.nowText}>{t('cal_now')}</Text>
    </View>
  );

  // One event: its time on the left, then the card. `today` marks the ones
  // already gone by; `soon` says how long until the next one; `dayLabel`
  // puts a day over the time (the "Next" card is not on the shown day).
  const renderEvent = (card: Card, opts: { today?: boolean; soon?: boolean; dayLabel?: string } = {}) => {
    const who = (card.assignee || '').trim();
    const member = who ? people.find((m) => isTheirs(card, m)) || members.find((m) => isTheirs(card, m)) || null : null;
    const tone = who ? personTone(who, members) : null;
    const isGoogle = card.source === 'CALENDAR' || card.external_source === 'google_calendar';
    const { time, ampm } = timeParts(card.due_date, card.time_set);
    const clock = time ? (lang === 'en' ? time : to24(time, ampm)) : '';
    const gone = !!opts.today && isEarlier(card, now);
    const until = opts.soon ? untilParts(minutesUntil(card, now)) : null;
    const when = gone
      ? t('cal_past')
      : until
        ? (until.h > 0 ? t('cal_in_hm', { h: until.h, m: String(until.m).padStart(2, '0') }) : t('cal_in_min', { m: until.m }))
        : '';
    // Who, then how soon, and only then what else there is to say.
    const sub = [who, when, cleanText(card.description) || (isGoogle ? t('cal_google_calendar') : '')]
      .filter(Boolean).join(' · ');
    const glyph = glyphFor(card.icon);
    // A birthday with a gift pot shows the pot where the line of detail goes.
    const pot = card.type === 'BIRTHDAY' ? giftPotByCard[card.card_id] : undefined;
    const potText = pot
      ? t('gp_chip', {
        total: String(pot.total_pledged),
        target: String(Math.round(pot.target_total ?? pot.per_head * Math.max(pot.contributor_count, 2))),
      })
      : '';
    // Read out whole: the time column is hidden from a screen reader, and a
    // label of its own replaces what the card's children would have said.
    const spoken = [opts.dayLabel, clock ? `${clock}${lang === 'en' && ampm ? ` ${ampm}` : ''}` : t('feed_all_day'), cleanText(card.title), pot ? [who, when, potText].filter(Boolean).join(', ') : sub]
      .filter(Boolean).join(', ');
    return (
      <View style={styles.eventRow}>
        <View style={styles.eventTime} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          {opts.dayLabel ? <Text style={styles.eventDayLabel} numberOfLines={1}>{opts.dayLabel}</Text> : null}
          {clock ? (
            <>
              <Text style={[styles.eventClock, gone && { color: ui.muted }]}>{clock}</Text>
              {lang === 'en' && ampm ? <Text style={styles.eventAmpm}>{ampm}</Text> : null}
            </>
          ) : (
            <Text style={styles.eventAllDay}>{t('feed_all_day')}</Text>
          )}
        </View>
        <PressScale
          testID={`calendar-card-${card.card_id}`}
          accessibilityRole="button"
          accessibilityLabel={spoken}
          onPress={() => setSelectedCard(card)}
          style={[styles.eventCard, tone ? { backgroundColor: ui[tone.bg] } : styles.eventCardPlain]}
        >
          {/* The person's face when the event is somebody's;
              the event's own picture rides on its corner. An
              event nobody is named on shows its picture alone. */}
          <View style={styles.eventFace}>
            {who ? (
              <PersonAvatar name={member?.name || who} avatar={member?.avatar} size={42} ring={false} />
            ) : (
              <View
                testID={glyph ? `calendar-icon-${card.card_id}` : undefined}
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                style={styles.eventIcon}
              >
                {glyph ? <Text style={styles.eventIconGlyph}>{glyph}</Text> : <CalendarDays color={ui.muted} size={20} />}
              </View>
            )}
            {glyph && who ? (
              <View
                testID={`calendar-icon-${card.card_id}`}
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                style={styles.eventBadge}
              >
                <Text style={styles.eventBadgeGlyph}>{glyph}</Text>
              </View>
            ) : null}
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              {card.source === 'CALENDAR' ? <CalendarDays color={ui.muted} size={12} /> : null}
              <Text style={[styles.eventTitle, { flexShrink: 1 }]} numberOfLines={2}>{cleanText(card.title)}</Text>
            </View>
            {pot ? (
              <View style={styles.potChip}>
                <Gift color={ui.orangeText} size={11} />
                <Text style={styles.potChipText}>{potText}</Text>
              </View>
            ) : sub ? (
              <Text style={styles.eventSub} numberOfLines={1}>{sub}</Text>
            ) : null}
          </View>
        </PressScale>
      </View>
    );
  };

  // The web build PRERENDERS this route, and this screen is made of today:
  // the month grid, the week strip, which cell is highlighted. All of it is
  // seeded from new Date() at first render — so the HTML carries the day the
  // bundle was BUILT, and every visitor after that day hydrates against a
  // different date. React finds the text does not match, throws #418 and
  // discards the tree.
  //
  // That is not a test problem. ahenora.com serves this HTML, so it happened
  // to every web visitor on every day after a deploy: a flash of the wrong
  // date, an error in the console, and the whole calendar re-rendered from
  // scratch. It surfaced because five harnesses went red at midnight on a
  // backend-only change.
  //
  // Same fix as member.tsx uses for its query string: render the shell both
  // sides agree on, and read the clock on the next tick. React already
  // re-rendered this tree client-side — it just did it by way of an error.
  // Native mounts immediately, so this costs nothing there.
  if (!mounted) return <SwipeableTabView style={styles.container}><View /></SwipeableTabView>;

  return (
    <SwipeableTabView style={styles.container}>
      <TabScreen
        tab="Calendar"
        refreshing={refreshing}
        onRefresh={handleRefresh}
        scrollViewProps={{ contentContainerStyle: styles.scroll }}
      >
          <ScreenHeader
            eyebrow={t('cal_family_calendar')}
            art={SECTION_ART.calendar}
            // Today's date where the painting of a calendar was: the same
            // corner, saying something, and the way back to today.
            artNode={
              <PressScale
                testID="calendar-today"
                accessibilityRole="button"
                accessibilityLabel={t('cal_back_to_today', { day: todayLong })}
                onPress={goToday}
                style={styles.todayTile}
              >
                <View style={styles.todayTileTop}>
                  <Text style={styles.todayTileMonth} numberOfLines={1}>{todayMonth}</Text>
                </View>
                <View style={styles.todayTileBody}>
                  <Text style={styles.todayTileDay}>{new Date().getDate()}</Text>
                  <Text style={styles.todayTileWeekday} numberOfLines={1}>{todayWeekday}</Text>
                </View>
              </PressScale>
            }
            title={monthTitle}
            titleSize={28}
            // One Add on this page: the same picker every screen's corner
            // opens (same testID), drawn as this page's button. It leads with
            // a new event on the day being looked at, and still offers a task
            // or something for the shop. The generic one is off, or there
            // would be two.
            showAdd={false}
            right={
              <PressScale testID="tab-add" accessibilityRole="button" accessibilityLabel={t('a11y_add')} onPress={openQuickAdd} style={styles.addBtn}>
                <Plus color="#FFFFFF" size={17} />
                <Text style={styles.addBtnText}>{t('a11y_add')}</Text>
              </PressScale>
            }
          />

          {/* Events proposed by a sync or a scan, waiting on a decision. */}
          {pendingCount > 0 && !reviewOpen ? (
            <PressScale
              testID="calendar-pending-review"
              onPress={() => setReviewOpen(true)}
              style={styles.pendingPill}
            >
              <CalendarDays color={ui.orangeText} size={16} />
              <Text style={styles.pendingPillText}>
                {t('review_waiting', { n: pendingCount })}
              </Text>
            </PressScale>
          ) : null}

          {/* Morning auto-import notice — dismissible; also clears if they tap Import. */}
          {morningNotice ? (
            <View testID="calendar-morning-notice" style={styles.morningNotice}>
              <CalendarDays color={ui.mintText} size={18} />
              <Text style={styles.morningNoticeText}>{t('cal_morning_imported')}</Text>
              <PressScale
                testID="calendar-morning-dismiss"
                accessibilityRole="button"
                accessibilityLabel={t('close')}
                onPress={() => setMorningNotice(false)}
                hitSlop={10}
                style={styles.morningDismiss}
              >
                <X color={ui.muted} size={16} />
              </PressScale>
            </View>
          ) : null}

          {/* Week / Month */}
          <KitCard style={styles.calCard}>
            <View style={styles.monthHeader}>
              <PressScale testID="prev-month" accessibilityRole="button" accessibilityLabel={viewMode === 'week' ? t('a11y_prev_week') : t('a11y_prev_month')} onPress={() => (viewMode === 'week' ? shiftWeek(-1) : shiftMonth(-1))} style={styles.monthNav}>
                <ChevronLeft color={ui.text} size={20} />
              </PressScale>
              {/* The dates are the switch: the week opens into the month, the
                  month folds back to the week. */}
              <PressScale
                testID="cal-view-toggle"
                accessibilityRole="button"
                accessibilityLabel={viewMode === 'week'
                  ? `${weekRange}. ${t('cal_week_n_see_month', { n: weekNumber })}`
                  : `${monthTitle}. ${t('cal_fold_to_week')}`}
                onPress={toggleView}
                style={styles.rangeBtn}
              >
                <View style={styles.rangeTop}>
                  <Text style={styles.monthTitle} numberOfLines={1}>{viewMode === 'week' ? weekRange : monthTitle}</Text>
                  {viewMode === 'week'
                    ? <ChevronDown color={ui.orangeText} size={16} />
                    : <ChevronUp color={ui.orangeText} size={16} />}
                </View>
                <Text style={styles.rangeSub} numberOfLines={1}>
                  {viewMode === 'week' ? t('cal_week_n_see_month', { n: weekNumber }) : t('cal_fold_to_week')}
                </Text>
              </PressScale>
              <PressScale testID="next-month" accessibilityRole="button" accessibilityLabel={viewMode === 'week' ? t('a11y_next_week') : t('a11y_next_month')} onPress={() => (viewMode === 'week' ? shiftWeek(1) : shiftMonth(1))} style={styles.monthNav}>
                <ChevronRight color={ui.text} size={20} />
              </PressScale>
            </View>

            {/* Alternating-custody legend: the two swatches name what the
                mint/lavender week tints mean. Setting it up is a quiet link at
                the foot of the list, no longer a pill over every family's week. */}
            {custodyOn ? (
              <View style={styles.custodyLegend}>
                <View style={styles.custodyLegendItem}>
                  <View style={[styles.custodySwatch, { backgroundColor: ui.mint }]} />
                  <Text style={styles.custodyLegendText} numberOfLines={1}>{t('custody_legend_ours')}</Text>
                </View>
                <View style={styles.custodyLegendItem}>
                  <View style={[styles.custodySwatch, { backgroundColor: ui.lavender }]} />
                  <Text style={styles.custodyLegendText} numberOfLines={1}>{custody?.away_label?.trim() || t('custody_legend_theirs')}</Text>
                </View>
                {isParent ? (
                  <PressScale testID="custody-edit" accessibilityRole="button" accessibilityLabel={t('custody_title')} onPress={openCustody} style={styles.custodyEditBtn} hitSlop={8}>
                    <Pencil color={ui.muted} size={16} />
                  </PressScale>
                ) : null}
              </View>
            ) : null}

            {viewMode === 'month' ? (
              <>
                <View style={[styles.weekHeader, { width: gridWidth }]}>
                  <View style={{ width: WEEK_GUTTER }} />
                  {['day_monday', 'day_tuesday', 'day_wednesday', 'day_thursday', 'day_friday', 'day_saturday', 'day_sunday'].map((k) => t(k).charAt(0).toUpperCase()).map((day, index) => (
                    <Text key={`${day}-${index}`} style={[styles.weekLabel, { width: daySize }]}>{day}</Text>
                  ))}
                </View>

                <View style={{ width: gridWidth, alignSelf: 'center' }}>
                  {monthRows.map((row) => (
                    <View key={row.key} style={styles.monthRow}>
                      {/* S27, S28 — the number, not a decoration. Reading
                          "semaines impaires" off a judgment and finding the
                          same number here is the whole point. */}
                      <View style={[styles.weekNumCell, { width: WEEK_GUTTER }]}>
                        <Text style={styles.weekNumText}>S{row.week}</Text>
                      </View>
                      {row.days.map(({ date, inMonth }) => {
                    const key = dateKey(date);
                    const tones = tonesByDay[key] || [];
                    const isToday = key === dateKey(new Date());
                    const selected = selectedDay === key;
                    const custTint = custodyOn ? (custodyIsOurs(date, custody!.our_weeks) ? ui.mint : ui.lavender) : null;
                    return (
                      <PressScale
                        key={key}
                        testID={`calendar-day-${key}`}
                        onPress={() => onSelectDay(key, date)}
                        style={[styles.dayCell, { width: daySize, height: daySize + 8 }, custTint && inMonth && !selected ? { backgroundColor: custTint } : null, selected && styles.dayCellSelected]}
                      >
                        <Text
                          style={[
                            styles.dayNumber,
                            { color: selected ? '#FFFFFF' : !inMonth ? ui.muted : isToday ? ui.orangeText : ui.text },
                          ]}
                        >
                          {date.getDate()}
                        </Text>
                        {/* One dot per person with something that day, in their
                            colour, so a glance at the month says whose week it
                            is going to be. */}
                        <View style={styles.dayDots} testID={tones.length ? `calendar-dots-${key}` : undefined}>
                          {tones.map((tone, i) => (
                            <View key={i} style={[styles.dayDot, { backgroundColor: selected ? '#FFFFFF' : tone ? ui[tone.fg] : ui.orange }]} />
                          ))}
                        </View>
                      </PressScale>
                    );
                      })}
                    </View>
                  ))}
                </View>
              </>
            ) : (
              <View style={[styles.weekStrip, { width: gridWidth }]}>
                {weekDays.map((date) => {
                  const key = dateKey(date);
                  const tones = tonesByDay[key] || [];
                  const isToday = key === dateKey(new Date());
                  const selected = selectedDay === key;
                  const custTint = custodyOn ? (custodyIsOurs(date, custody!.our_weeks) ? ui.mint : ui.lavender) : null;
                  return (
                    <PressScale
                      key={key}
                      testID={`calendar-day-${key}`}
                      onPress={() => onSelectDay(key, date)}
                      style={[styles.weekDayCell, { width: Math.floor(gridWidth / 7) }, custTint && !selected ? { backgroundColor: custTint } : null, selected && styles.dayCellSelected]}
                    >
                      <Text style={[styles.weekDayLabel, { color: selected ? '#FFFFFF' : ui.muted }]}>
                        {date.toLocaleDateString(locale, { weekday: 'short' }).charAt(0).toUpperCase()}
                      </Text>
                      <Text style={[styles.dayNumber, { color: selected ? '#FFFFFF' : isToday ? ui.orangeText : ui.text }]}>
                        {date.getDate()}
                      </Text>
                      <View style={styles.dayDots} testID={tones.length ? `calendar-dots-${key}` : undefined}>
                        {tones.map((tone, i) => (
                          <View key={i} style={[styles.dayDot, { backgroundColor: selected ? '#FFFFFF' : tone ? ui[tone.fg] : ui.orange }]} />
                        ))}
                      </View>
                    </PressScale>
                  );
                })}
              </View>
            )}
          </KitCard>

          {/* What a sync is doing or found, where it is seen without
              scrolling, and the way to stop one that is running. The header
              carried this before the page had one Add in that corner. */}
          {syncing || calendarSyncStatus || syncResult ? (
            <View style={styles.syncRow}>
              {syncing ? <ActivityIndicator color={ui.orangeText} size="small" /> : null}
              <Text testID="calendar-sync-card" style={styles.syncNote} numberOfLines={2}>
                {calendarSyncStatus || (syncResult ? syncSummary(syncResult) : t('cal_syncing'))}
              </Text>
              {syncing ? (
                <PressScale testID="cancel-calendar-sync" accessibilityRole="button" onPress={cancelSync} style={styles.syncCancel}>
                  <Text style={styles.quietLinkText}>{t('cal_cancel')}</Text>
                </PressScale>
              ) : null}
            </View>
          ) : null}

          {/* The day */}
          <View style={styles.dayHead}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={[styles.dayHeadTitle, { flex: 1 }]} numberOfLines={2}>
                {weekAhead ? t('feed_today') : selectedDay ? formatDayFull(selectedDay) : t('upcoming')}
              </Text>
              {weekAhead || (selectedDay && totalSelectedEvents > 0) ? (
                <Text style={styles.dayHeadCount} numberOfLines={1}>
                  {[
                    weekAhead ? todayLong : '',
                    selectedDay && totalSelectedEvents > 0 ? `${totalSelectedEvents} ${totalSelectedEvents === 1 ? t('cal_event') : t('cal_events')}` : '',
                  ].filter(Boolean).join(' · ')}
                </Text>
              ) : null}
            </View>
            {/* Whose agenda: everyone's, or one person's. One button with the
                household's faces, where a row of chips ran across the page. */}
            {people.length > 1 ? (
              <PressScale
                testID="calendar-people"
                accessibilityRole="button"
                accessibilityLabel={`${t('cal_whose')} ${person ? (person.is_me ? t('home_you') : firstNameOf(person.name)) : t('cal_everyone')}`}
                onPress={() => setPeopleOpen(true)}
                style={styles.peopleBtn}
              >
                {person ? (
                  <PersonAvatar name={person.name} avatar={person.avatar} size={30} ring={false} />
                ) : (
                  <View style={styles.peopleFaces}>
                    {people.slice(0, 3).map((m, i) => (
                      <View key={m.member_id} style={[styles.peopleFace, i > 0 && { marginLeft: -10 }]}>
                        <PersonAvatar name={m.name} avatar={m.avatar} size={28} ring={false} />
                      </View>
                    ))}
                  </View>
                )}
                <Text style={styles.peopleBtnText} numberOfLines={1}>
                  {person ? (person.is_me ? t('home_you') : firstNameOf(person.name)) : t('cal_all_short')}
                </Text>
                <ChevronDown color={ui.muted} size={15} />
              </PressScale>
            ) : null}
          </View>

          {loading ? (
            <ActivityIndicator color={ui.orange} style={{ marginTop: 30 }} />
          ) : dayIsEmpty ? (
            <View style={styles.empty} testID="calendar-empty">
              <View style={styles.emptyIcon}>
                <CalendarDays color={ui.muted} size={26} />
              </View>
              <Text style={styles.emptyText}>
                {weekAhead ? t('cal_nothing_today') : selectedDay ? t('cal_nothing_on', { day: weekdayOf(selectedDay) }) : t('no_events')}
              </Text>
              {/* Narrowed to one person, the day may be full for the others. */}
              {selectedDay && person ? null : (
                <Text style={styles.emptyHint}>{selectedDay ? t('cal_free_day') : t('cal_empty_hint')}</Text>
              )}
              <PressScale testID="calendar-add-event" accessibilityRole="button" onPress={openAddEvent} style={styles.emptyAddBtn}>
                <Plus color="#FFFFFF" size={17} />
                <Text style={styles.emptyAddText}>
                  {weekAhead || !selectedDay ? t('cal_add_event') : t('cal_add_for', { day: weekdayOf(selectedDay) })}
                </Text>
              </PressScale>
              <PressScale
                testID="calendar-empty-sync"
                accessibilityRole="button"
                onPress={() => { setMorningNotice(false); openImportPicker(); }}
                disabled={syncDisabled}
                style={[styles.emptySyncBtn, syncDisabled && { opacity: 0.55 }]}
              >
                <Text style={styles.emptySyncText}>{syncing ? t('cal_syncing') : t('cal_import')}</Text>
              </PressScale>
            </View>
          ) : (
            <View style={styles.timeline}>
              {/* The way back to what has already been. Counted, so nobody has
                  to wonder whether anything is behind it. */}
              {earlierCount > 0 ? (
                <PressScale
                  testID="calendar-earlier-toggle"
                  onPress={() => setShowEarlier((v) => !v)}
                  style={styles.earlierRow}
                >
                  <Text style={styles.earlierText}>
                    {showEarlier
                      ? t('cal_hide_earlier')
                      : t('cal_show_earlier', { n: earlierCount })}
                  </Text>
                </PressScale>
              ) : null}
              {shownGroups.length === 0 ? (
                <Text style={styles.earlierEmpty}>{t('cal_nothing_ahead')}</Text>
              ) : null}
              {/* The time, then a card in the colour of the person it is for,
                  their face on it. A picked day has its name over the list
                  already; the undated list heads each day. Today carries a
                  line where the day has got to. */}
              {shownGroups.map((group) => {
                const lineAt = weekAhead ? nowIndex(group.items, now) : -1;
                return (
                  <View key={group.day} style={styles.dayGroup} testID={`calendar-day-group-${group.day}`}>
                    {!selectedDay ? (
                      <Text style={styles.dayGroupTitle}>{dayHeading(group.day)}</Text>
                    ) : null}
                    {group.items.map((card, index) => (
                      <React.Fragment key={card.card_id}>
                        {index === lineAt ? nowLine : null}
                        {renderEvent(card, { today: weekAhead, soon: weekAhead && index === lineAt })}
                      </React.Fragment>
                    ))}
                    {lineAt === group.items.length ? nowLine : null}
                  </View>
                );
              })}
            </View>
          )}

          {/* What comes after the shown day: one card, so the list above can
              stay the day it names. */}
          {!loading && nextUp ? (
            <View style={styles.nextUp} testID="calendar-next-up">
              <Text style={styles.nextUpLabel}>{t('cal_next_up')}</Text>
              {renderEvent(nextUp, { dayLabel: shortDay(cardDateKey(nextUp)) })}
            </View>
          ) : null}

          {/* Import and custody: two quiet links where a banner and a pill
              were. What a sync is doing is said under the calendar, above. */}
          <View style={styles.quietLinks}>
            {/* An empty day already offers the import inside its own card,
                right above; saying it twice in a row helps nobody. */}
            {dayIsEmpty ? null : (
              <PressScale
                testID="calendar-sync-card-button"
                accessibilityRole="button"
                onPress={() => { setMorningNotice(false); openImportPicker(); }}
                disabled={syncDisabled}
                style={[styles.quietLink, syncDisabled && { opacity: 0.55 }]}
              >
                <Text style={styles.quietLinkText}>{syncing ? t('cal_syncing') : t('cal_import_short')}</Text>
              </PressScale>
            )}
            {isParent && !kidsHidden ? (
              <>
                {dayIsEmpty ? null : (
                  <Text style={styles.quietDot} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">·</Text>
                )}
                <PressScale testID="custody-setup" accessibilityRole="button" onPress={openCustody} style={styles.quietLink}>
                  <Text style={styles.quietLinkText}>{t('custody_title')}</Text>
                </PressScale>
              </>
            ) : null}
          </View>

          {/* Agenda panel, under the month it describes. "My agenda" is your
              own events; "Shared agenda" is the whole shared pool — items you
              shared (with an inline way to pull each back private) and items a
              co-parent shared with you (read-only, tagged "shared by …"). Both
              derive from the calendar's own `cards`, split by `shared_by_name`.
              The privacy control stays visible here rather than behind a tap —
              privacy you cannot find is privacy you do not trust. */}
          <KitCard style={[styles.bannerGap, styles.sharePanel]}>
            {(() => {
              // My agenda = my own events; Shared agenda = the whole shared
              // pool (mine shared + a co-parent's, told apart by shared_by_name).
              //
              // An agenda is what is coming, and this one was neither filtered
              // by date nor sorted — it showed the first two of whatever order
              // the server returned, so "My agenda" could open on a dentist
              // appointment from last month while this week sat out of sight
              // behind "show more". Soonest first, from today.
              //
              // Past events are not lost: the timeline below holds them behind
              // its own counted row. Nothing here decides they were done.
              const ahead = cards
                .filter((c) => {
                  const key = cardDateKey(c);
                  return !!key && key >= todayKey;
                })
                .sort((a, b) =>
                  new Date(a.due_date || '').getTime() - new Date(b.due_date || '').getTime());
              const myEvents = ahead.filter((c) => !c.shared_by_name);
              const sharedEvents = ahead.filter((c) => c.shared || c.shared_by_name);
              const items = agendaTab === 'mine' ? myEvents : sharedEvents;
              const privateCount = shareCounts?.private ?? 0;
              // A preview, with the rest a tap away.
              const shown = shareExpanded ? items : items.slice(0, 2);
              const hidden = items.length - shown.length;
              return (
              <>
            <View style={styles.shareHead}>
              <Eye color={ui.orange} size={16} />
              <Text style={styles.shareTitle}>{t('cal_share_view_title')}</Text>
            </View>

            <View style={styles.shareSeg}>
              <PressScale
                testID="agenda-tab-mine"
                accessibilityRole="button"
                onPress={() => { setAgendaTab('mine'); setShareExpanded(false); }}
                style={[styles.shareSegBtn, agendaTab === 'mine' && styles.shareSegOn]}
              >
                <Text style={[styles.shareSegText, agendaTab === 'mine' && styles.shareSegTextOn]}>{t('cal_agenda_mine')}</Text>
              </PressScale>
              <PressScale
                testID="agenda-tab-shared"
                accessibilityRole="button"
                onPress={() => { setAgendaTab('shared'); setShareExpanded(false); }}
                style={[styles.shareSegBtn, agendaTab === 'shared' && styles.shareSegOn]}
              >
                <Text style={[styles.shareSegText, agendaTab === 'shared' && styles.shareSegTextOn]}>{t('cal_agenda_shared')}</Text>
              </PressScale>
            </View>

            <View style={styles.shareRule}>
              <Lock color={ui.orangeText} size={15} />
              <Text style={styles.shareRuleText}>{t('cal_share_rule')}</Text>
            </View>

            {items.length === 0 ? (
              <View style={styles.coparentEmpty}>
                <Lock color={ui.muted} size={24} />
                <Text style={styles.coparentEmptyText}>
                  {agendaTab === 'mine' ? t('cal_agenda_mine_empty') : t('cal_agenda_shared_empty')}
                </Text>
              </View>
            ) : (
              <>
              <View style={styles.coparentList}>
                {(shown ?? []).map((c, i) => (
                  <View key={c.card_id} style={[styles.coparentRow, i < (shown ?? []).length - 1 && styles.coparentRowBorder]}>
                    <Users color={ui.mintText} size={17} />
                    {/* minWidth:0 lets this column actually shrink, so a long title
                        ellipsizes instead of squeezing itself down to one letter. */}
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={styles.coparentRowTitle} numberOfLines={1}>{cleanText(c.title)}</Text>
                      {/* The "Shared" tag rides on the meta line rather than as a
                          third column: it still says plainly why the item is
                          visible, without stealing width from the title. */}
                      {/* No "Shared" tag here: it rendered on the exact same
                          condition as the Make-private button to the right, so
                          it repeated what the button already says — and it stole
                          the width that left the time truncated mid-value
                          ("6:3…"). The date gets the whole line now. */}
                      <Text style={styles.coparentRowMeta} numberOfLines={1}>
                        {c.shared_by_name
                          ? t('cal_share_by', { name: c.shared_by_name }) + (c.due_date ? ' · ' + formatDateTimeShort(c.due_date) : '')
                          : (c.due_date ? formatDateTimeShort(c.due_date) : t('cal_share_no_date'))}
                      </Text>
                    </View>
                    {c.shared && !c.shared_by_name ? (
                      <PressScale
                        testID={`share-make-private-${c.card_id}`}
                        accessibilityRole="button"
                        accessibilityLabel={t('cal_share_make_private')}
                        disabled={makingPrivate === c.card_id}
                        onPress={() => makePrivateFromView(c)}
                        hitSlop={10}
                        style={styles.makePrivateBtn}
                      >
                        <Text style={styles.makePrivateText}>
                          {makingPrivate === c.card_id ? t('cal_share_making_private') : t('cal_share_make_private')}
                        </Text>
                      </PressScale>
                    ) : null}
                  </View>
                ))}
              </View>
              </>
            )}

            {/* The other half of the promise: how much stays yours — stated on the
                Shared tab, where "what's shared vs what isn't" is the question. */}
            {agendaTab === 'shared' && privateCount > 0 ? (
              <Text style={styles.sharePrivateNote}>
                {privateCount === 1 ? t('cal_share_private_note_one') : t('cal_share_private_note', { n: privateCount })}
              </Text>
            ) : null}
              {hidden > 0 ? (
                <PressScale
                  testID="share-show-all"
                  accessibilityRole="button"
                  onPress={() => setShareExpanded(true)}
                  style={styles.shareMoreBtn}
                >
                  <Text style={styles.shareMoreText}>{t('cal_share_show_all', { n: hidden })}</Text>
                </PressScale>
              ) : null}
              </>
              );
            })()}
          </KitCard>

          {/* Carpool Coordinator */}
          {!carpoolLocked && !kidsHidden ? <View style={{ marginTop: 18 }}><PremiumPreviewBanner /></View> : null}
          {kidsHidden ? null : carpoolLocked ? (
            <View style={styles.carpoolSection}>
              <View style={styles.carpoolHeader}>
                <Car color={ui.orange} size={18} />
                <Text style={styles.carpoolTitle}>{t('cal_carpool_schedule')}</Text>
                <LockBadge onPress={() => promptUpgrade('carpool')} />
              </View>
              <KitCard style={{ paddingHorizontal: 14 }}>
                <PressScale onPress={() => promptUpgrade('carpool')} style={styles.carpoolRow}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.carpoolName}>{t('cal_coordinate_carpools')}</Text>
                    <Text style={styles.carpoolSub}>{t('cal_carpool_upsell')}</Text>
                  </View>
                </PressScale>
              </KitCard>
            </View>
          ) : (
            /* Unlocked. The section renders whether or not there is anything
               in it: it used to be `carpools.length > 0 ? … : null`, and
               nothing could create the first row, so a household that had
               just PAID for Carpool Coordinator arrived at the place it was
               sold and found no trace of it. */
            <View style={styles.carpoolSection}>
              <View style={styles.carpoolHeader}>
                <Car color={ui.orange} size={18} />
                <Text style={styles.carpoolTitle}>{t('cal_carpool_schedule')}</Text>
                <View style={{ flex: 1 }} />
                <PressScale
                  testID="carpool-add"
                  accessibilityRole="button"
                  accessibilityLabel={t('cal_carpool_add')}
                  onPress={openCarpool}
                  hitSlop={10}
                  style={styles.carpoolAddBtn}
                >
                  <Plus color={ui.orangeText} size={15} />
                  <Text style={styles.carpoolAddText}>{t('cal_carpool_add')}</Text>
                </PressScale>
              </View>
              <KitCard style={{ paddingHorizontal: 14 }}>
                {carpools.length === 0 ? (
                  <Text style={styles.carpoolEmpty}>{t('cal_carpool_empty')}</Text>
                ) : sortCarpools(carpools).map((cp) => (
                  <View key={cp.carpool_id} style={styles.carpoolRow}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.carpoolName}>{cp.title}</Text>
                      <Text style={styles.carpoolSub}>
                        {t(`day_${cp.day_of_week}`)} · {cp.time}
                        {cp.driver_name ? ` · ${cp.driver_name}` : ''}
                        {cp.pickup_kids.length > 0 ? ` · ${cp.pickup_kids.join(', ')}` : ''}
                      </Text>
                    </View>
                    <PressScale
                      testID={`carpool-delete-${cp.carpool_id}`}
                      accessibilityRole="button"
                      accessibilityLabel={t('a11y_delete')}
                      onPress={() => confirmDeleteCarpool(cp)}
                      hitSlop={12}
                      style={{ padding: 4 }}
                    >
                      <Trash2 color={ui.muted} size={15} />
                    </PressScale>
                  </View>
                ))}
              </KitCard>
            </View>
          )}

          <View style={{ height: 120 }} />
      </TabScreen>

      <KeyboardAwareBottomSheet visible={!!selectedCard} onClose={() => setSelectedCard(null)} contentStyle={styles.detailSheet}>
        {selectedCard ? (
          <>
            <View style={styles.detailHeader}>
              <Text style={styles.detailTitle}>{cleanText(selectedCard.title)}</Text>
              <PressScale
                testID="card-edit"
                accessibilityRole="button"
                accessibilityLabel={t('card_edit')}
                onPress={() => { setEditing(selectedCard); setSelectedCard(null); }}
                style={styles.closeBtn}
              >
                <Pencil color={ui.text} size={18} />
              </PressScale>
              <PressScale
                  accessibilityRole="button"
                  accessibilityLabel={t('close')} onPress={() => setSelectedCard(null)} style={styles.closeBtn}>
                <X color={ui.text} size={20} />
              </PressScale>
            </View>
            <View style={styles.detailMetaRow}>
              <Clock color={ui.muted} size={17} />
              <Text style={styles.detailMetaText}>{formatDateTime(selectedCard.due_date)}</Text>
            </View>
            <View style={styles.detailMetaRow}>
              <User color={ui.muted} size={17} />
              <Text style={styles.detailMetaText}>{cleanText(selectedCard.assignee) || t('cal_unassigned')}</Text>
            </View>
            {(() => {
              const parts = parseDescription(selectedCard.description, t);
              const hasContent = parts.text || parts.location || parts.people || parts.links.length > 0;
              if (!hasContent) return <Text style={[styles.detailDescription, { color: ui.muted }]}>{t('cal_no_additional_details')}</Text>;
              return (
                <View style={styles.detailBody}>
                  {parts.text ? <Text style={styles.detailDescription}>{parts.text}</Text> : null}
                  {parts.location ? (
                    <Pressable
                      onPress={() => {
                        const q = encodeURIComponent(parts.location!);
                        openExternal(Platform.OS === 'ios' ? `maps:?q=${q}` : `geo:0,0?q=${q}`, t);
                      }}
                      style={styles.detailChip}
                    >
                      <MapPin color={ui.orange} size={16} />
                      <Text style={styles.detailChipText} numberOfLines={2}>{parts.location}</Text>
                      <ExternalLink color={ui.muted} size={13} />
                    </Pressable>
                  ) : null}
                  {parts.links.map((link, i) => (
                    <Pressable key={i} onPress={() => openExternal(link.url, t)} style={styles.detailChip}>
                      {link.isVideo ? <Video color={ui.orange} size={16} /> : <ExternalLink color={ui.orange} size={16} />}
                      <Text style={styles.detailChipText}>{link.label}</Text>
                      <ExternalLink color={ui.muted} size={13} />
                    </Pressable>
                  ))}
                  {parts.people ? (
                    <View style={styles.detailMetaRow}>
                      <Users color={ui.muted} size={17} />
                      <Text style={styles.detailMetaText}>{parts.people}</Text>
                    </View>
                  ) : null}
                </View>
              );
            })()}
            {selectedCard.shared ? (
              <View style={styles.sharedBadge}>
                <Users color={ui.mintText} size={16} />
                <Text style={styles.sharedBadgeText}>{t('cal_shared_with_coparent')}</Text>
              </View>
            ) : (() => {
              const assigneeLower = selectedCard.assignee?.trim().toLowerCase();
              const isChildItem = !!assigneeLower && childNames.has(assigneeLower);
              const doShare = () => {
                const id = selectedCard.card_id;
                Alert.alert(
                  t('cal_share_q'),
                  t('cal_share_body'),
                  [
                    { text: t('cal_cancel'), style: 'cancel' },
                    {
                      text: t('cal_share_action'),
                      onPress: async () => {
                        try {
                          await api.shareCard(id);
                          setCards((prev) => prev.map((c) => (c.card_id === id ? { ...c, shared: true } : c)));
                          setSelectedCard((prev) => (prev && prev.card_id === id ? { ...prev, shared: true } : prev));
                        } catch {
                          Alert.alert(t('cal_error'), t('cal_could_not_update'));
                        }
                      },
                    },
                  ],
                );
              };
              // A gentle nudge only for items that look like they're about a
              // child — personal items are never suggested for sharing.
              if (isChildItem) {
                return (
                  <View style={styles.shareNudge}>
                    <Text style={styles.shareNudgeText}>
                      {t('cal_share_child_nudge', { name: cleanText(selectedCard.assignee) })}
                    </Text>
                    <PressScale testID="calendar-share-card" onPress={doShare} style={styles.shareNudgeBtn}>
                      <Users color="#FFFFFF" size={18} />
                      <Text style={styles.shareNudgeBtnText}>{t('cal_share_action')}</Text>
                    </PressScale>
                  </View>
                );
              }
              return (
                <PressScale testID="calendar-share-card" onPress={doShare} style={styles.shareBtn}>
                  <Users color={ui.orange} size={18} />
                  <Text style={styles.shareBtnText}>{t('cal_share_with_coparent')}</Text>
                </PressScale>
              );
            })()}
            {selectedCard.type === 'BIRTHDAY' ? (
              <PressScale
                testID="calendar-open-gift-pot"
                onPress={() => {
                  const card = selectedCard;
                  setSelectedCard(null);
                  router.push({ pathname: '/gift-pot',
                    params: { cardId: card.card_id, name: cleanText(card.title) } } as never);
                }}
                style={styles.giftPotBtn}
              >
                <Gift color="#FFFFFF" size={18} />
                <Text style={styles.giftPotBtnText}>
                  {giftPotByCard[selectedCard.card_id] ? t('gp_open') : t('gp_start_cta')}
                </Text>
              </PressScale>
            ) : null}
            <PressScale
              testID="calendar-complete-card"
              onPress={() => {
                Alert.alert(
                  t('cal_mark_as_done_q'),
                  `"${cleanText(selectedCard.title)}" ${t('cal_move_to_history')}`,
                  [
                    { text: t('cal_cancel'), style: 'cancel' },
                    {
                      text: t('cal_done'),
                      onPress: async () => {
                        try {
                          await api.updateCard(selectedCard.card_id, { status: 'DONE' });
                          setCards((prev) => prev.filter((c) => c.card_id !== selectedCard.card_id));
                          setSelectedCard(null);
                        } catch {
                          Alert.alert(t('cal_error'), t('cal_could_not_update'));
                        }
                      },
                    },
                  ],
                );
              }}
              style={styles.completeBtn}
            >
              <CheckCircle2 color="#FFFFFF" size={18} />
              <Text style={styles.completeBtnText}>{t('cal_mark_as_done')}</Text>
            </PressScale>
          </>
        ) : null}
      </KeyboardAwareBottomSheet>

      {/* Where to import from. Every option plus a way out — the alert this
          replaces could only ever show three buttons on Android, which is
          exactly how many sources there are, so "Cancel" was dropped. */}
      <KeyboardAwareBottomSheet visible={importPickerOpen} onClose={() => setImportPickerOpen(false)} contentStyle={styles.detailSheet}>
        <View style={styles.detailHeader}>
          <Text style={styles.detailTitle}>{t('cal_import_title')}</Text>
          <PressScale
            testID="import-picker-close"
            accessibilityRole="button"
            accessibilityLabel={t('close')}
            onPress={() => setImportPickerOpen(false)}
            style={styles.closeBtn}
          >
            <X color={ui.text} size={20} />
          </PressScale>
        </View>
        <Text style={styles.importPickerSub}>{t('cal_import_subtitle')}</Text>

        {([
          { key: 'google' as const, label: t('cal_import_google'), testID: 'import-google' },
          { key: 'outlook' as const, label: t('cal_import_outlook'), testID: 'import-outlook' },
          { key: 'both' as const, label: t('cal_import_both'), testID: 'import-both' },
        ]).map((opt) => (
          <PressScale
            key={opt.key}
            testID={opt.testID}
            accessibilityRole="button"
            onPress={() => chooseImport(opt.key)}
            style={styles.importOption}
          >
            <IconTile bg={ui.orangeSoft} size={38} radius={12}>
              <CalendarDays color={ui.orange} size={18} />
            </IconTile>
            <Text style={styles.importOptionText}>{opt.label}</Text>
            <ChevronRight color={ui.muted} size={18} />
          </PressScale>
        ))}

        <PressScale
          testID="import-picker-cancel"
          accessibilityRole="button"
          onPress={() => setImportPickerOpen(false)}
          style={styles.importCancel}
        >
          <Text style={styles.importCancelText}>{t('cal_cancel')}</Text>
        </PressScale>
      </KeyboardAwareBottomSheet>

      {/* Alternating-custody setup. Parents only reach it (the legend hides the
          entry for helpers), and the server refuses a write from anyone else. */}
      <KeyboardAwareBottomSheet visible={custodyOpen} onClose={() => setCustodyOpen(false)} contentStyle={styles.detailSheet}>
        <View style={styles.detailHeader}>
          <Text style={styles.detailTitle}>{t('custody_title')}</Text>
          <PressScale testID="custody-close" accessibilityRole="button" accessibilityLabel={t('close')} onPress={() => setCustodyOpen(false)} style={styles.closeBtn}>
            <X color={ui.text} size={20} />
          </PressScale>
        </View>
        <Text style={styles.custodyModalSub}>{t('custody_subtitle')}</Text>

        <View style={styles.custodyToggleRow}>
          <Text style={styles.custodyToggleLabel}>{t('custody_enable')}</Text>
          <Switch
            testID="custody-enable"
            value={custEnabled}
            onValueChange={setCustEnabled}
            trackColor={{ true: ui.lavenderText, false: ui.line }}
            thumbColor="#FFFFFF"
          />
        </View>

        {custEnabled ? (
          <>
            <Text style={styles.custodyFieldLabel}>{t('custody_our_weeks_q')}</Text>
            <View style={styles.viewToggle}>
              <PressScale testID="custody-even" onPress={() => setCustWeeks('even')} style={[styles.viewToggleBtn, custWeeks === 'even' && styles.viewToggleOn]}>
                <Text style={[styles.viewToggleText, custWeeks === 'even' && styles.viewToggleTextOn]}>{t('custody_even_weeks')}</Text>
              </PressScale>
              <PressScale testID="custody-odd" onPress={() => setCustWeeks('odd')} style={[styles.viewToggleBtn, custWeeks === 'odd' && styles.viewToggleOn]}>
                <Text style={[styles.viewToggleText, custWeeks === 'odd' && styles.viewToggleTextOn]}>{t('custody_odd_weeks')}</Text>
              </PressScale>
            </View>

            <Text style={styles.custodyFieldLabel}>{t('custody_away_label_q')}</Text>
            <TextInput
              testID="custody-away-label" returnKeyType="done" onSubmitEditing={() => saveCustody()}
              value={custLabel}
              onChangeText={setCustLabel}
              placeholder={t('custody_away_placeholder')}
              placeholderTextColor={ui.muted}
              maxLength={40}
              style={styles.custodyInput}
            />
          </>
        ) : null}

        <PressScale testID="custody-save" accessibilityRole="button" onPress={saveCustody} disabled={custSaving} style={[styles.custodySaveBtn, custSaving && { opacity: 0.6 }]}>
          {custSaving ? <ActivityIndicator color="#FFFFFF" /> : <Text style={styles.custodySaveText}>{t('custody_save')}</Text>}
        </PressScale>
      </KeyboardAwareBottomSheet>

      <KeyboardAwareBottomSheet visible={carpoolOpen} onClose={() => setCarpoolOpen(false)} contentStyle={styles.detailSheet}>
        <View style={styles.detailHeader}>
          <Text style={styles.detailTitle}>{t('cal_carpool_add')}</Text>
          <PressScale testID="carpool-close" accessibilityRole="button" accessibilityLabel={t('close')} onPress={() => setCarpoolOpen(false)} style={styles.closeBtn}>
            <X color={ui.text} size={20} />
          </PressScale>
        </View>

        <Text style={styles.custodyFieldLabel}>{t('cal_carpool_what')}</Text>
        <TextInput
          testID="carpool-title"
          value={cpTitle}
          onChangeText={setCpTitle}
          placeholder={t('cal_carpool_what_hint')}
          placeholderTextColor={ui.muted}
          maxLength={80}
          style={styles.custodyInput}
        />

        <Text style={styles.custodyFieldLabel}>{t('cal_carpool_which_day')}</Text>
        <View style={styles.cpDayRow}>
          {CARPOOL_DAYS.map((day) => {
            const on = cpDay === day;
            return (
              <PressScale
                key={day}
                testID={`carpool-day-${day}`}
                accessibilityRole="button"
                accessibilityState={{ selected: on }}
                accessibilityLabel={t(`day_${day}`)}
                onPress={() => setCpDay(day)}
                style={[styles.cpDayChip, on && styles.cpDayChipOn]}
              >
                <Text style={[styles.cpDayText, on && styles.cpDayTextOn]}>{t(`day_${day}`).slice(0, 3)}</Text>
              </PressScale>
            );
          })}
        </View>

        <Text style={styles.custodyFieldLabel}>{t('cal_carpool_what_time')}</Text>
        <View style={styles.cpTimeWrap}>
          <Clock color={ui.muted} size={15} />
          <TextInput
            testID="carpool-time"
            value={cpTime}
            onChangeText={setCpTime}
            placeholder="HH:mm"
            placeholderTextColor={ui.muted}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={5}
            style={styles.cpTimeInput}
          />
        </View>

        <Text style={styles.custodyFieldLabel}>{t('cal_carpool_who_drives')}</Text>
        <TextInput
          testID="carpool-driver"
          value={cpDriver}
          onChangeText={setCpDriver}
          placeholder={t('cal_carpool_who_drives_hint')}
          placeholderTextColor={ui.muted}
          maxLength={60}
          style={styles.custodyInput}
        />

        {/* Only when there is somebody to offer. An empty row of chips under
            a heading reads as a feature that failed to load. */}
        {kidNames.length > 0 ? (
          <>
            <Text style={styles.custodyFieldLabel}>{t('cal_carpool_who_rides')}</Text>
            <View style={styles.cpKidRow}>
              {kidNames.map((name) => {
                const on = cpKids.includes(name);
                return (
                  <PressScale
                    key={name}
                    testID={`carpool-kid-${name}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: on }}
                    accessibilityLabel={name}
                    onPress={() => toggleCarpoolKid(name)}
                    style={[styles.cpKidChip, on && styles.cpKidChipOn]}
                  >
                    <Text style={[styles.cpKidText, on && styles.cpKidTextOn]}>{name}</Text>
                  </PressScale>
                );
              })}
            </View>
          </>
        ) : null}

        <Text style={styles.custodyFieldLabel}>{t('cal_carpool_notes')}</Text>
        <TextInput
          testID="carpool-notes"
          value={cpNotes}
          onChangeText={setCpNotes}
          placeholder={t('cal_carpool_notes_hint')}
          placeholderTextColor={ui.muted}
          maxLength={200}
          style={styles.custodyInput}
        />

        <PressScale
          testID="carpool-save"
          accessibilityRole="button"
          onPress={saveCarpool}
          disabled={cpSaving || !carpoolReady(cpTitle, cpDay, cpTime)}
          style={[styles.cpSaveBtn, (cpSaving || !carpoolReady(cpTitle, cpDay, cpTime)) && { opacity: 0.5 }]}
        >
          {cpSaving ? <ActivityIndicator color="#FFFFFF" /> : <Text style={styles.cpSaveText}>{t('cal_carpool_save')}</Text>}
        </PressScale>
      </KeyboardAwareBottomSheet>

      <KeyboardAwareBottomSheet visible={peopleOpen} onClose={() => setPeopleOpen(false)} contentStyle={styles.detailSheet}>
        <View style={styles.detailHeader}>
          <Text style={styles.detailTitle} accessibilityRole="header">{t('cal_whose')}</Text>
          <PressScale testID="calendar-people-close" accessibilityRole="button" accessibilityLabel={t('close')} onPress={() => setPeopleOpen(false)} style={styles.closeBtn}>
            <X color={ui.text} size={20} />
          </PressScale>
        </View>
        <View style={styles.peopleList}>
          <PressScale
            testID="calendar-person-all"
            accessibilityRole="button"
            accessibilityState={{ selected: !person }}
            onPress={() => { setPersonId(null); setPeopleOpen(false); }}
            style={[styles.personRow, !person && styles.personRowOn]}
          >
            <View style={styles.personAll}><Users color={ui.orangeText} size={20} /></View>
            <Text style={styles.personName}>{t('cal_everyone')}</Text>
            {!person ? <CheckCircle2 color={ui.orangeText} size={20} /> : null}
          </PressScale>
          {people.map((m) => {
            const on = person?.member_id === m.member_id;
            return (
              <PressScale
                key={m.member_id}
                testID={`calendar-person-${m.member_id}`}
                accessibilityRole="button"
                accessibilityState={{ selected: on }}
                accessibilityLabel={m.name}
                onPress={() => { setPersonId(on ? null : m.member_id); setPeopleOpen(false); }}
                style={[styles.personRow, on && styles.personRowOn]}
              >
                <PersonAvatar name={m.name} avatar={m.avatar} size={40} ring={false} />
                <Text style={styles.personName} numberOfLines={1}>
                  {m.is_me ? t('home_you') : firstNameOf(m.name)}
                </Text>
                {on ? <CheckCircle2 color={ui.orangeText} size={20} /> : null}
              </PressScale>
            );
          })}
        </View>
      </KeyboardAwareBottomSheet>

      {/* One screen, two modes: the add sheet edits an existing card too, so
          there is no second copy of every field to drift out of step. */}
      {/* Mounted only while open, so each review starts from a clean slate
          without a reset effect. */}
      {reviewOpen ? (
      <ReviewImportSheet
        visible
        onClose={() => { setReviewOpen(false); load(); refreshPending(); }}
        onDone={(created) => {
          if (created > 0) showToast(t('review_added', { n: created }), 'success');
        }}
      />
      ) : null}
      <AddCardModal
        visible={!!editing}
        editCard={editing}
        onClose={() => setEditing(null)}
        onCreated={() => { setEditing(null); load(); }}
      />

      <AddCardModal
        visible={addOpen}
        onClose={() => { setAddOpen(false); setAddDraft(null); }}
        onCreated={() => { logEvent('card_created'); load(); }}
        initialSource="MANUAL"
        initialDraft={addDraft}
      />

      <AppToast visible={Boolean(toast)} message={toast?.message || null} tone={toast?.tone || 'info'} />
    </SwipeableTabView>
  );
}

const createStyles = (ui: UIColors) => StyleSheet.create({
  container: { flex: 1, backgroundColor: ui.bg },
  scroll: { paddingHorizontal: 20, paddingTop: 8 },
  pendingPill: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: ui.orangeSoft, borderWidth: 1, borderColor: ui.line,
    borderRadius: 14, paddingVertical: 10, paddingHorizontal: 12,
    marginTop: 10,
  },
  pendingPillText: {
    color: ui.orangeText, fontFamily: 'Figtree_600SemiBold', fontSize: 13, flex: 1,
  },

  morningNotice: {
    flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 16,
    backgroundColor: ui.mint, borderRadius: 14, paddingVertical: 11, paddingHorizontal: 13,
  },
  morningNoticeText: { flex: 1, color: ui.mintText, fontFamily: 'Figtree_600SemiBold', fontSize: 12.5, lineHeight: 17 },
  morningDismiss: { padding: 2 },
  bannerGap: { marginTop: 18 },

  calCard: { marginTop: 16, padding: 16, alignItems: 'center' },
  monthHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', width: '100%', marginBottom: 14 },
  monthNav: { width: 44, height: 44, borderRadius: 99, borderWidth: 1, borderColor: ui.line, alignItems: 'center', justifyContent: 'center' },
  monthTitle: { color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 15.5, letterSpacing: -0.2, flexShrink: 1 },
  weekHeader: { flexDirection: 'row', alignSelf: 'center', marginBottom: 6 },
  weekLabel: { textAlign: 'center', fontFamily: 'Figtree_700Bold', fontSize: 12, color: ui.muted },
  monthRow: { flexDirection: 'row', alignItems: 'center' },
  weekNumCell: { alignItems: 'center', justifyContent: 'center' },
  // Quiet on purpose: it is a reference, not a thing to tap. It has to be
  // legible to somebody checking it against a court document, and invisible to
  // everybody else.
  weekNumText: { fontFamily: 'Figtree_600SemiBold', fontSize: 9.5, color: ui.muted, letterSpacing: -0.2 },
  dayCell: { alignItems: 'center', justifyContent: 'center', borderRadius: 14 },
  dayCellSelected: { backgroundColor: ui.orangeDeep },
  viewToggle: { flexDirection: 'row', gap: 6, alignSelf: 'center', marginBottom: 12, backgroundColor: ui.soft, borderRadius: 10, padding: 3 },
  viewToggleBtn: { paddingHorizontal: 18, paddingVertical: 6, borderRadius: 8 },
  viewToggleOn: { backgroundColor: ui.card },
  viewToggleText: { fontFamily: 'Figtree_700Bold', fontSize: 13, color: ui.muted },
  viewToggleTextOn: { color: ui.text },
  custodyLegend: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 16, marginBottom: 12 },
  custodyLegendItem: { flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1, minWidth: 0 },
  custodySwatch: { width: 12, height: 12, borderRadius: 4 },
  custodyLegendText: { fontFamily: 'Figtree_600SemiBold', fontSize: 12, color: ui.muted, flexShrink: 1 },
  custodyEditBtn: { width: 30, height: 30, borderRadius: 9999, alignItems: 'center', justifyContent: 'center', backgroundColor: ui.soft },
  custodyModalSub: { color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 14, lineHeight: 20, marginTop: 8, marginBottom: 18 },
  custodyToggleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  custodyToggleLabel: { flex: 1, color: ui.text, fontFamily: 'Figtree_700Bold', fontSize: 15 },
  carpoolAddBtn: { flexDirection: 'row', alignItems: 'center', gap: 5, backgroundColor: ui.orangeSoft, borderRadius: 999, paddingHorizontal: 11, paddingVertical: 6 },
  carpoolAddText: { color: ui.orangeText, fontFamily: 'Figtree_700Bold', fontSize: 13 },
  carpoolEmpty: { color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 13.5, lineHeight: 20, paddingVertical: 14 },
  // All seven share the row evenly. Sized by padding, the widest day pushed
  // Sunday onto a line of its own, which reads as a row that failed to fit
  // rather than a week.
  cpDayRow: { flexDirection: 'row', gap: 5 },
  cpDayChip: { flex: 1, minWidth: 0, paddingHorizontal: 2, paddingVertical: 9, borderRadius: 12, borderWidth: 1, borderColor: ui.line, backgroundColor: ui.soft, alignItems: 'center', justifyContent: 'center' },
  cpDayChipOn: { backgroundColor: ui.orange, borderColor: ui.orange },
  cpDayText: { color: ui.muted, fontFamily: 'Figtree_700Bold', fontSize: 13 },
  cpDayTextOn: { color: '#FFFFFF' },
  cpTimeWrap: { flexDirection: 'row', alignItems: 'center', gap: 9, borderWidth: 1, borderColor: ui.line, borderRadius: 14, paddingHorizontal: 14, backgroundColor: ui.soft },
  cpTimeInput: { flex: 1, paddingVertical: 12, fontFamily: 'Figtree_600SemiBold', fontSize: 15, color: ui.text },
  cpKidRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 7 },
  cpKidChip: { paddingHorizontal: 13, paddingVertical: 9, borderRadius: 999, borderWidth: 1, borderColor: ui.line, backgroundColor: ui.soft },
  cpKidChipOn: { backgroundColor: ui.orangeSoft, borderColor: ui.orange },
  cpKidText: { color: ui.muted, fontFamily: 'Figtree_600SemiBold', fontSize: 13.5 },
  cpKidTextOn: { color: ui.orangeText, fontFamily: 'Figtree_700Bold' },
  // Not custodySaveBtn: that one is lavender because custody is the lavender
  // feature. Borrowing it put a purple primary button on an orange sheet.
  cpSaveBtn: { marginTop: 24, height: 52, borderRadius: 9999, alignItems: 'center', justifyContent: 'center', backgroundColor: ui.orange },
  cpSaveText: { color: '#FFFFFF', fontFamily: 'Figtree_800ExtraBold', fontSize: 15 },
  custodyFieldLabel: { color: ui.text, fontFamily: 'Figtree_700Bold', fontSize: 14, marginTop: 20, marginBottom: 10 },
  custodyInput: { borderWidth: 1, borderColor: ui.line, borderRadius: 14, paddingHorizontal: 14, paddingVertical: 12, fontFamily: 'Figtree_500Medium', fontSize: 15, color: ui.text, backgroundColor: ui.soft },
  custodySaveBtn: { marginTop: 24, height: 52, borderRadius: 9999, alignItems: 'center', justifyContent: 'center', backgroundColor: ui.lavenderText },
  custodySaveText: { color: '#FFFFFF', fontFamily: 'Figtree_800ExtraBold', fontSize: 15 },
  weekStrip: { flexDirection: 'row', justifyContent: 'space-between', alignSelf: 'center', paddingVertical: 2 },
  weekDayCell: { alignItems: 'center', justifyContent: 'center', gap: 3, paddingVertical: 8, borderRadius: 14 },
  weekDayLabel: { fontFamily: 'Figtree_700Bold', fontSize: 11 },
  dayNumber: { fontFamily: 'Figtree_700Bold', fontSize: 15.5, includeFontPadding: false, textAlign: 'center' },
  // A fixed-height row, so a day with nothing on it stands as tall as one
  // with three people's dots.
  dayDots: { flexDirection: 'row', gap: 3, height: 5, marginTop: 5 },
  dayDot: { width: 5, height: 5, borderRadius: 99 },

  // The row of faces above the month.
  // The chosen one is ink on the page's own colour: readable in both themes
  // without a third colour to keep in step.

  // flex-start, not baseline: a day name that wraps to two lines would drag
  // "Add event" down to sit beside the second line.
  dayHead: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, marginTop: 24, marginBottom: 12 },
  // Today's date, where the painting was.
  todayTile: { width: 66, height: 72, borderRadius: 20, borderWidth: 1, borderColor: ui.line, backgroundColor: ui.card, overflow: 'hidden' },
  todayTileTop: { height: 22, backgroundColor: ui.orangeDeep, alignItems: 'center', justifyContent: 'center' },
  todayTileMonth: { color: '#FFFFFF', fontFamily: 'Figtree_800ExtraBold', fontSize: 11, letterSpacing: 1.5 },
  todayTileBody: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  todayTileDay: { color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 26, lineHeight: 28, letterSpacing: -0.5 },
  todayTileWeekday: { color: ui.muted, fontFamily: 'Figtree_700Bold', fontSize: 11.5 },
  addBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, paddingHorizontal: 16, borderRadius: 9999, backgroundColor: ui.orangeDeep },
  addBtnText: { color: '#FFFFFF', fontFamily: 'Figtree_800ExtraBold', fontSize: 14 },
  // The dates in the card's head: the switch between week and month.
  rangeBtn: { flex: 1, minHeight: 44, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6 },
  rangeTop: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  rangeSub: { color: ui.muted, fontFamily: 'Figtree_700Bold', fontSize: 12.5, marginTop: 1 },
  // Whose agenda.
  peopleBtn: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44, paddingLeft: 6, paddingRight: 12, borderRadius: 9999, borderWidth: 1, borderColor: ui.line, backgroundColor: ui.card, maxWidth: 160 },
  peopleFaces: { flexDirection: 'row', alignItems: 'center' },
  peopleFace: { borderRadius: 99, borderWidth: 2, borderColor: ui.card },
  peopleBtnText: { color: ui.text, fontFamily: 'Figtree_700Bold', fontSize: 14, flexShrink: 1 },
  peopleList: { gap: 8, marginTop: 6 },
  personRow: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 56, paddingHorizontal: 12, borderRadius: 18, borderWidth: 1, borderColor: ui.line },
  personRowOn: { backgroundColor: ui.soft },
  personAll: { width: 40, height: 40, borderRadius: 20, backgroundColor: ui.orangeSoft, alignItems: 'center', justifyContent: 'center' },
  personName: { flex: 1, color: ui.text, fontFamily: 'Figtree_700Bold', fontSize: 16 },
  // An event: the time, then the card.
  eventRow: { flexDirection: 'row', alignItems: 'stretch', gap: 10 },
  eventTime: { width: 60, alignItems: 'flex-end', paddingTop: 13 },
  eventDayLabel: { color: ui.muted, fontFamily: 'Figtree_800ExtraBold', fontSize: 11.5 },
  eventClock: { color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 15 },
  eventAmpm: { color: ui.muted, fontFamily: 'Figtree_700Bold', fontSize: 11 },
  eventAllDay: { color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 12, lineHeight: 15, textAlign: 'right' },
  nowLine: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  nowClock: { width: 60, textAlign: 'right', color: ui.orangeText, fontFamily: 'Figtree_800ExtraBold', fontSize: 12.5 },
  nowDot: { width: 9, height: 9, borderRadius: 99, backgroundColor: ui.orange },
  nowRule: { flex: 1, height: 2, borderRadius: 2, backgroundColor: ui.orange },
  nowText: { color: ui.orangeText, fontFamily: 'Figtree_800ExtraBold', fontSize: 12.5 },
  nextUp: { marginTop: 22, gap: 8 },
  nextUpLabel: { color: ui.muted, fontFamily: 'Figtree_800ExtraBold', fontSize: 13, letterSpacing: 0.4, textTransform: 'uppercase' },
  emptyAddBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 48, paddingHorizontal: 20, borderRadius: 9999, backgroundColor: ui.orangeDeep, marginTop: 16 },
  emptyAddText: { color: '#FFFFFF', fontFamily: 'Figtree_800ExtraBold', fontSize: 15 },
  syncRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 14, minHeight: 44 },
  syncNote: { flex: 1, color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 13, lineHeight: 18 },
  syncCancel: { minHeight: 44, paddingHorizontal: 8, justifyContent: 'center' },
  quietLinks: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center', gap: 6, marginTop: 14 },
  quietLink: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44, paddingHorizontal: 10, justifyContent: 'center' },
  quietLinkText: { color: ui.orangeText, fontFamily: 'Figtree_700Bold', fontSize: 14 },
  quietDot: { color: ui.muted, fontSize: 16 },
  dayHeadTitle: { color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 19, letterSpacing: -0.3, flex: 1 },
  dayHeadCount: { color: ui.muted, fontFamily: 'Figtree_600SemiBold', fontSize: 14 },

  empty: { paddingVertical: 26, paddingHorizontal: 20, alignItems: 'center', borderWidth: 2, borderStyle: 'dashed', borderColor: ui.line, borderRadius: 24 },
  emptyIcon: { width: 54, height: 54, borderRadius: 16, backgroundColor: ui.soft, alignItems: 'center', justifyContent: 'center', marginBottom: 14 },
  emptyText: { color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 17, textAlign: 'center' },
  emptyHint: { color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 13.5, lineHeight: 20, textAlign: 'center', marginTop: 6 },
  emptySyncBtn: { minHeight: 44, paddingHorizontal: 14, alignItems: 'center', justifyContent: 'center', marginTop: 4 },
  emptySyncText: { color: ui.orangeText, fontFamily: 'Figtree_800ExtraBold', fontSize: 14 },

  timeline: { gap: 8 },
  earlierRow: {
    alignItems: 'center', paddingVertical: 11, borderRadius: 14,
    backgroundColor: ui.card, borderWidth: 1, borderColor: ui.line,
  },
  earlierText: { fontFamily: 'Figtree_600SemiBold', fontSize: 12.5, color: ui.muted },
  earlierEmpty: {
    fontFamily: 'Figtree_500Medium', fontSize: 13, color: ui.muted,
    paddingVertical: 18, textAlign: 'center',
  },
  dayGroup: { gap: 8 },
  dayGroupTitle: { color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 17, letterSpacing: -0.2, marginTop: 8, marginBottom: 2 },
  // Face, words: a card in the person's colour, the way the mockup drew it.
  eventCard: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12, paddingHorizontal: 14, borderRadius: 20 },
  eventCardPlain: { backgroundColor: ui.card, borderWidth: 1, borderColor: ui.line },
  eventFace: { width: 42, height: 42 },
  eventIcon: {
    width: 42, height: 42, borderRadius: 21, backgroundColor: ui.soft, borderWidth: 1, borderColor: ui.line,
    alignItems: 'center', justifyContent: 'center',
  },
  eventIconGlyph: { fontSize: 22, lineHeight: 27, textAlign: 'center' },
  // The event's own picture, on the corner of the face it belongs to.
  eventBadge: {
    position: 'absolute', right: -6, bottom: -4, width: 22, height: 22, borderRadius: 11,
    backgroundColor: ui.card, borderWidth: 1, borderColor: ui.line, alignItems: 'center', justifyContent: 'center',
  },
  eventBadgeGlyph: { fontSize: 12, lineHeight: 15, textAlign: 'center' },
  eventTitle: { color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 15, lineHeight: 20 },
  eventSub: { color: ui.muted, fontFamily: 'Figtree_600SemiBold', fontSize: 13, marginTop: 2 },
  potChip: { flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 4, alignSelf: 'flex-start', backgroundColor: ui.orangeSoft, borderRadius: 99, paddingHorizontal: 8, paddingVertical: 2 },
  potChipText: { color: ui.orangeText, fontFamily: 'Figtree_800ExtraBold', fontSize: 11 },

  detailSheet: { backgroundColor: ui.card, borderTopLeftRadius: 30, borderTopRightRadius: 30, borderWidth: 1, borderColor: ui.line, padding: 24, paddingBottom: 110 },
  detailHeader: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 },
  detailTitle: { flex: 1, color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 24, lineHeight: 30, letterSpacing: -0.4 },
  closeBtn: { width: 42, height: 42, borderRadius: 9999, borderWidth: 1, borderColor: ui.line, backgroundColor: ui.soft, alignItems: 'center', justifyContent: 'center' },
  detailMetaRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 14 },
  detailMetaText: { flex: 1, color: ui.muted, fontFamily: 'Figtree_600SemiBold', fontSize: 15, lineHeight: 21 },
  detailBody: { marginTop: 16, gap: 10 },
  detailDescription: { color: ui.text, fontFamily: 'Figtree_500Medium', fontSize: 16, lineHeight: 24 },
  detailChip: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 12, paddingHorizontal: 14, borderRadius: 14, borderWidth: 1, borderColor: ui.line, backgroundColor: ui.soft },
  detailChipText: { flex: 1, color: ui.text, fontFamily: 'Figtree_600SemiBold', fontSize: 14, lineHeight: 20 },
  completeBtn: { marginTop: 24, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 9, minHeight: 54, borderRadius: 99, backgroundColor: ui.orangeDeep },
  completeBtnText: { color: '#FFFFFF', fontFamily: 'Figtree_800ExtraBold', fontSize: 16 },
  giftPotBtn: { marginTop: 24, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 9, minHeight: 54, borderRadius: 99, backgroundColor: ui.orange },
  giftPotBtnText: { color: '#FFFFFF', fontFamily: 'Figtree_800ExtraBold', fontSize: 16 },
  shareBtn: { marginTop: 20, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, minHeight: 50, borderRadius: 99, borderWidth: 1.5, borderColor: ui.orange + '66', backgroundColor: ui.orangeSoft },
  shareBtnText: { color: ui.orangeText, fontFamily: 'Figtree_800ExtraBold', fontSize: 15 },
  sharedBadge: { marginTop: 20, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, minHeight: 46, borderRadius: 99, backgroundColor: ui.mint },
  sharedBadgeText: { color: ui.mintText, fontFamily: 'Figtree_700Bold', fontSize: 14 },
  shareNudge: { marginTop: 20, padding: 14, borderRadius: 18, borderWidth: 1.5, borderColor: ui.orange + '55', backgroundColor: ui.orangeSoft, gap: 12 },
  shareNudgeText: { color: ui.text, fontFamily: 'Figtree_600SemiBold', fontSize: 14, lineHeight: 20 },
  shareNudgeBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, minHeight: 46, borderRadius: 99, backgroundColor: ui.orangeDeep },
  shareNudgeBtnText: { color: '#FFFFFF', fontFamily: 'Figtree_800ExtraBold', fontSize: 15 },
  coparentLink: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, marginTop: 12, paddingVertical: 6 },
  importPickerSub: { color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 13.5, lineHeight: 20, marginTop: 4 },
  importOption: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 13, borderBottomWidth: 1, borderBottomColor: ui.line },
  importOptionText: { flex: 1, color: ui.text, fontFamily: 'Figtree_700Bold', fontSize: 15 },
  importCancel: { marginTop: 16, alignItems: 'center', paddingVertical: 13, borderRadius: 999, backgroundColor: ui.soft },
  importCancelText: { color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 14 },
  coparentLinkTitle: { color: ui.text, fontFamily: 'Figtree_700Bold', fontSize: 14 },
  coparentLinkSub: { color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 12.5, marginTop: 2 },
  coparentTitleWrap: { flexDirection: 'row', alignItems: 'center', gap: 9, flex: 1 },
  coparentSubtitle: { color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 13, lineHeight: 19, marginTop: 4, marginBottom: 4 },
  coparentEmpty: { alignItems: 'center', gap: 12, paddingVertical: 34 },
  coparentEmptyText: { color: ui.muted, fontFamily: 'Figtree_600SemiBold', fontSize: 14, textAlign: 'center', paddingHorizontal: 24, lineHeight: 20 },
  coparentList: { marginTop: 8 },
  coparentRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10 },
  coparentRowBorder: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: ui.line },
  coparentRowTitle: { color: ui.text, fontFamily: 'Figtree_700Bold', fontSize: 15 },
  coparentRowMeta: { flex: 1, minWidth: 0, color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 12.5 },

  sharePanel: { padding: 13 },
  shareHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  shareTitle: { color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 15 },
  shareMoreBtn: { alignItems: 'center', paddingVertical: 11, marginTop: 4 },
  shareMoreText: { color: ui.orangeText, fontFamily: 'Figtree_700Bold', fontSize: 13 },
  shareSeg: { flexDirection: 'row', backgroundColor: ui.soft, borderRadius: 14, borderWidth: 1, borderColor: ui.line, padding: 3, gap: 4, marginTop: 10 },
  shareSegBtn: { flex: 1, alignItems: 'center', paddingVertical: 7, borderRadius: 10 },
  // The design's central mechanic is knowing which way you are facing. This
  // was `ui.card` on a `ui.soft` track: 1.15:1 in light, and INVERTED in
  // dark, where card is darker than soft — so the unselected half read as
  // the raised one. Brand fill plus a real border survives both themes.
  shareSegOn: { backgroundColor: ui.orangeSoft, borderWidth: 1.5, borderColor: ui.orange },
  shareSegText: { color: ui.muted, fontFamily: 'Figtree_700Bold', fontSize: 12.5 },
  shareSegTextOn: { color: ui.text },
  shareRule: { flexDirection: 'row', alignItems: 'center', gap: 9, backgroundColor: ui.orangeSoft, borderRadius: 14, paddingHorizontal: 13, paddingVertical: 9, marginTop: 10 },
  shareRuleText: { flex: 1, color: ui.orangeText, fontFamily: 'Figtree_600SemiBold', fontSize: 12.5, lineHeight: 18 },
  makePrivateBtn: { paddingVertical: 8, paddingHorizontal: 12, borderRadius: 999, borderWidth: 1, borderColor: ui.orange },
  makePrivateText: { color: ui.orangeText, fontFamily: 'Figtree_800ExtraBold', fontSize: 12.5 },
  shareTag: { backgroundColor: ui.mint, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2 },
  shareTagText: { color: ui.mintText, fontFamily: 'Figtree_800ExtraBold', fontSize: 10, letterSpacing: 0.4, textTransform: 'uppercase' },
  shareMetaRow: { flexDirection: 'row', alignItems: 'center', gap: 7, marginTop: 4 },
  shareCountLabel: { color: ui.muted, fontFamily: 'Figtree_800ExtraBold', fontSize: 11, letterSpacing: 0.5, textTransform: 'uppercase', marginTop: 16 },
  sharePrivateNote: { color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 12.5, lineHeight: 18, textAlign: 'center', marginTop: 14, paddingHorizontal: 8 },

  carpoolSection: { marginTop: 24 },
  carpoolHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 10 },
  carpoolTitle: { color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 17 },
  carpoolRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: ui.line },
  carpoolName: { color: ui.text, fontFamily: 'Figtree_700Bold', fontSize: 15 },
  carpoolSub: { color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 12, marginTop: 2, textTransform: 'capitalize' },
});
