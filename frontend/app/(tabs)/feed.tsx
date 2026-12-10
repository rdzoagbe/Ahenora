import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Keyboard,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import {
  AlertTriangle,
  ArrowUp,
  BarChart3,
  Bell,
  Cake,
  GraduationCap,
  Mail,
  PenLine,
  Plane,
  Search as SearchIcon,
  Settings as SettingsIcon,
  CalendarDays,
  Camera,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  ExternalLink,
  History,
  MapPin,
  Megaphone,
  MessageSquare,
  Pencil,
  Plus,
  Star,
  Trash2,
  User,
  UserPlus,
  Users,
  X,
} from 'lucide-react-native';

import { useBreakpoint } from '../../src/responsive';
import { cleanText, openExternal, parseDescription } from '../../src/eventDescription';
import { SwipeableTabView } from '../../src/components/SwipeableTabView';
import { PressScale } from '../../src/components/PressScale';
import { AddCardModal } from '../../src/components/AddCardModal';
import { CameraCaptureModal } from '../../src/components/CameraCaptureModal';
import { PersonAvatar } from '../../src/components/PersonAvatar';
import KeyboardAwareBottomSheet from '../../src/components/KeyboardAwareBottomSheet';
import { TabScreen } from '../../src/components/TabScreen';
import { GettingStarted } from '../../src/components/GettingStarted';
import { Day7Card } from '../../src/components/Day7Card';
import { TrialCard } from '../../src/components/TrialCard';
import { FreeChangeCard } from '../../src/components/FreeChangeCard';
import { UpgradeBanner } from '../../src/components/UpgradeBanner';
import { CoParentNudge } from '../../src/components/CoParentNudge';
import { CaptureMenuSheet } from '../../src/components/CaptureMenuSheet';
import { keepRoomFilter, roomFilterWorthShowing, roomsInUse } from '../../src/rooms';
import { NotificationsNudge } from '../../src/components/NotificationsNudge';
import { GiftingStrip } from '../../src/components/GiftingStrip';
import { CoParentBalance } from '../../src/components/CoParentBalance';
import { FamilyPulse, PulseShopItem } from '../../src/components/FamilyPulse';
import { DoneCard, completedForHome } from '../../src/components/DoneCard';
import { HomeQuickActions } from '../../src/components/HomeQuickActions';
import { HomeNextUp, HomeTiles, HomeWeekStrip } from '../../src/components/HomeDay';
import { HomeApprovals, ApprovalRow } from '../../src/components/HomeApprovals';
import { PopIn, PulseDot, successTap } from '../../src/components/Motion';
import { dayRows, doneToday, nextUp, nowLineAt, weekAhead, weekPlans } from '../../src/homeDay';
import { tileFor, TileIconKey } from '../../src/homeTiles';
import { custodySentence, dinnerTonight, isChild, livesAlone } from '../../src/homeFamily';
import { activityPhrase } from '../../src/activityPhrase';
import { isSoloHousehold } from '../../src/household';
import { useStore } from '../../src/store';
import { usePremiumGate, LockBadge, PremiumPreviewBanner } from '../../src/components/PremiumGate';
import { useUI, UIColors } from '../../src/components/Kit';
import PolicyNotice from '../../src/components/PolicyNotice';
import { whereItWent } from '../../src/shoppingAisles';
import { cache } from '../../src/cache';
import { api, logEvent, ActivityEntry, Announcement, Card, CardType, ChatThreadSummary, CustodyConfig, FamilyMember, GiftPot, MealPlan, SantaDraw, HandoffNote, WeeklyReport , Room } from '../../src/api';
import { syncCardReminderNotifications, syncMorningDigest, syncDinnerReminder, syncSundayRecap, ensureAskedNotificationPermissionOnce } from '../../src/notifications';
import { logger } from '../../src/logger';
import { refreshOutcome } from '../../src/refreshOutcome';
import { apiErrorText } from '../../src/apiError';
import { isoWeek, localeFor, displayLocale } from '../../src/utils/date';
import { recordWin } from '../../src/reviewPrompt';
import AppToast from '../../src/components/AppToast';
import { useToast } from '../../src/hooks/useToast';
import { detectCaptureIntent } from '../../src/captureIntent';
import { onCaptureFocus } from '../../src/captureFocus';
import { formatMoney } from '../../src/money';

/** What a scan hands the composer. */
interface ScanDraft {
  transcript: string;
  type: CardType;
  title: string;
  description: string;
  assignee: string;
  due_date?: string | null;
  image_base64?: string | null;
  vault_category?: string;
  save_to_vault?: boolean;
  // Carried from the document scan so the sheet can offer the calendar.
  is_event?: boolean;
  expires_on?: string | null;
  location?: string | null;
}



function dueTime(card: Card) {
  if (!card.due_date) return null;
  const time = new Date(card.due_date).getTime();
  return Number.isNaN(time) ? null : time;
}

// Recognise a birthday (or anniversary — both suit a gift pot) from a title,
// across the app's languages and the common short forms people actually type.
// Mirrors the backend detector but a touch broader, so the Gift Pot strip picks
// up birthdays that were imported before the backend learned to type them.
const BIRTHDAY_WORDS = [
  'birthday', 'b-day', 'bday', '🎂',
  'anniversary', 'anniversaire', 'anniv',       // en / fr + short form
  'cumpleaños', 'cumpleanos', 'cumple',          // es
  'geburtstag',                                  // de
];
function looksLikeBirthday(title?: string | null): boolean {
  const t = (title || '').toLowerCase();
  return !!t && BIRTHDAY_WORDS.some((w) => t.includes(w));
}

function sameLocalDay(a: Date, b: Date) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function uniqueCards(cards: Card[]) {
  const seen = new Set<string>();
  return cards.filter((card) => {
    if (seen.has(card.card_id)) return false;
    seen.add(card.card_id);
    return true;
  });
}

type TFunc = (key: string, params?: Record<string, string | number>) => string;

function formatDayLine(date: string | null | undefined, t: TFunc, lang?: string) {
  if (!date) return t('feed_no_deadline');
  const due = new Date(date);
  if (Number.isNaN(due.getTime())) return t('feed_no_deadline');
  const today = new Date();
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const time = due.toLocaleTimeString(displayLocale(lang), { hour: 'numeric', minute: '2-digit' });
  if (sameLocalDay(due, today)) return `${t('feed_today')} · ${time}`;
  if (sameLocalDay(due, tomorrow)) return `${t('feed_tomorrow')} · ${time}`;
  return `${due.toLocaleDateString(displayLocale(lang), { month: 'short', day: 'numeric' })} · ${time}`;
}

// The ISO week and its parity, beside the date. For a separated co-parent the
// number IS the schedule — French judgments read "semaines paires / impaires" —
// and for everyone else it is a normal, harmless piece of the week's identity
// (European calendars print it as a matter of course).
function feedWeekLine(now: Date | null, t: TFunc, custody?: CustodyConfig | null) {
  if (!now) return '';
  const { week, even } = isoWeek(now);
  let line = t('feed_week_line', { n: week, parity: even ? t('week_even') : t('week_odd') });
  // When a family runs alternating custody, the parity IS the schedule, so spell
  // out whose week it is right where the number already sits: "· with you" on
  // our weeks, "· at their dad's" (or a generic other-parent) on the rest.
  if (custody?.enabled) {
    const ours = custody.our_weeks === 'even' ? even : !even;
    const away = custody.away_label.trim()
      ? t('custody_away_named', { who: custody.away_label.trim() })
      : t('custody_away');
    line += ` · ${ours ? t('custody_with_you') : away}`;
  }
  return line;
}

// "in 25 min" / "in 3 h" countdown for the detail sheet — only when the item is
// due within the next 24h (that's when a countdown actually helps).
function relativeDue(date: string | null | undefined, t: (k: string, p?: Record<string, string | number>) => string) {
  if (!date) return null;
  const due = new Date(date).getTime();
  if (Number.isNaN(due)) return null;
  const diffMin = Math.round((due - Date.now()) / 60000);
  if (diffMin <= 0 || diffMin > 24 * 60) return null;
  if (diffMin < 60) return t('feed_in_min', { n: diffMin });
  return t('feed_in_h', { n: Math.round(diffMin / 60) });
}

/**
 * The grey line under a row's title. In today's list the time column already
 * says when and the badge already says who, so a row there is asked for
 * neither — "Any time · No deadline · TASK" under one undated task was three
 * ways of saying the same nothing (Roland, 2026-10-08: "too charged").
 */
function cardMeta(card: Card, t: TFunc, opts: { withDay?: boolean; withAssignee?: boolean; lang?: string } = {}) {
  const { withDay = true, withAssignee = true, lang } = opts;
  // Use the parsed description text (URLs/Location/People stripped) so list
  // rows never show raw links — the detail sheet renders those as chips.
  const desc = parseDescription(card.description, t).text.split('\n')[0];
  // A private card says so. Without it there is no way to tell at a glance
  // that an item is invisible to the rest of the household - which is how a
  // task can sit on one person's phone for a week while everyone assumes it
  // was passed on.
  const privacy = card.shared === false ? t('card_private') : null;
  // The room reads as part of the line rather than a badge of its own: a row
  // already carries privacy, a name, a description and a day, and a fifth
  // floating pill on a phone-width row is how a list stops being scannable.
  const where = card.room ? t(`room_${card.room}`) : null;
  const parts = [
    privacy,
    withAssignee ? card.assignee : null,
    where,
    desc,
    withDay ? formatDayLine(card.due_date, t, lang) : null,
  ].filter(Boolean);
  return parts.join(' · ');
}

function shortWhen(iso: string, t: TFunc): string {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return '';
  const mins = Math.max(0, Math.round((Date.now() - then) / 60000));
  if (mins < 1) return t('when_now');
  if (mins < 60) return t('when_minutes', { n: String(mins) });
  const hours = Math.round(mins / 60);
  if (hours < 24) return t('when_hours', { n: String(hours) });
  return t('when_days', { n: String(Math.round(hours / 24)) });
}

// "Snooze" presets: move a task to tomorrow, the weekend, or next week — all
// at 9am local, the times people mean by those words.
function atMorning(d: Date) {
  const x = new Date(d);
  x.setHours(9, 0, 0, 0);
  return x;
}
function snoozeOptions(t: TFunc): { label: string; date: Date }[] {
  const now = new Date();
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const saturday = new Date(now);
  saturday.setDate(now.getDate() + ((6 - now.getDay() + 7) % 7 || 7));
  const nextWeek = new Date(now);
  nextWeek.setDate(now.getDate() + 7);
  return [
    { label: t('feed_snooze_tomorrow'), date: atMorning(tomorrow) },
    { label: t('feed_snooze_weekend'), date: atMorning(saturday) },
    { label: t('feed_snooze_next_week'), date: atMorning(nextWeek) },
  ];
}

/** The time column of today's list: "08:30", "All day", "Any time", or the
 *  weekday for something you handed to someone for later. */
function todayTimeLabel(card: Card, t: TFunc, lang: string): string {
  const time = dueTime(card);
  if (time === null) return t('feed_any_time');
  const due = new Date(time);
  if (!sameLocalDay(due, new Date())) return due.toLocaleDateString(displayLocale(lang), { weekday: 'short' });
  // The server says whether a time was chosen. False is a day ("All day");
  // true is a moment and shows its time; absent (cards from before the flag)
  // falls back to guessing from the clock — a card at local midnight is a day.
  if (card.time_set === false) return t('feed_all_day');
  if (card.time_set !== true && due.getHours() === 0 && due.getMinutes() === 0) return t('feed_all_day');
  // The same shape as the calendar ("8:00 AM", "17:00"). The two-digit hour
  // gave English "08:00 AM", which did not fit the column on a phone and read
  // "08:0…" on every row of the day.
  return due.toLocaleTimeString(localeFor(lang), { hour: 'numeric', minute: '2-digit' });
}

const TILE_ICON: Record<TileIconKey, typeof CalendarDays> = {
  calendar: CalendarDays,
  task: CheckCircle2,
  sign: PenLine,
  rsvp: Mail,
  school: GraduationCap,
  birthday: Cake,
  travel: Plane,
  imported: CalendarDays,
};

/**
 * One open thing in the day, as the reference Roland chose on 2026-10-31
 * draws it: a coloured tile saying what it is, the title, when and who, and a
 * chevron. The whole row opens the card, and the card's sheet is where it is
 * ticked off (Complete) — the reference has no checkbox on the row. A ticked
 * card leaves this list for the Done card further down.
 */
function TaskRow({ card, onOpen, styles, when, done = false, justDone = false }: {
  card: Card; onOpen: () => void; styles: ReturnType<typeof createStyles>;
  /** "5:00 PM", "All day", "Any time", or a weekday. */
  when: string;
  /** Finished today: shown crossed out where it happened in the day (B's touch,
   *  2026-11-01), not tappable; Undo is in the Done card further down. */
  done?: boolean;
  /** Finished this moment: its tick pops in (2026-11-02, small touches of life). */
  justDone?: boolean;
}) {
  const ui = useUI();
  const { t } = useStore();
  const { icon, tile } = tileFor(card);
  const Icon = done ? Check : TILE_ICON[icon];
  const who = (card.assignee || '').trim().split(/\s+/)[0];
  // A private card says so: without it nobody can tell an item is invisible
  // to the rest of the household.
  const privacy = card.shared === false ? t('card_private') : null;
  const meta = [when, who, privacy, done ? t('home_done_mark') : null].filter(Boolean).join(' · ');
  const body = (
    <>
      <PopIn active={justDone} style={[styles.dayTile, { backgroundColor: done ? (justDone ? ui.doneFill : ui.muted) : tile.solid }]}>
        <Icon color={done && justDone ? ui.doneTick : '#FFFFFF'} size={19} strokeWidth={2.2} />
      </PopIn>
      <View style={styles.taskBody}>
        {/* Two lines, so a title is read, not guessed at. */}
        <Text style={[styles.dayRowTitle, done && styles.dayRowDone]} numberOfLines={2}>{card.title}</Text>
        <Text style={styles.dayRowMeta} numberOfLines={1} testID={`feed-card-meta-${card.card_id}`}>{meta}</Text>
      </View>
    </>
  );
  if (done) {
    return (
      <View
        style={[styles.dayRow, styles.dayRowFinished]}
        testID={`feed-done-row-${card.card_id}`}
        accessible
        accessibilityLabel={`${card.title}, ${meta}`}
      >
        {body}
      </View>
    );
  }
  return (
    <PressScale
      style={styles.dayRow}
      onPress={onOpen}
      testID={`feed-card-${card.card_id}`}
      accessibilityRole="button"
      accessibilityLabel={`${card.title}, ${meta}`}
    >
      {body}
      <ChevronRight color={ui.muted} size={18} />
    </PressScale>
  );
}

/** Where "now" falls in the day: a short orange rule with the word on it. */
function NowLine({ styles }: { styles: ReturnType<typeof createStyles> }) {
  const { t } = useStore();
  const ui = useUI();
  return (
    <View style={styles.nowLine} testID="home-now-line" accessibilityRole="text" accessibilityLabel={t('home_now')}>
      <PulseDot color={ui.orange} testID="home-now-dot" />
      <Text style={styles.nowLabel}>{t('home_now').toUpperCase()}</Text>
      <View style={styles.nowRule} />
    </View>
  );
}

const ANN_SEEN_KEY = 'coo_family_board_seen_at';
// Alerts the bell badge has already shown you, so it clears once looked at.
const SEEN_ALERTS_KEY = 'coo_seen_alert_ids';

export default function Feed() {
  const { user, t, lang, subscription, dataVersion, requestInvite, refreshSubscription } = useStore();
  // On Duo the children's side is put away: no custody line, no stars.
  const kidsHidden = !!subscription?.kids_sections_hidden;
  const [activity, setActivity] = useState<ActivityEntry[]>([]);
  // The shopping list, for its line in the Family pulse.
  const [shopItems, setShopItems] = useState<PulseShopItem[]>([]);
  // The week's meals, for "Dinner tonight" under the day's list.
  const [meals, setMeals] = useState<MealPlan[]>([]);
  const [assigned, setAssigned] = useState<Card[]>([]);
  // What the children finished and is waiting for a grown-up's OK.
  const [approvals, setApprovals] = useState<ApprovalRow[]>([]);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  // Someone this household invited who never made it in. Only the household
  // that sent an invitation can send it again, so the prompt belongs here.
  const [stranded, setStranded] = useState<{
    /** Null for a shared link — it never carried an address. */
    email: string | null;
    label?: string | null;
    reason: string;
    days_ago?: number | null;
  } | null>(null);
  // The web build is prerendered at BUILD time. Anything derived from "now" —
  // the date line, the greeting, the sun or moon — then disagrees with what
  // the browser computes, and React throws away the entire server render as a
  // hydration mismatch. So the first paint carries nothing time-dependent and
  // this fills it in immediately after.
  const [now, setNow] = useState<Date | null>(null);
  // The card ticked off this moment, for its tick to pop in (see completeSelected).
  const [justDone, setJustDone] = useState<string | null>(null);
  const { isLocked, promptUpgrade } = usePremiumGate();
  const reportPlanLocked = isLocked('weekly_report');
  // Free reads one week's report a month (FREE_TASTES on the server). Opening
  // it is what spends the month's taste, so it is never fetched on its own on
  // Free: only when the parent taps it, or when this week is already the one.
  const reportTaste = reportPlanLocked ? subscription?.tastes?.weekly_report : undefined;
  const reportOpenThisWeek = !!reportTaste && !!reportTaste.week && reportTaste.week === reportTaste.this_week;
  const reportLocked = reportPlanLocked && !(reportOpenThisWeek || (reportTaste?.left ?? 0) > 0);
  const { px, maxW } = useBreakpoint();
  const ui = useUI();
  const router = useRouter();
  const styles = useMemo(() => createStyles(ui), [ui]);
  // Days in a row the app was opened: one phrase in the line under the
  // greeting, where a chip of its own sat between Today and the gift pot.
  const [cards, setCards] = useState<Card[]>([]);
  // Gift pots keyed by their birthday card, so the Gift Pot strip can show a
  // pot's progress inline. Fetched alongside the feed; empty is fine.
  const [giftPotByCard, setGiftPotByCard] = useState<Record<string, GiftPot>>({});
  // Active Secret Santa draws, shown in the gifting card's second tab.
  const [santaDraws, setSantaDraws] = useState<SantaDraw[]>([]);
  // Card ids the user just completed/dismissed. A refetch that raced the write
  // can return them still OPEN; we hide those until the server confirms, so a
  // dismissed card never reappears.
  const pendingDismissRef = useRef<Set<string>>(new Set());
  const [selectedCard, setSelectedCard] = useState<Card | null>(null);
  // Set when a tapped notification named the card it was about.
  const { cardId: notifiedCardId, noteId: notifiedNoteId, open: openFromNotification } =
    useLocalSearchParams<{ cardId?: string; noteId?: string; open?: string }>();
  const openedFromNotification = useRef<string | null>(null);
  const { toast, showToast } = useToast(3200);
  const [captureText, setCaptureText] = useState('');
  const captureRef = useRef<TextInput>(null);
  const [capturing, setCapturing] = useState(false);
  /**
   * The placeholder rotates through what the bar can actually do.
   *
   * A field that only ever says "Add a task" teaches people it makes tasks, and
   * they never try the rest. Melimelo's assistant does this and it is the whole
   * reason their AI reads as more capable than ours — ours does more and says
   * less. Picked once per mount rather than on a timer: text that changes while
   * somebody is reading it is a distraction, not a hint.
   */
  const capturePlaceholder = useMemo(() => {
    const options = [
      t('feed_capture_eg_task'), t('feed_capture_eg_shopping'),
      t('feed_capture_eg_meal'), t('feed_capture_eg_date'),
    ];
    return options[Math.floor(Math.random() * options.length)];
  }, [t]);
  // The task being edited. Tasks live on the Feed now, but editing was only
  // ever wired on the Calendar — so opening one here gave no way to fix its
  // title or hand it to someone. The pencil in the detail sheet opens the same
  // add/edit sheet the Calendar uses, in edit mode.
  const [editing, setEditing] = useState<Card | null>(null);
  const [showAlerts, setShowAlerts] = useState(false);
  const [showCaptureMenu, setShowCaptureMenu] = useState(false);
  const [chatThreads, setChatThreads] = useState<ChatThreadSummary[]>([]);
  const [members, setMembers] = useState<FamilyMember[]>([]);
  const [rewardCount, setRewardCount] = useState(0);
  const [vaultCount, setVaultCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const [showCamera, setShowCamera] = useState(false);
  const [addSource, setAddSource] = useState<'MANUAL' | 'CAMERA'>('MANUAL');
  // The scan's draft on its way to the composer. Named for voice when voice
  // shared it; the camera is the only thing that fills it now.
  const [pendingDraft, setPendingDraft] = useState<ScanDraft | null>(null);
  const [notes, setNotes] = useState<HandoffNote[]>([]);
  const [noteText, setNoteText] = useState('');
  // Who the next note is for. null is Everyone — the way every note behaved
  // before addressing existed, and still the default.
  const [noteFor, setNoteFor] = useState<string | null>(null);
  const [savingNote, setSavingNote] = useState(false);
  const [ackingNote, setAckingNote] = useState<string | null>(null);
  // Hand-off notes start expanded, but somebody who collapsed them would
  // otherwise tap "Keigh left you a note" and land on a closed section — the
  // notification pointing at something folded away. A note has no detail
  // sheet to open; being on screen IS opening it.
  const [expandNotes, setExpandNotes] = useState(true);
  const notedFromNotification = useRef<string | null>(null);
  const [announcements, setAnnouncements] = useState<Announcement[]>([]);
  const [annText, setAnnText] = useState('');
  const [savingAnn, setSavingAnn] = useState(false);
  // "Don't miss it": the Family Board carries an unread marker until each
  // person has actually seen it. A push already fires when one is posted; this
  // is the visible half, so a co-parent who didn't tap the notification still
  // sees the board is new. The baseline (the newest post they'd already seen)
  // is per device, loaded on focus and advanced to the newest on blur — so the
  // marker shows while they're looking and is gone next time.
  const [annSeenAt, setAnnSeenAt] = useState<number | null>(null);
  const newestAnnRef = useRef(0);
  const [report, setReport] = useState<WeeklyReport | null>(null);
  const [expandReport, setExpandReport] = useState(false);
  // Opening the report. On Free with this month's report still unopened, this
  // tap is the moment it is spent, so the fetch happens here and nowhere else.
  const toggleReport = useCallback(() => {
    setExpandReport((v) => !v);
    if (reportTaste && !reportOpenThisWeek && !report) {
      api.weeklyReport()
        .then((r) => { setReport(r); refreshSubscription().catch(() => undefined); })
        .catch((e: any) => {
          if (e?.status === 402) {
            setExpandReport(false);
            refreshSubscription().catch(() => undefined);
            promptUpgrade('weekly_report');
          }
        });
    }
  }, [reportTaste, reportOpenThisWeek, report, refreshSubscription, promptUpgrade]);
  const [loadError, setLoadError] = useState(false);
  // Calendar events whose day has fully passed. Tasks stay (overdue = still to
  // do), but a past event is history — we prompt before clearing, never silently.
  const [pastPromptDismissed, setPastPromptDismissed] = useState(false);
  // The Feed leads with today's work; everything retrospective — who did what,
  // the board, notes, the weekly report — lives one tap down, collapsed by
  // default so the screen you open all day stays short.
  const [showHousehold, setShowHousehold] = useState(false);
  // The task list shows a handful and offers the rest, so the Feed's height
  // does not grow with how much there is to do.
  const [showAllTasks, setShowAllTasks] = useState(false);

  const load = useCallback(async (): Promise<number | null> => {
    let loaded: number | null = null;
    logEvent('feed_open');
    ensureAskedNotificationPermissionOnce().catch(() => undefined);
    try {
      const [cardsResult, membersResult, rewardsResult, vaultResult, notesResult, annResult, potsResult, santaResult, threadsResult] = await Promise.allSettled([
        api.listCards(),
        api.familyMembers(),
        api.listRewards(),
        api.listVault(),
        api.listHandoffNotes(),
        api.listAnnouncements(),
        api.listGiftPots().catch(() => [] as GiftPot[]),
        api.listSantaDraws().catch(() => [] as SantaDraw[]),
        // Unread conversations. The bell was fed only by cards, so a message —
        // the most time-sensitive thing in the app — could never appear in it:
        // if you missed the push, nothing on any screen said anybody had
        // written to you.
        api.chatThreads().then((r) => r.threads).catch(() => [] as ChatThreadSummary[]),
      ]);
      if (potsResult.status === 'fulfilled') {
        const map: Record<string, GiftPot> = {};
        for (const p of potsResult.value) if (p.card_id) map[p.card_id] = p;
        setGiftPotByCard(map);
      }
      if (santaResult.status === 'fulfilled') setSantaDraws(santaResult.value);
      if (threadsResult.status === 'fulfilled') setChatThreads(threadsResult.value);

      let loadedCards: Card[] = [];
      if (cardsResult.status === 'fulfilled') {
        // Drop cards the user just dismissed that the server still reports as
        // OPEN (a stale/raced snapshot); clear ones the server confirms DONE.
        const pending = pendingDismissRef.current;
        loadedCards = cardsResult.value.filter((c) => {
          if (!pending.has(c.card_id)) return true;
          if (c.status !== 'OPEN') {
            pending.delete(c.card_id);
            return true;
          }
          return false;
        });
        setCards(loadedCards);
        // What a refresh speaks about. Reported rather than read back off
        // state, which in the same tick still holds the old count.
        loaded = loadedCards.length;
        setLoadError(false);
      } else {
        // Distinguish a real load failure (offline / backend down) from a
        // genuinely empty account so we don't show an empty feed as if the
        // user's data vanished.
        logger.warn('feed cards load failed', cardsResult.reason);
        setLoadError(true);
      }

      if (membersResult.status === 'fulfilled') setMembers(membersResult.value);
      if (rewardsResult.status === 'fulfilled') setRewardCount(rewardsResult.value.length);
      if (vaultResult.status === 'fulfilled') setVaultCount(vaultResult.value.length);
      if (notesResult.status === 'fulfilled') setNotes(notesResult.value);
      if (annResult.status === 'fulfilled') setAnnouncements(annResult.value);

      // Who did what, lately. Best effort: an empty strip is better than a
      // failed feed.
      api.listActivity(8).then(setActivity).catch(() => undefined);
      api.listShopping().then(setShopItems).catch(() => undefined);
      api.listMeals().then(setMeals).catch(() => undefined);

      // What was handed to me. Same best-effort rule: this strip never gets
      // to take the feed down with it.
      api.listAssignedToMe().then(setAssigned).catch(() => undefined);
      // What the children finished, waiting for a grown-up. Best effort too.
      api.getTeenApprovals().then((r) => setApprovals(r.approvals)).catch(() => undefined);
      // Best-effort: a nudge is never worth failing the Feed for.
      api.strandedInvites()
        .then((rows) => setStranded(rows?.[0] ? {
          email: rows[0].email,
          label: rows[0].label,
          reason: rows[0].reason,
          days_ago: rows[0].days_ago,
        } : null))
        .catch(() => undefined);

      // Safe here rather than on first paint — see the `now` state above.
      setNow(new Date());

      // Only when the plan is KNOWN to allow it: isLocked() answers false
      // while the subscription is still loading (so the UI never flashes a
      // lock), which made every free household fire a guaranteed 402 on
      // each feed load.
      if (subscription && (!reportPlanLocked || reportOpenThisWeek)) {
        api.weeklyReport().then(setReport).catch(() => undefined);
      }

      if (cardsResult.status === 'fulfilled') {
        api
          .getNotificationSettings()
          .then((prefs) => {
            syncCardReminderNotifications(prefs.card_reminders ? loadedCards : [], prefs.card_reminders, t('notif_due_soon')).catch(() => undefined);
            // Morning digest: 07:30 local tomorrow, listing what is due that
            // day (plus anything overdue). Recomputed on every sync; skipped
            // when there is nothing to say. Rides the card_reminders toggle.
            const startTomorrow = new Date();
            startTomorrow.setDate(startTomorrow.getDate() + 1);
            startTomorrow.setHours(0, 0, 0, 0);
            const endTomorrow = new Date(startTomorrow);
            endTomorrow.setDate(endTomorrow.getDate() + 1);
            const dueTomorrow = loadedCards.filter((c) => {
              if (c.status !== 'OPEN') return false;
              const time = dueTime(c);
              return time !== null && (time < endTomorrow.getTime());
            });
            let payload: { title: string; body: string } | null = null;
            if (dueTomorrow.length > 0) {
              const names = dueTomorrow.slice(0, 3).map((c) => c.title).join(' · ');
              const extra = dueTomorrow.length > 3 ? ` +${dueTomorrow.length - 3}` : '';
              payload = {
                title: t('digest_title'),
                body: `${dueTomorrow.length} ${dueTomorrow.length === 1 ? t('digest_item_one') : t('digest_item_many')}: ${names}${extra}`,
              };
            }
            // Both halves of the morning are the server's job now. It used to
            // schedule the CONTENT digest for tomorrow 07:30 from here — one
            // shot, only if somebody opened the Feed, carrying the agenda as it
            // looked at that moment. So it arrived only on days following a day
            // the app was opened, and could not know about anything added
            // afterwards. Roland had appointments and no notification; that is
            // the mechanism.
            //
            // The quiet-day TIP went with it. Left here it was scheduled for
            // 07:30 every day regardless, while the server sent the digest at
            // 07:30 too — so a busy day produced both, under the same title.
            // Only the server knows whether a day is actually quiet.
            //
            // Passing null for both keeps the local ones cancelled, which is
            // what stops two arriving.
            syncMorningDigest(false, null, null).catch(() => undefined);

            // Dinner nudge (17:30) and Sunday recap (18:00) are the server's
            // job now, for the same reason as the digest: they were one-shot
            // local notifications, only ever (re)scheduled while somebody had
            // the Feed open, carrying whatever the meal plan and the week's
            // tally looked like at that moment. Someone who did not open this
            // screen simply never got them.
            //
            // send_daily_local_pushes fires both at the right local hour from
            // current data, whether or not anything was opened. Cancelling here
            // is what stops two of each arriving — a duplicate notification is
            // how an app gets muted.
            syncDinnerReminder(false, null).catch(() => undefined);
            syncSundayRecap(false, null).catch(() => undefined);
          })
          .catch(() => undefined);
      }
    } catch (e) {
      logger.warn('feed load failed', e);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
    return loaded;
  }, [t, subscription, reportPlanLocked, reportOpenThisWeek]);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load])
  );

  // A capture from the global "+" bumps dataVersion; reload the feed in place
  // so the new card appears without a navigation. Guarded on the first render
  // (dataVersion === 0) to avoid a redundant load on mount.
  useEffect(() => {
    if (dataVersion) load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataVersion]);

  // Family-board unread tracking. On focus, snapshot the baseline from disk (so
  // the marker reflects what arrived since last time). On blur, advance the
  // baseline to the newest post seen — clearing the marker for next visit
  // without clearing it out from under someone who is still looking.
  useFocusEffect(
    useCallback(() => {
      AsyncStorage.getItem(ANN_SEEN_KEY)
        .then((v) => setAnnSeenAt(v ? Number(v) : 0))
        .catch(() => setAnnSeenAt(0));
      return () => {
        if (newestAnnRef.current > 0) {
          AsyncStorage.setItem(ANN_SEEN_KEY, String(newestAnnRef.current)).catch(() => undefined);
        }
      };
    }, [])
  );

  // Keep the newest-post timestamp current for the blur handler, and on the
  // very first run ever (no baseline yet) treat everything already there as
  // seen — a new install should not open to a board full of "unread".
  useEffect(() => {
    const newest = announcements.reduce(
      (max, a) => Math.max(max, new Date(a.created_at).getTime() || 0), 0);
    newestAnnRef.current = newest;
    if (annSeenAt === 0 && newest > 0) {
      AsyncStorage.getItem(ANN_SEEN_KEY).then((v) => {
        if (!v) { AsyncStorage.setItem(ANN_SEEN_KEY, String(newest)).catch(() => undefined); setAnnSeenAt(newest); }
      }).catch(() => undefined);
    }
  }, [announcements, annSeenAt]);

  const unreadAnnouncements = useMemo(() => {
    if (annSeenAt == null) return 0;
    return announcements.filter((a) => (new Date(a.created_at).getTime() || 0) > annSeenAt).length;
  }, [announcements, annSeenAt]);

  const activeCards = useMemo(() => cards.filter((card) => card.status === 'OPEN'), [cards]);

  // Open the card a notification was about, once the lists it could be in have
  // loaded. Searching `cards` and `assigned` rather than what is on screen: the
  // Feed shows today, and a reminder can name something due next week, which is
  // exactly the case that would otherwise open nothing.
  //
  // Guarded by the id itself, not a boolean, so a second notification for a
  // different card still opens while the first is being handled — and so the
  // sheet does not reappear after the reader dismisses it and the list reloads.
  useEffect(() => {
    if (!notifiedCardId || loading) return;
    if (openedFromNotification.current === notifiedCardId) return;
    const found = [...cards, ...assigned].find((c) => c.card_id === notifiedCardId);
    // Latch only once the card is actually in hand. `assigned` is a separate
    // fetch that settles on its own schedule, after `loading` has cleared, so
    // latching on the first run raced it: a task_assigned push — the most
    // common kind, and the one this exists for — would find nothing, mark
    // itself handled, and never open when the list arrived a moment later.
    //
    // Not finding it is not an error either. The card may have been completed
    // or deleted between the push and the tap, in which case nothing is
    // latched, the search costs one pass over two small arrays whenever they
    // change, and the reader is simply left on the Feed.
    if (!found) return;
    openedFromNotification.current = notifiedCardId;
    setSelectedCard(found);
  }, [notifiedCardId, loading, cards, assigned]);

  // The note a tapped notification named. Nothing to open, only to be sure it
  // is not folded away behind a collapsed heading.
  useEffect(() => {
    if (!notifiedNoteId) {
      notedFromNotification.current = null;
      return;
    }
    if (notedFromNotification.current === notifiedNoteId) return;
    notedFromNotification.current = notifiedNoteId;
    setExpandNotes(true);
  }, [notifiedNoteId]);

  const pastEvents = useMemo(() => {
    const startToday = new Date();
    startToday.setHours(0, 0, 0, 0);
    return activeCards.filter((c) => {
      const isEvent = c.source === 'CALENDAR' || !!c.google_event_id;
      if (!isEvent) return false;
      const time = dueTime(c);
      return time !== null && time < startToday.getTime();
    });
  }, [activeCards]);

  /**
   * Take the line, work out what it is, and do it.
   *
   * The routing lives in src/captureIntent.ts and is deliberately timid: a card
   * unless the line explicitly asks for something else. Every outcome says what
   * it did and offers a way back, because the cost of a wrong guess has to be
   * one tap rather than a hunt through three tabs.
   */
  // The centre ＋ points here instead of opening a second sheet. Registered
  // while the Feed is mounted; the bridge falls back to the sheet when nobody
  // is listening, so the button is never one that does nothing.
  useEffect(() => onCaptureFocus(() => captureRef.current?.focus()), []);

  const runCapture = useCallback(async () => {
    const text = captureText.trim();
    if (!text || capturing) return;
    let intent = detectCaptureIntent(text, lang);
    if (!intent) return;

    setCapturing(true);
    try {
      if (intent.kind === 'shopping') {
        const added = await Promise.all(intent.items.map((name) => api.addShoppingItem({ name })));
        setCaptureText('');
        // The message says which aisle it went to; with the keyboard up it
        // would sit behind it, unread.
        Keyboard.dismiss();
        showToast(
          // Where each item landed, e.g. "Added to Fruit & veg: tomatoes".
          whereItWent(t, added) ?? t('feed_capture_to_list', { n: intent.items.length }),
          'success',
          { label: t('feed_capture_open'), onPress: () => router.navigate('/(tabs)/kitchen') },
        );
        return;
      }
      // The meal planner is Premium. Routing a free household's line to it
      // would hand them a 402 and lose what they typed — so the line becomes
      // a task instead, which still says exactly what they meant. Degrading
      // to something useful beats failing at something better.
      if (intent.kind === 'meal' && !subscription?.limits?.meal_planner) {
        intent = { kind: 'card', title: text, due: null, dueLabel: null };
      }
      if (intent.kind === 'meal') {
        await api.createMeal({ day: intent.day, title: intent.title });
        setCaptureText('');
        showToast(
          t('feed_capture_to_meals', { title: intent.title }),
          'success',
          { label: t('feed_capture_open'), onPress: () => router.navigate('/(tabs)/kitchen') },
        );
        return;
      }
      const created = await api.createCard({
        type: 'TASK',
        title: intent.title,
        ...(intent.due ? { due_date: intent.due.toISOString() } : {}),
      });
      setCaptureText('');
      setCards((prev) => [created, ...prev]);
      logEvent('card_created');
      showToast(
        intent.dueLabel
          ? t('feed_capture_task_dated', { when: intent.dueLabel })
          : t('feed_capture_task'),
        'success',
        { label: t('feed_capture_edit'), onPress: () => setEditing(created) },
      );
    } catch (e: any) {
      logger.warn('capture failed', e);
      showToast(apiErrorText(e, t, 'feed_could_not_update'), 'error');
    } finally {
      setCapturing(false);
    }
  }, [captureText, capturing, lang, showToast, t, router, subscription]);

  const clearPastEvents = useCallback(async () => {
    const ids = pastEvents.map((c) => c.card_id);
    if (ids.length === 0) return;
    ids.forEach((id) => pendingDismissRef.current.add(id));
    setCards((prev) => prev.filter((c) => !ids.includes(c.card_id)));
    const results = await Promise.allSettled(ids.map((id) => api.updateCard(id, { status: 'DONE' })));
    if (results.some((r) => r.status === 'rejected')) {
      ids.forEach((id) => pendingDismissRef.current.delete(id));
      Alert.alert(t('feed_could_not_update'), t('feed_change_not_saved'));
      load();
    }
  }, [pastEvents, load, t]);

  const dashboard = useMemo(() => {
    const now = Date.now();
    const today = new Date();
    const tomorrow = now + 24 * 60 * 60 * 1000;

    const overdue = activeCards.filter((card) => {
      const time = dueTime(card);
      return Boolean(time && time < now && !sameLocalDay(new Date(time), today));
    });

    const todayCards = activeCards.filter((card) => {
      const time = dueTime(card);
      return Boolean(time && sameLocalDay(new Date(time), today));
    });

    const signSlips = activeCards.filter((card) => card.type === 'SIGN_SLIP');
    const weekCards = activeCards.filter((card) => {
      const time = dueTime(card);
      return Boolean(time && time >= now && time <= now + 7 * 24 * 60 * 60 * 1000);
    });
    const next24h = activeCards.filter((card) => {
      const time = dueTime(card);
      return Boolean(time && time >= now && time <= tomorrow);
    });

    const calmScore = Math.max(12, Math.min(100, 100 - overdue.length * 18 - todayCards.length * 7 - signSlips.length * 6));
    // A task someone HANDED you is something that needs your attention, so it
    // rings the bell. It did not before: the bell counted only overdue,
    // due-today and sign-slips, so a co-parent assigning you the school run for
    // next week notified nobody in-app — the push went out and then nothing.
    // Only work handed to you by someone ELSE counts (created_by != me), so
    // assigning something to yourself never rings your own bell. The unseen
    // mechanism below clears it the moment you open the bell.
    // Guarded on a known user id: until `user` resolves, user?.user_id is
    // undefined and "created_by != undefined" is true for every card, which
    // would briefly count tasks you assigned to YOURSELF and inflate the bell.
    // Empty until we can actually tell self-assigned from handed-to-you.
    const uid = user?.user_id;
    const assignedToMe = uid
      ? assigned.filter((card) => card.status === 'OPEN' && card.created_by_user_id !== uid)
      : [];
    const priority = uniqueCards([...overdue, ...signSlips, ...todayCards, ...assignedToMe])
      .sort((a, b) => (dueTime(a) || Number.MAX_SAFE_INTEGER) - (dueTime(b) || Number.MAX_SAFE_INTEGER));

    // The soonest birthday in the next fortnight — the trigger for the gift-pot
    // nudge. Birthdays are BIRTHDAY cards with a due date, so nothing new is
    // synthesised; this just finds the nearest one still ahead. It skips the
    // viewer's OWN birthday: nobody should be nudged to pool for their own gift,
    // and seeing the pot for it would spoil the surprise.
    // Whose birthday it is lives in the TITLE ("Nawelle's birthday"), never the
    // assignee — a calendar import stamps the assignee as the importer, so
    // reading it there made every imported birthday look like the viewer's own
    // and vanish from the strip. Match the viewer's name in the title only.
    const myName = (members.find((m) => m.user_id === uid)?.name || '').trim().toLowerCase();
    const firstName = myName.split(' ')[0];
    const isMyBirthday = (card: Card) => {
      if (!firstName) return false;
      return new RegExp(`\\b${firstName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`)
        .test((card.title || '').toLowerCase());
    };
    // Every birthday in a rolling ~60-day window, soonest first — the Gift Pot
    // strip. A card counts as a birthday when its type is BIRTHDAY OR its title
    // reads like one, so birthdays already imported as plain events (before the
    // importer learned to type them) still show, with no re-import. The viewer's
    // own is skipped so they aren't nudged to pool for their own gift.
    const upcomingBirthdays = activeCards
      .filter((card) => (card.type === 'BIRTHDAY' || looksLikeBirthday(card.title)) && !isMyBirthday(card))
      .map((card) => ({ card, time: dueTime(card) }))
      .filter((x) => x.time != null && x.time >= now && x.time <= now + 60 * 24 * 60 * 60 * 1000)
      .sort((a, b) => (a.time as number) - (b.time as number))
      .map((x) => x.card);

    return { overdue, todayCards, signSlips, weekCards, next24h, calmScore, priority, upcomingBirthdays };
  }, [activeCards, assigned, user?.user_id, members]);

  // The Feed is today, and only today. Upcoming and All were tabs here until
  // the Calendar tab (a better calendar) and the header Search (a better
  // finder) made them the second-best route to their own jobs, while the row
  // itself cost ~50px at the top of the most-visited screen and put a decision
  // on a home screen that should have none.
  const feedCards = useMemo(() => {
    // Undated tasks are "anytime today" — a freshly added task with no due
    // date must be visible immediately, not hidden until some other view.
    const undated = activeCards.filter((card) => dueTime(card) === null);
    // A task you handed to someone else is a live commitment you are
    // tracking, so it belongs on your own Feed too — not only findable on the
    // Calendar, which is what made an assigned task "show only in the
    // calendar" for the person who set it. (Work handed TO you is pinned
    // separately, above the list.)
    const me = (user?.name || '').trim().toLowerCase();
    const iAssigned = activeCards.filter(
      (card) => card.created_by_user_id === user?.user_id
        && (card.assignee || '').trim()
        && (card.assignee || '').trim().toLowerCase() !== me,
    );
    return uniqueCards([...dashboard.overdue, ...dashboard.todayCards, ...undated, ...iAssigned])
      .sort((a, b) => (dueTime(a) ?? Number.MAX_SAFE_INTEGER) - (dueTime(b) ?? Number.MAX_SAFE_INTEGER));
  }, [activeCards, dashboard, user]);

  /**
   * Filtering today's list down to one room.
   *
   * The row appears only once at least TWO rooms are in play. A household that
   * never sets a room never sees it, and a household with everything in the
   * kitchen is not offered a filter whose only option is "kitchen" — the Feed
   * lost its Today/Upcoming/All tabs precisely because a control that costs
   * 50px at the top of the most-visited screen has to earn the space every
   * time it is drawn.
   */
  const rooms = useMemo(() => roomsInUse(feedCards), [feedCards]);
  const [roomFilter, setRoomFilter] = useState<Room | ''>('');
  // Tick off the last bathroom job and the row goes back to one room, which
  // hides it — taking the only way to clear the filter with it and leaving an
  // empty list that looks like a bug. Drop a filter the moment it stops being
  // offered.
  useEffect(() => {
    setRoomFilter((current) => keepRoomFilter(current, rooms));
  }, [rooms]);

  // Three, so the day, the family and tonight's dinner fit the first screen;
  // "See all" opens the rest in place.
  const TASK_CAP = 5;
  // What the Family pulse holds (rebrand Stage 2): overdue work, and work
  // somebody ELSE handed you whatever its date. The Today list below leaves
  // these out, so nothing is shown twice.
  const uid = user?.user_id;
  const handedFromOthers = useMemo(
    () => (uid ? assigned.filter((c) => c.status === 'OPEN' && c.created_by_user_id && c.created_by_user_id !== uid) : []),
    [assigned, uid],
  );
  const pulseIds = useMemo(
    () => new Set([...dashboard.overdue, ...handedFromOthers].map((c) => c.card_id)),
    [dashboard.overdue, handedFromOthers],
  );
  // Today, as ONE list (Roland, 2026-10-07: "everything should be there, no
  // need to list the different times of the day"): what is on today in time
  // order, then what has no date. What was ticked off is in the Done card
  // under this list, not greyed inside it (Roland, 2026-10-09).
  const todayCards = useMemo(() => {
    const open = feedCards.filter((c) => !pulseIds.has(c.card_id));
    const rank = (c: Card) => (dueTime(c) === null ? 1 : 0);
    return uniqueCards(open).sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      if (ra !== rb) return ra - rb;
      return (dueTime(a) ?? Number.MAX_SAFE_INTEGER) - (dueTime(b) ?? Number.MAX_SAFE_INTEGER);
    });
  }, [feedCards, pulseIds]);
  // The last few completions, household-wide, newest first, for the Done card.
  const completed = useMemo(() => completedForHome(cards), [cards]);
  const roomCards = useMemo(
    () => (roomFilter ? todayCards.filter((c) => c.room === roomFilter) : todayCards),
    [todayCards, roomFilter],
  );
  // The day as Roland chose it on 2026-11-01 ("A with B's touches"): the week
  // as a strip, the next timed thing as a card of its own, then the rest of
  // the day with what is already finished crossed out and a line at "now".
  // Rules in src/homeDay.ts.
  const week = useMemo(() => (now ? weekAhead(now) : []), [now]);
  const plans = useMemo(() => weekPlans(activeCards, week), [activeCards, week]);
  const next = useMemo(() => (now ? nextUp(roomCards, now) : null), [roomCards, now]);
  const finishedToday = useMemo(
    () => (now ? doneToday(cards, now).filter((c) => !roomFilter || c.room === roomFilter) : []),
    [cards, now, roomFilter],
  );
  const rows = useMemo(() => dayRows(roomCards, finishedToday, next?.card_id ?? null), [roomCards, finishedToday, next]);
  const visibleRows = showAllTasks ? rows : rows.slice(0, TASK_CAP);
  const hiddenTaskCount = rows.length - visibleRows.length;
  const nowAt = now ? nowLineAt(visibleRows, now) : -1;
  const weekCount = useMemo(() => Object.values(plans).reduce((n, who) => n + (who.length > 0 ? 1 : 0), 0), [plans]);
  const memberName = (userId?: string | null) =>
    (members.find((m) => m.user_id === userId)?.name || '').split(' ')[0];
  // Hand-offs lead the list; everything else follows. Split rather than
  // duplicated, so a task with your name on it appears exactly once.
  // "Keigh gave Roland the swimming kit" is not news to Roland when the task
  // is sitting under HANDED TO YOU a few rows above. Somebody ELSE being
  // given something still is, so only the lines about me are dropped. Four
  // rows rather than five: this is a glance at what the household has been
  // up to, not a ledger.
  const myName = (user?.name || '').trim().toLowerCase();
  const householdActivity = activity
    .filter((e) => !(e.kind === 'task_assigned'
                     && (e.target || '').trim().toLowerCase() === myName))
    .slice(0, 4);
  // One line for the collapsed Household row: the newest thing that happened,
  // so the teaser hints at what is inside without opening it.
  const householdSummary = householdActivity.length > 0
    ? `${householdActivity[0].actor_name || t('feed_activity_someone')} ${activityPhrase(householdActivity[0], t)}`
    : t('feed_household_empty');
  // Work handed TO you is pinned to the Feed regardless of its date, and that
  // includes work that is not due yet.
  //
  // Two attempts have now been made to hide things from this list and both were
  // wrong. Intersecting it with the current tab's slice hid an assigned task due
  // next week, which showed nowhere but the Calendar. Hiding a recurring chore
  // until its turn came round stopped you completing one early — and a chore you
  // have actually done must be tickable whether or not the date agrees.
  //
  // So nothing is filtered by date here. Completing a recurring task does
  // surface its next occurrence straight away; the row carries its own due date,
  // which is what tells the two apart.
  const handedToMe = assigned.filter((c) => c.status === 'OPEN');
  const handedIds = new Set(handedToMe.map((c) => c.card_id));

  // The greeting is to the family (or to you, when you live on your own), and
  // under it the date and whose week it is. Nothing of it is rendered before
  // the clock is known (the prerendered web page has no time of day), so the
  // hydrated page matches the static one.
  const hour = now ? now.getHours() : null;
  const greetingWord = hour === null
    ? ''
    : hour < 12 ? t('feed_good_morning') : hour < 18 ? t('feed_good_afternoon') : t('feed_good_evening');
  // Whose week it is reads as a sentence when there are children to name; a
  // co-parent without one keeps the week's parity instead.
  const custodyLine = kidsHidden ? null : custodySentence(members, subscription?.custody, now, t);
  // "Family" to a household, and your own name when you live on your own:
  // "Good morning, Family" to one person reads as a mistake.
  const greetName = livesAlone(members, kidsHidden)
    ? ((user?.name || '').trim().split(/\s+/)[0] || t('home_family'))
    : t('home_family');
  const tonight = dinnerTonight(meals, now);
  const dateLong = now
    ? now.toLocaleDateString(localeFor(lang), { weekday: 'long', day: 'numeric', month: 'long' })
    : '';
  const dayLine = [
    dateLong,
    custodyLine || (subscription?.custody?.enabled ? feedWeekLine(now, t, kidsHidden ? null : subscription?.custody) : null),
  ].filter(Boolean).join(' · ');
  const kidsStars = kidsHidden
    ? null
    : members.filter(isChild).map((m) => ({ name: (m.name || '').trim().split(/\s+/)[0], stars: m.stars ?? 0 }));
  const alertCount = dashboard.priority.length;
  // The bell badge counts what you have NOT looked at yet, not how much work is
  // outstanding. Counting the latter meant the badge never cleared however many
  // times you opened it — it reads as unread mail, so it has to behave that way.
  // Ids of alerts already seen are remembered on the device; the badge returns
  // only when something genuinely new shows up.
  const [seenAlertIds, setSeenAlertIds] = useState<string[]>([]);
  // Conversations with something in them you have not read. Deliberately NOT
  // given the "seen ids" treatment the cards get: unread is the server's
  // answer and it clears itself the moment you open the thread, so remembering
  // a dismissal on the device could only ever make it lie.
  const unreadThreads = useMemo(
    () => chatThreads.filter((th) => (th.unread || 0) > 0),
    [chatThreads]);
  const unreadMessages = unreadThreads.reduce((n, th) => n + (th.unread || 0), 0);
  const unseenAlertCount =
    dashboard.priority.filter((c) => !seenAlertIds.includes(c.card_id)).length + unreadMessages;

  useEffect(() => {
    AsyncStorage.getItem(SEEN_ALERTS_KEY)
      .then((raw) => {
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) setSeenAlertIds(parsed.filter((x) => typeof x === 'string'));
      })
      .catch(() => undefined);
  }, []);

  const markAlertsSeen = useCallback(() => {
    // Keep only ids still present, so this never grows without bound.
    const ids = dashboard.priority.map((c) => c.card_id);
    setSeenAlertIds(ids);
    AsyncStorage.setItem(SEEN_ALERTS_KEY, JSON.stringify(ids)).catch(() => undefined);
  }, [dashboard.priority]);

  // A notification that counted several things ("2 choses encore en
  // attente") opens the list of exactly them: "À traiter". The cards are read
  // again first (an app left open since last night would otherwise show last
  // night's list), and any card sheet already open is closed, so two sheets
  // never stack.
  //
  // The parameter stays while the list is open and is cleared when it
  // closes. Clearing it at once looked tidier and broke the tap: the layout
  // counts a tap as arrived only when it sees the parameter on screen, never
  // saw it, and pushed the tap again four times, reopening a list the reader
  // had just closed (found in review and traced in the browser, 2026-11-11).
  const attentionHandled = useRef(false);
  const attentionShown = useRef(false);
  const feedMounted = useRef(true);
  useEffect(() => () => { feedMounted.current = false; }, []);
  useEffect(() => {
    if (openFromNotification !== 'attention') {
      attentionHandled.current = false;
      attentionShown.current = false;
      return;
    }
    if (attentionHandled.current) return;
    attentionHandled.current = true;
    load().finally(() => {
      if (!feedMounted.current) return;
      setSelectedCard(null);
      setShowAlerts(true);
      attentionShown.current = true;
    });
  }, [openFromNotification, load]);
  // Closed: the parameter goes, so the next such tap opens it again.
  useEffect(() => {
    if (!showAlerts && attentionShown.current && openFromNotification === 'attention') {
      router.setParams({ open: undefined } as never);
    }
  }, [showAlerts, openFromNotification, router]);

  // What the open list shows is what has been seen, including cards that
  // arrive after it opened (the tasks handed to you load on their own).
  useEffect(() => {
    if (showAlerts) markAlertsSeen();
  }, [showAlerts, markAlertsSeen]);

  const alertText = alertCount > 0
    ? `${alertCount} ${alertCount === 1 ? t('feed_thing_needs') : t('feed_things_need')} — ${dashboard.priority[0]?.title || t('feed_review_list')}.`
    : t('feed_nothing_critical');

  // Your own picture: the illustration you picked on your member page if there
  // is one, otherwise the photo Google handed us at sign-in, otherwise your
  // initial. The member row is checked first because it is the one you chose.
  // Who a note can be addressed to: everyone in the household who could
  // actually pick one up. That means an account — a young child's profile is a
  // row a parent manages, with nobody behind it, so a note could only ever be
  // ABOUT them. Teens are in: they read it on their own screen and take it on
  // through their own route. The server refuses the rest by name, and this
  // keeps them out of the picker so nobody meets that refusal.
  const noteRecipients = useMemo(
    () => members.filter((m) => m.has_account && !m.is_me),
    [members]);

  // The handovers waiting on ME. Unacknowledged and addressed here — the strip
  // is the only thing in the app that says a person owes somebody an answer,
  // so it sits above the day's work rather than inside a section.
  const notesForMe = useMemo(
    () => notes.filter((n) => n.for_me && !n.acked_at),
    [notes]);

  const myAvatar = members.find((m) => m.is_me)?.avatar || user?.picture || null;

  const openManual = () => {
    setPendingDraft(null);
    setAddSource('MANUAL');
    setShowAdd(true);
  };
  // "Add event" on Home: the same composer, already set to an appointment.
  const openNewEvent = () => {
    setPendingDraft({ transcript: '', type: 'APPOINTMENT', title: '', description: '', assignee: '' } as ScanDraft);
    setAddSource('MANUAL');
    setShowAdd(true);
  };

  const toggle = async (card: Card) => {
    const next = card.status === 'DONE' ? 'OPEN' : 'DONE';
    if (next === 'DONE') {
      pendingDismissRef.current.add(card.card_id);
    } else {
      pendingDismissRef.current.delete(card.card_id);
    }
    // A ticked card stays in today's list, greyed out with its tick (rebrand
    // Stage 2): what has been done today is part of the day. It used to vanish,
    // which read as the tick failing as often as it read as done.
    setCards((prev) => prev.map((c) => (c.card_id === card.card_id
      ? { ...c, status: next, completed_at: next === 'DONE' ? new Date().toISOString() : null }
      : c)));
    // The pinned "Handed to you" section reads from `assigned` (a separate
    // fetch), not `cards`, so completing a handed task from there would leave
    // it sitting in the section with a stale count until the next reload.
    if (next === 'DONE') setAssigned((prev) => prev.filter((c) => c.card_id !== card.card_id));
    try {
      const saved = await api.updateCard(card.card_id, { status: next });
      if (next === 'DONE') recordWin();
      // A recurring chore does not stay done — the server spawns the next one
      // the moment this is ticked. From the outside that looks exactly like the
      // tick failing: the row vanishes and an identical row appears with a new
      // date. Hiding the new one was tried and was wrong; it removed the
      // ability to finish a chore ahead of its date. So it is SAID instead.
      // A child finished their task. This used to pay them 5 stars here,
      // silently — which is how a parent came to open her daughter's page and
      // find points she had never given. The stars are offered now, not taken:
      // one tap to their page, where the give-stars controls are.
      if (next === 'DONE' && saved?.child_finished) {
        showToast(t('feed_child_finished', { name: saved.child_finished.name }), 'success');
      }
      if (next === 'DONE' && saved?.next_occurrence) {
        const when = new Date(saved.next_occurrence);
        if (!Number.isNaN(when.getTime())) {
          showToast(t('feed_recurring_next', {
            date: when.toLocaleDateString(localeFor(lang),
              { weekday: 'short', day: 'numeric', month: 'short' }),
          }), 'info');
        }
      }
    } catch {
      pendingDismissRef.current.delete(card.card_id);
      Alert.alert(t('feed_could_not_update'), t('feed_change_not_saved'));
      load();
    }
  };

  // Move a task to a new day without opening the editor — the "not today"
  // verb a home screen needs. Optimistic; rolls back on a failed save.
  const reschedule = async (card: Card, when: Date) => {
    const iso = when.toISOString();
    setSelectedCard((c) => (c && c.card_id === card.card_id ? { ...c, due_date: iso } : c));
    setCards((prev) => prev.map((c) => (c.card_id === card.card_id ? { ...c, due_date: iso } : c)));
    try {
      await api.updateCard(card.card_id, { due_date: iso });
    } catch {
      Alert.alert(t('feed_could_not_update'), t('feed_change_not_saved'));
      load();
    }
  };

  // Complete in the card's sheet ticks it straight away. Since 2026-10-31 the
  // rows of the day carry no checkbox (the reference Roland chose has none),
  // so this is the way a thing is ticked off; asking "are you sure?" here as
  // well made it three taps. A slip is still undoable: the ticked card waits
  // in the Done card under the day, with Undo.
  const completeSelected = () => {
    if (!selectedCard) return;
    const card = selectedCard;
    setSelectedCard(null);
    toggle(card);
    // The tick pops in where the task now sits, crossed out, and the phone
    // gives a light tap. Cleared after the movement so a later redraw does
    // not replay it.
    setJustDone(card.card_id);
    successTap();
    setTimeout(() => setJustDone((current) => (current === card.card_id ? null : current)), 1500);
  };

  // The "before" count, held in a ref so the handler is not rebuilt on every
  // load — the RefreshControl would otherwise be handed a new function
  // mid-pull.
  const cardsRef = useRef<Card[]>([]);
  useEffect(() => { cardsRef.current = cards; }, [cards]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    const before = { items: cardsRef.current.length };
    // A pull is a request for fresh numbers: the member list (stars) is cached
    // for 30s, so drop it first or the Stars tile can answer from that copy.
    cache.invalidate('familyMembers');
    // load() clears `refreshing` itself in its finally, so nothing does it here.
    const loaded = await load();
    // And then say so. A spinner that turns and stops is not an answer: on a
    // day when nothing changed it reads as a gesture that never fired.
    const said = refreshOutcome(before, { items: loaded ?? before.items });
    showToast(t(said.key, said.params), said.key === 'refresh_up_to_date' ? 'info' : 'success');
  }, [load, showToast, t]);

  const addNote = useCallback(async () => {
    if (!noteText.trim()) return;
    setSavingNote(true);
    try {
      const created = await api.createHandoffNote({
        text: noteText.trim(),
        ...(noteFor ? { member_id: noteFor } : {}),
      });
      setNotes((prev) => [created, ...prev]);
      setNoteText('');
      setNoteFor(null);
    } catch (e) {
      // The server refuses a recipient who could never pick it up — a child
      // with no account, a teen behind their own screen. It says which and
      // why, and that is more useful than our generic line.
      Alert.alert(t('feed_error'), apiErrorText(e, t, 'feed_could_not_save_note'));
    } finally {
      setSavingNote(false);
    }
  }, [noteText, noteFor]);

  const ackNote = useCallback(async (noteId: string) => {
    setAckingNote(noteId);
    try {
      const updated = await api.ackHandoffNote(noteId);
      setNotes((prev) => prev.map((n) => (n.note_id === noteId ? updated : n)));
    } catch (e) {
      logger.warn('note ack failed', e);
      Alert.alert(t('feed_error'), apiErrorText(e, t, 'feed_could_not_save_note'));
    } finally {
      setAckingNote(null);
    }
  }, [t]);

  const removeNote = useCallback(async (noteId: string) => {
    setNotes((prev) => prev.filter((n) => n.note_id !== noteId));
    try {
      await api.deleteHandoffNote(noteId);
    } catch {
      Alert.alert(t('feed_could_not_delete'), t('feed_note_restored'));
      load();
    }
  }, [load]);

  const addAnnouncement = useCallback(async () => {
    if (!annText.trim()) return;
    setSavingAnn(true);
    try {
      const created = await api.createAnnouncement({ text: annText.trim() });
      setAnnouncements((prev) => [created, ...prev]);
      setAnnText('');
      // My own post is not "unread" to me: advance the baseline past it.
      const at = new Date(created.created_at).getTime() || Date.now();
      setAnnSeenAt((prev) => Math.max(prev ?? 0, at));
      AsyncStorage.setItem(ANN_SEEN_KEY, String(at)).catch(() => undefined);
    } catch {
      Alert.alert(t('feed_error'), t('feed_could_not_post'));
    } finally {
      setSavingAnn(false);
    }
  }, [annText]);

  const removeActivity = useCallback(async (entry: ActivityEntry) => {
    // A private line is yours to delete; a shared one only leaves your own
    // feed (the server keeps it for the co-parent). Either way it goes from
    // here immediately, and comes back only if the server refuses.
    const prompt = entry.shared === false ? t('feed_activity_delete_msg') : t('feed_activity_hide_msg');
    Alert.alert(t('feed_activity_remove_title'), prompt, [
      { text: t('cancel'), style: 'cancel' },
      {
        text: entry.shared === false ? t('set_delete') : t('feed_activity_hide'),
        style: 'destructive',
        onPress: async () => {
          setActivity((prev) => prev.filter((e) => e.activity_id !== entry.activity_id));
          try {
            await api.deleteActivity(entry.activity_id);
          } catch {
            Alert.alert(t('feed_could_not_delete'), t('feed_change_not_saved'));
            load();
          }
        },
      },
    ]);
  }, [t, load]);

  const removeAnnouncement = useCallback(async (id: string) => {
    // Announcements are shared and can be urgent — a single stray tap shouldn't
    // wipe another parent's message. Confirm, like other shared deletes.
    Alert.alert(t('feed_announcement_delete_title'), t('feed_announcement_delete_msg'), [
      { text: t('cancel'), style: 'cancel' },
      {
        text: t('set_delete'),
        style: 'destructive',
        onPress: async () => {
          setAnnouncements((prev) => prev.filter((a) => a.announcement_id !== id));
          try {
            await api.deleteAnnouncement(id);
          } catch {
            Alert.alert(t('feed_could_not_delete'), t('feed_announcement_restored'));
            load();
          }
        },
      },
    ]);
  }, [t, load]);

  // Approve or dismiss from Home. Taken off the card at once so a second tap
  // has nothing to press; put back with a word if the server said no.
  const resolveApproval = async (id: string, approve: boolean, stars = 1) => {
    if (approvingId) return;
    const row = approvals.find((a) => a.card_id === id);
    setApprovingId(id);
    setApprovals((prev) => prev.filter((a) => a.card_id !== id));
    try {
      await api.resolveTeenApproval(id, approve, stars);
      if (approve) { successTap(); showToast(t('teen_star_awarded', { count: stars }), 'success'); }
      load();
    } catch (e) {
      if (row) setApprovals((prev) => [row, ...prev]);
      showToast(apiErrorText(e, t, 'set_error'), 'error');
    } finally {
      setApprovingId(null);
    }
  };

  return (
    <SwipeableTabView style={styles.container}>
      <TabScreen
        tab="Feed"
        refreshing={refreshing}
        onRefresh={handleRefresh}
        scrollViewProps={{ contentContainerStyle: [styles.scroll, { paddingHorizontal: px }] }}
      >
          <View style={[styles.page, { maxWidth: maxW }]}>
            <View style={styles.topMetaRow}>
              <Text style={styles.brand}>Ahenora</Text>
              <View style={styles.topActions}>
                <PressScale
                  testID="feed-search"
                  onPress={() => router.navigate('/(tabs)/search' as never)}
                  style={styles.bellWrap}
                  accessibilityRole="button"
                  accessibilityLabel={t('search_title')}
                >
                  <SearchIcon color={ui.text} size={24} />
                </PressScale>
                <PressScale
                  testID="feed-bell"
                  onPress={() => { setShowAlerts(true); markAlertsSeen(); }}
                  style={styles.bellWrap}
                  accessibilityLabel={t('feed_view_alerts')}
                >
                  <Bell color={ui.text} size={25} />
                  {unseenAlertCount > 0 ? (
                    <View style={styles.bellBadge}><Text style={styles.bellBadgeText}>{Math.min(unseenAlertCount, 9)}</Text></View>
                  ) : null}
                </PressScale>
                {/* Your portrait opens Settings, as the design canvas draws it:
                    Settings opens on you, with Manage account on its first
                    card. Roland could not find it (2026-11-03): a face alone
                    did not say "settings". The word sits right under the
                    picture now, with a small gear on it, and this stays the
                    one door: no other page carries a Settings button. */}
                <PressScale
                  testID="feed-portrait"
                  onPress={() => router.navigate('/(tabs)/settings' as never)}
                  style={styles.portraitWrap}
                  accessibilityRole="button"
                  accessibilityLabel={t('settings')}
                >
                  <View>
                    <PersonAvatar name={user?.name} avatar={myAvatar} size={30} />
                    <View style={styles.portraitGear} testID="feed-portrait-gear">
                      <SettingsIcon color={ui.text} size={11} strokeWidth={2.6} />
                    </View>
                  </View>
                  <Text style={styles.portraitLabel} numberOfLines={1} testID="feed-portrait-label">{t('settings')}</Text>
                </PressScale>
              </View>
            </View>

            {/* The greeting, then the date and whose week it is. */}
            <View style={styles.greet}>
              <Text style={styles.heroTitle} numberOfLines={2}>
                {greetingWord ? `${greetingWord}, ${greetName}` : greetName}
              </Text>
              <Text style={styles.tagline} testID="feed-week" numberOfLines={2}>{dayLine}</Text>
            </View>

            {/* A privacy-policy change, said once (the policy promises it). */}
            <PolicyNotice />

            {now ? (
              <HomeWeekStrip
                week={week}
                today={now}
                plans={plans}
                members={members}
                onPick={(key) => router.navigate({ pathname: '/(tabs)/calendar', params: { day: key } } as never)}
              />
            ) : null}

            {next ? (
              <HomeNextUp
                cardId={next.card_id}
                title={next.title}
                when={todayTimeLabel(next, t, lang)}
                countdown={relativeDue(next.due_date, t)}
                who={(next.assignee || '').trim().split(/\s+/)[0]}
                onOpen={() => setSelectedCard(next)}
              />
            ) : null}

            {kidsHidden ? null : (
              <HomeApprovals
                rows={approvals}
                busyId={approvingId}
                onApprove={(id, n) => resolveApproval(id, true, n)}
                onDismiss={(id) => resolveApproval(id, false)}
                onMore={() => router.navigate('/(tabs)/kids' as never)}
              />
            )}

            {/* The rest of the day. Left out when "Next up" was the only thing
                left, rather than a heading with nothing under it. */}
            {next && !loading && rows.length === 0 ? null : (
            <View testID="home-today-card" style={styles.dayCard}>
              <View style={styles.todayHead}>
                <Text style={styles.todayTitle} accessibilityRole="header">
                  {next ? t('home_also_today') : t('feed_today')}
                </Text>
                <PressScale
                  testID="feed-open-calendar"
                  accessibilityRole="link"
                  onPress={() => router.navigate('/(tabs)/calendar')}
                >
                  <Text style={styles.todayLink}>{t('feed_open_calendar')}</Text>
                </PressScale>
              </View>

            {roomFilterWorthShowing(rooms) ? (
              <View style={styles.roomRow}>
                <PressScale
                  testID="feed-room-all"
                  accessibilityRole="button"
                  accessibilityLabel={t('room_all')}
                  accessibilityState={{ selected: roomFilter === '' }}
                  onPress={() => setRoomFilter('')}
                  style={[styles.roomChip, roomFilter === '' && styles.roomChipOn]}
                >
                  <Text style={[styles.roomChipText, roomFilter === '' && styles.roomChipTextOn]}>
                    {t('room_all')}
                  </Text>
                </PressScale>
                {rooms.map((r) => {
                  const active = roomFilter === r;
                  return (
                    <PressScale
                      key={r}
                      testID={`feed-room-${r}`}
                      accessibilityRole="button"
                      accessibilityLabel={t(`room_${r}`)}
                      accessibilityState={{ selected: active }}
                      onPress={() => setRoomFilter(active ? '' : r)}
                      style={[styles.roomChip, active && styles.roomChipOn]}
                    >
                      <Text style={[styles.roomChipText, active && styles.roomChipTextOn]} numberOfLines={1}>
                        {t(`room_${r}`)}
                      </Text>
                    </PressScale>
                  );
                })}
              </View>
            ) : null}

              <View style={styles.dayList}>
                {loading ? (
                  <ActivityIndicator color={ui.orange} style={{ paddingVertical: 32 }} />
                ) : loadError && visibleRows.length === 0 && !next ? (
                  <PressScale onPress={handleRefresh} style={styles.emptyBox}>
                    <AlertTriangle color={ui.orange} size={22} />
                    <Text style={styles.emptyTitle}>{t('feed_load_failed_title')}</Text>
                    <Text style={styles.emptySub}>{t('feed_load_failed_sub')}</Text>
                  </PressScale>
                ) : visibleRows.length === 0 && !next ? (
                  <View style={styles.emptyBox}>
                    <CheckCircle2 color={ui.mintText} size={22} />
                    <Text style={styles.emptyTitle}>{t('feed_nothing_urgent')}</Text>
                    <Text style={styles.emptySub}>{t('feed_empty_hint')}</Text>
                    <PressScale
                      testID="feed-empty-scan"
                      onPress={() => setShowCamera(true)}
                      style={[styles.emptyScanBtn, { backgroundColor: ui.orangeSoft, borderColor: ui.orange + '40' }]}
                    >
                      <Camera color={ui.orange} size={15} />
                      <Text style={[styles.emptyScanText, { color: ui.orangeText }]}>{t('feed_try_scan')}</Text>
                    </PressScale>
                  </View>
                ) : (
                  <>
                    {visibleRows.map((row, index) => (
                      <React.Fragment key={row.card.card_id}>
                        {index === nowAt ? <NowLine styles={styles} /> : null}
                        <TaskRow
                          card={row.card}
                          done={row.done}
                          justDone={row.done && row.card.card_id === justDone}
                          when={todayTimeLabel(row.card, t, lang)}
                          onOpen={() => setSelectedCard(row.card)}
                          styles={styles}
                        />
                      </React.Fragment>
                    ))}
                    {nowAt === visibleRows.length ? <NowLine styles={styles} /> : null}
                  </>
                )}
              </View>

              {hiddenTaskCount > 0 && !showAllTasks ? (
                <PressScale testID="feed-see-all" onPress={() => setShowAllTasks(true)} style={styles.seeAllBtn}>
                  <Text style={styles.seeAllText}>{t('feed_see_all_tasks', { n: hiddenTaskCount })}</Text>
                  <ChevronRight color={ui.orangeText} size={16} />
                </PressScale>
              ) : showAllTasks && rows.length > TASK_CAP ? (
                <PressScale testID="feed-see-less" onPress={() => setShowAllTasks(false)} style={styles.seeAllBtn}>
                  <Text style={styles.seeAllText}>{t('feed_show_less')}</Text>
                </PressScale>
              ) : null}
            </View>
            )}

            <HomeTiles
              dinner={tonight?.title ?? null}
              shopCount={shopItems.filter((i) => !i.checked).length}
              kids={kidsStars && kidsStars.length > 0 ? kidsStars : null}
              weekCount={weekCount}
              onDinner={() => router.navigate({ pathname: '/(tabs)/kitchen', params: { view: 'meal' } } as never)}
              onShopping={() => router.navigate({ pathname: '/(tabs)/kitchen', params: { view: 'shop' } } as never)}
              onStars={() => router.navigate('/(tabs)/kids' as never)}
              onWeek={() => router.navigate('/(tabs)/calendar')}
            />

            {notesForMe.map((note) => (
              <View key={note.note_id} testID={`note-for-me-${note.note_id}`} style={styles.noteStrip}>
                <View style={styles.noteStripHead}>
                  <PersonAvatar name={note.author_name} size={32} />
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.noteStripWho} numberOfLines={1}>
                      {t('feed_note_left_you', { name: note.author_name })}
                    </Text>
                    <Text style={styles.noteStripWhen} numberOfLines={1}>
                      {new Date(note.created_at).toLocaleString(displayLocale(lang), { hour: '2-digit', minute: '2-digit' })}
                    </Text>
                  </View>
                </View>
                <Text style={styles.noteStripText}>{note.text}</Text>
                <View style={styles.noteStripFoot}>
                  <PressScale
                    testID={`note-ack-${note.note_id}`}
                    accessibilityRole="button"
                    accessibilityLabel={t('feed_note_ack')}
                    onPress={() => ackNote(note.note_id)}
                    disabled={ackingNote === note.note_id}
                    style={[styles.noteAckBtn, ackingNote === note.note_id && { opacity: 0.5 }]}
                  >
                    <Check color="#FFFFFF" size={17} strokeWidth={3} />
                    <Text style={styles.noteAckText}>{t('feed_note_ack')}</Text>
                  </PressScale>
                  <Text style={styles.noteStripHint} numberOfLines={2}>
                    {t('feed_note_ack_hint', { name: note.author_name })}
                  </Text>
                </View>
              </View>
            ))}

            <HomeQuickActions
              kidsShown={!kidsHidden && members.some(isChild)}
              onEvent={openNewEvent}
              onChore={() => (!kidsHidden && members.some(isChild)
                ? router.navigate({ pathname: '/(tabs)/kids', params: { add: 'chore' } } as never)
                : openManual())}
              onMeal={() => router.navigate({ pathname: '/(tabs)/kitchen', params: { view: 'meal' } } as never)}
              onScan={() => setShowCamera(true)}
            />

            {!loading ? (
              <FamilyPulse
                overdue={dashboard.overdue}
                handed={handedFromOthers}
                // The shopping list has its own tile above (2026-11-01), so it is
                // not said a second time here.
                shopping={[]}
                handedByName={(card) => memberName(card.created_by_user_id)}
                dayLine={(card) => formatDayLine(card.due_date, t, lang)}
                onOpenCard={(card) => setSelectedCard(card)}
                onOpenShopping={() => router.navigate({ pathname: '/(tabs)/kitchen', params: { view: 'shop' } } as never)}
                onSeeAll={() => { setShowAlerts(true); markAlertsSeen(); }}
              />
            ) : null}

            <View style={styles.addBar}>
              {/* Typeable, not a button that opens a composer.
                  It was a button, and every line it produced was a card —
                  because a card was the only thing it could make. So "ajoute du
                  lait à la liste" became a task about milk, while the shopping
                  list and the meal planner sat two taps further in. The most
                  capable parts of the app were the hardest to reach. */}
              {/* The ＋ is the button now. It was an orange square the exact
                  size and colour of every primary action in the app, and it
                  did nothing — while the two things it looked like it did sat
                  at the far end of the bar as small grey icons. Three controls,
                  one job, and the loudest one inert. */}
              <PressScale
                testID="feed-capture-plus"
                accessibilityRole="button"
                accessibilityLabel={t('feed_capture_more')}
                onPress={() => setShowCaptureMenu(true)}
                hitSlop={10}
                style={styles.addBarPlus}
              >
                <Plus color="#FFFFFF" size={18} />
              </PressScale>
              <TextInput
                ref={captureRef}
                testID="feed-capture-input"
                value={captureText}
                onChangeText={setCaptureText}
                onSubmitEditing={runCapture}
                returnKeyType="done"
                blurOnSubmit={false}
                placeholder={capturePlaceholder}
                placeholderTextColor={ui.muted}
                style={styles.addBarInput}
              />
              {captureText.trim() ? (
                <PressScale onPress={runCapture} disabled={capturing} style={styles.addBarSend} testID="feed-capture-send">
                  <ArrowUp color="#FFFFFF" size={17} />
                </PressScale>
              ) : null}
            </View>

            {/* The long-hand composer and the camera are still one tap away —
                inside the ＋ — for anything the bar should not be guessing at. */}
            <CaptureMenuSheet
              visible={showCaptureMenu}
              onClose={() => setShowCaptureMenu(false)}
              onManual={() => { setShowCaptureMenu(false); openManual(); }}
              onPhoto={() => { setShowCaptureMenu(false); setShowCamera(true); }}
            />


            {/* What was ticked off, with Undo, and the door to the whole
                record. It lived under Settings › More › Completed history —
                the one place nobody looks for the thing they just finished. */}
            {!loading ? (
              <DoneCard
                done={completed.done}
                weekCount={completed.weekCount}
                lang={lang}
                who={(card) => (card.completed_by_name || '').split(' ')[0]}
                onUndo={(card) => toggle(card)}
                onOpen={(card) => setSelectedCard(card)}
                onSeeAll={() => router.push('/history' as never)}
              />
            ) : null}

            {/* The soonest birthday (and a live Secret Santa) as one row each.
                Hidden when there's nothing live. */}
            <GiftingStrip
              compact
              birthdays={dashboard.upcomingBirthdays}
              potByCard={giftPotByCard}
              santaDraws={santaDraws}
              lang={lang}
              onOpenBirthday={(card) => router.push({
                pathname: '/gift-pot',
                params: { cardId: card.card_id, name: card.title },
              } as never)}
              onSeeAllBirthdays={() => router.navigate('/(tabs)/calendar')}
              onOpenSanta={(draw) => router.push({ pathname: '/santa', params: { drawId: draw.draw_id } } as never)}
              onNewSanta={() => router.push('/santa' as never)}
            />

            {/* Who is up on the shared costs. Renders nothing unless the
                household is two parents who have actually split something —
                the number lived four taps deep inside the Kitchen tab. */}
            <CoParentBalance />

            {/* A gentle nudge to Premium — free households only, self-snoozes */}
            <UpgradeBanner />

            {/* The one week-in question: asked once, never again once answered
                or dismissed on any device. */}
            <Day7Card />

            {/* A free trial about to end: three days' warning, and the plain
                fact that nothing is charged when it does. */}
            <TrialCard />

            {/* Free became a plan for adults: a household that had children on
                Free is told the date, in good time. */}
            <FreeChangeCard />

            {/* First-run checklist — demoted below the day; self-hides once done */}
            <GettingStarted
              hasMember={members.length > 1}
              hasCard={cards.length > 0}
              hasDoc={vaultCount > 0}
              onAddMember={() => router.navigate('/(tabs)/kids')}
              onAddCard={openManual}
              onAddDoc={() => router.navigate('/(tabs)/vault')}
            />

            {/* Reminders can only arrive if the OS was ever asked. It never was
                outside a toggle buried in Settings, so most households have no
                token and the server can push them nothing. Shown here because
                onboarding only reaches the people who arrive next. */}
            <NotificationsNudge />

            {/* Solo household → bring in the co-parent. Vanishes once someone joins. */}
            <CoParentNudge
              // Adults, not member rows. This read `members.length <= 1`,
              // and that list carries children — so adding a child, which the
              // Getting Started card's first step asks for, switched off the
              // one prompt that asks for the other parent. Permanently.
              visible={isSoloHousehold(members)}
              onInvite={() => { requestInvite(); router.navigate('/(tabs)/settings' as never); }}
              stranded={stranded}
              onResend={async (email) => {
                try {
                  await api.invite(email);
                  return true;
                } catch {
                  return false;
                }
              }}
            />

            {/* One row stands in for the whole retrospective half of the Feed —
                who did what, the board, notes, the weekly report. Collapsed by
                default; tap to open. This is what keeps the Feed to one screen. */}
            <PressScale testID="feed-household-open" onPress={() => setShowHousehold((v) => !v)} style={styles.householdRow}>
              <View style={[styles.householdIcon, { backgroundColor: ui.lavender }]}><MessageSquare color={ui.lavenderText} size={17} /></View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.householdTitle}>{t('feed_household')}</Text>
                {/* The teaser repeats the newest line; hide it once the list
                    below is open so the row reads as a header, not a duplicate. */}
                {!showHousehold ? (
                  <Text style={styles.householdSub} numberOfLines={1}>{householdSummary}</Text>
                ) : null}
              </View>
              {householdActivity.length > 0 ? (
                <View style={styles.householdCount}><Text style={styles.householdCountText}>{householdActivity.length}</Text></View>
              ) : null}
              <ChevronRight color={ui.muted} size={18} style={showHousehold ? { transform: [{ rotate: '90deg' }] } : undefined} />
            </PressScale>

            {showHousehold ? (
            <>
            {/* Retrospective sections, collapsed off the Feed by default:
                who did what, notes, the family board, the weekly report and
                the household snapshot. Opened from the row above. */}
            {householdActivity.length > 0 ? (
              <View style={styles.activityCard}>
                <View style={styles.activityHead}>
                  <History color={ui.mintText} size={17} />
                  <Text style={styles.activityTitle}>{t('feed_activity_title')}</Text>
                </View>
                {householdActivity.map((entry) => (
                  <View key={entry.activity_id} style={styles.activityRow}>
                    <View style={styles.activityDot} />
                    <Text style={styles.activityText} numberOfLines={2}>
                      <Text style={styles.activityActor}>{entry.actor_name || t('feed_activity_someone')}</Text>
                      {' '}
                      {activityPhrase(entry, t)}
                      {entry.shared === false ? <Text style={styles.activityPrivate}>{'  '}{t('feed_activity_just_you')}</Text> : null}
                    </Text>
                    <Text style={styles.activityWhen}>{shortWhen(entry.created_at, t)}</Text>
                    <PressScale
                      testID={`activity-remove-${entry.activity_id}`}
                      accessibilityRole="button"
                      accessibilityLabel={t('feed_activity_remove_title')}
                      onPress={() => removeActivity(entry)}
                      hitSlop={10}
                      style={styles.activityRemove}
                    >
                      <X color={ui.muted} size={14} />
                    </PressScale>
                  </View>
                ))}
              </View>
            ) : null}

            {/* Handoff notes */}
            <PressScale onPress={() => setExpandNotes((v) => !v)} style={styles.notesHeader}>
              <MessageSquare color={ui.lavenderText} size={18} />
              <Text style={styles.notesHeaderText}>{t('feed_handoff_notes')}</Text>
              <Text style={styles.notesBadge}>{notes.length}</Text>
              <ChevronRight color={ui.muted} size={16} style={expandNotes ? { transform: [{ rotate: '90deg' }] } : undefined} />
            </PressScale>
            {expandNotes ? (
              <View style={styles.notesCard}>
                <View style={styles.noteInputRow}>
                  <TextInput
                    testID="feed-note-input"
                    value={noteText}
                    onChangeText={setNoteText}
                    placeholder={t('feed_note_placeholder')}
                    placeholderTextColor={ui.muted}
                    style={styles.noteInput}
                    returnKeyType="send"
                    onSubmitEditing={addNote}
                    multiline={false}
                  />
                  <PressScale
                  testID="feed-note-send"
                  accessibilityRole="button"
                  accessibilityLabel={t('a11y_add')} onPress={addNote} disabled={savingNote || !noteText.trim()} style={[styles.noteSendBtn, (!noteText.trim() || savingNote) && { opacity: 0.4 }]}>
                    <Plus color="#FFFFFF" size={18} />
                  </PressScale>
                </View>
                {/* Who the next note is for. Everyone stays the default and
                    stays first, so a household that never touches this keeps
                    the notes it already had. Only people who could actually
                    pick one up are offered — the server refuses the rest by
                    name, and meeting that refusal is a worse way to learn it. */}
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  keyboardShouldPersistTaps="handled"
                  contentContainerStyle={styles.noteForRow}
                >
                  <Text style={styles.noteForLabel}>{t('feed_note_for')}</Text>
                  <PressScale
                    testID="note-for-everyone"
                    accessibilityRole="button"
                    onPress={() => setNoteFor(null)}
                    style={[styles.noteChip, noteFor === null && styles.noteChipOn]}
                  >
                    <Text style={[styles.noteChipText, noteFor === null && styles.noteChipTextOn]}>
                      {t('feed_note_everyone')}
                    </Text>
                  </PressScale>
                  {noteRecipients.map((m) => {
                    const on = noteFor === m.member_id;
                    return (
                      <PressScale
                        key={m.member_id}
                        testID={`note-for-${m.member_id}`}
                        accessibilityRole="button"
                        onPress={() => setNoteFor(on ? null : m.member_id)}
                        style={[styles.noteChip, on && styles.noteChipOn]}
                      >
                        <PersonAvatar name={m.name} avatar={m.avatar} size={22} />
                        <Text style={[styles.noteChipText, on && styles.noteChipTextOn]} numberOfLines={1}>
                          {m.name}
                        </Text>
                      </PressScale>
                    );
                  })}
                </ScrollView>

                {notes.slice(0, 5).map((note) => (
                  <View key={note.note_id} style={styles.noteRow}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.noteText}>{note.text}</Text>
                      {/* Addressed notes carry their state where the byline
                          was: who it is for, and whether they have it. An
                          unaddressed note reads exactly as it always did. */}
                      <View style={styles.noteMetaRow}>
                        {note.acked_at ? (
                          <View style={[styles.notePill, { backgroundColor: ui.mint }]}>
                            <Check color={ui.mintText} size={11} strokeWidth={3.5} />
                            <Text style={[styles.notePillText, { color: ui.mintText }]} numberOfLines={1}>
                              {t('feed_note_acked_by', { name: note.acked_by_name || '' })}
                            </Text>
                          </View>
                        ) : note.member_name ? (
                          <View style={[styles.notePill, { backgroundColor: ui.lavender }]}>
                            <Text style={[styles.notePillText, { color: ui.lavenderText }]} numberOfLines={1}>
                              {t('feed_note_for_name', { name: note.member_name })} · {t('feed_note_not_yet')}
                            </Text>
                          </View>
                        ) : null}
                        <Text style={styles.noteMeta}>{note.author_name} · {new Date(note.created_at).toLocaleDateString(displayLocale(lang), { month: 'short', day: 'numeric' })}</Text>
                      </View>
                    </View>
                    <PressScale
                  accessibilityRole="button"
                  accessibilityLabel={t('a11y_delete')} onPress={() => removeNote(note.note_id)} hitSlop={12} style={{ padding: 4 }}>
                      <Trash2 color={ui.muted} size={15} />
                    </PressScale>
                  </View>
                ))}
                {notes.length === 0 ? <Text style={styles.noteEmpty}>{t('feed_no_notes')}</Text> : null}
              </View>
            ) : null}

            {/* Only when something actually needs attention. This banner
                names the most pressing item and jumps to it, which is worth
                a card — but with nothing critical it said "your household is
                moving calmly" a few rows under a list already saying
                "Nothing urgent today", and offered a tap that led back to
                the tab you were on. The reassurance still exists; it is just
                said once, in the place that owns it. */}
            {alertCount > 0 ? (
              <View style={styles.alertBanner}>
                <View style={styles.alertIcon}><Star color="#FFFFFF" fill="#FFFFFF" size={19} /></View>
                <Text style={styles.alertText} numberOfLines={2}>{alertText}</Text>
              </View>
            ) : null}

            {pastEvents.length > 0 && !pastPromptDismissed ? (
              <View style={[styles.pastBanner, { backgroundColor: ui.soft, borderColor: ui.line }]}>
                <Clock color={ui.muted} size={16} />
                <Text style={[styles.pastBannerText, { color: ui.text }]} numberOfLines={2}>
                  {pastEvents.length} {pastEvents.length === 1 ? t('feed_past_event') : t('feed_past_events')}
                </Text>
                <PressScale testID="feed-past-keep" onPress={() => setPastPromptDismissed(true)} style={styles.pastBtn}>
                  <Text style={[styles.pastBtnText, { color: ui.muted }]}>{t('feed_keep')}</Text>
                </PressScale>
                <PressScale testID="feed-past-clear" onPress={clearPastEvents} style={[styles.pastBtn, { backgroundColor: ui.orangeSoft }]}>
                  <Text style={[styles.pastBtnText, { color: ui.orangeText }]}>{t('feed_clear')}</Text>
                </PressScale>
              </View>
            ) : null}


            {/* Announcements */}
            <View style={styles.sectionHeader}>
              <Megaphone color={ui.orange} size={18} />
              <Text style={styles.sectionHeaderText}>{t('feed_family_board')}</Text>
              {unreadAnnouncements > 0 ? (
                <View testID="board-unread-badge" style={styles.boardUnread}>
                  <Text style={styles.boardUnreadText}>
                    {t('feed_board_unread', { n: unreadAnnouncements })}
                  </Text>
                </View>
              ) : null}
            </View>
            <View style={styles.notesCard}>
              <View style={styles.noteInputRow}>
                <TextInput
                  value={annText}
                  onChangeText={setAnnText}
                  placeholder={t('feed_announcement_placeholder')}
                  placeholderTextColor={ui.muted}
                  style={styles.noteInput}
                  returnKeyType="send"
                  onSubmitEditing={addAnnouncement}
                />
                <PressScale
                  accessibilityRole="button"
                  accessibilityLabel={t('a11y_add')} onPress={addAnnouncement} disabled={savingAnn || !annText.trim()} style={[styles.noteSendBtn, (!annText.trim() || savingAnn) && { opacity: 0.4 }]}>
                  <Plus color="#FFFFFF" size={18} />
                </PressScale>
              </View>
              {announcements.slice(0, 5).map((ann) => {
                const isNew = annSeenAt != null && (new Date(ann.created_at).getTime() || 0) > annSeenAt;
                return (
                <View key={ann.announcement_id} style={[styles.noteRow, isNew && styles.boardRowNew]}>
                  <View style={{ flex: 1 }}>
                    <View style={styles.boardTagRow}>
                      {ann.priority === 'urgent' ? (
                        <View style={styles.urgentBadge}><AlertTriangle color={ui.danger} size={12} /><Text style={styles.urgentText}>{t('feed_urgent')}</Text></View>
                      ) : null}
                      {isNew ? <View style={styles.boardNewTag}><Text style={styles.boardNewTagText}>{t('feed_board_new')}</Text></View> : null}
                    </View>
                    <Text style={styles.noteText}>{ann.text}</Text>
                    <Text style={styles.noteMeta}>{ann.author_name} · {new Date(ann.created_at).toLocaleDateString(displayLocale(lang), { month: 'short', day: 'numeric' })}</Text>
                  </View>
                  <PressScale
                  accessibilityRole="button"
                  accessibilityLabel={t('a11y_delete')} onPress={() => removeAnnouncement(ann.announcement_id)} hitSlop={12} style={{ padding: 4 }}>
                    <Trash2 color={ui.muted} size={15} />
                  </PressScale>
                </View>
                );
              })}
              {announcements.length === 0 ? <Text style={styles.noteEmpty}>{t('feed_no_announcements')}</Text> : null}
            </View>

            {/* Weekly Report Card */}
            <PressScale
              onPress={() => (reportLocked ? promptUpgrade('weekly_report') : toggleReport())}
              style={styles.sectionHeader}
            >
              <BarChart3 color={ui.mintText} size={18} />
              <Text style={styles.sectionHeaderText}>{t('feed_weekly_report')}</Text>
              {reportTaste && !reportLocked ? (
                <Text testID="report-taste" style={{ fontFamily: 'Figtree_600SemiBold', fontSize: 12, color: ui.mintText, marginLeft: 'auto', marginRight: 6 }}>
                  {reportOpenThisWeek ? t('taste_report_used') : t('taste_report_free')}
                </Text>
              ) : null}
              {reportLocked ? (
                <LockBadge onPress={() => promptUpgrade('weekly_report')} />
              ) : (
                <ChevronRight color={ui.muted} size={16} style={expandReport ? { transform: [{ rotate: '90deg' }] } : undefined} />
              )}
            </PressScale>
            {!reportLocked && expandReport ? <PremiumPreviewBanner /> : null}
            {!reportLocked && expandReport && report ? (
              <View style={styles.reportCard}>
                <View style={styles.reportGrid}>
                  <View style={styles.reportCell}>
                    <Text style={styles.reportNum}>{report.tasks_completed}</Text>
                    <Text style={styles.reportLabel}>{t('feed_report_done')}</Text>
                  </View>
                  <View style={styles.reportCell}>
                    <Text style={styles.reportNum}>{report.tasks_created}</Text>
                    <Text style={styles.reportLabel}>{t('feed_report_created')}</Text>
                  </View>
                  <View style={styles.reportCell}>
                    <Text style={[styles.reportNum, report.tasks_overdue > 0 && { color: ui.danger }]}>{report.tasks_overdue}</Text>
                    <Text style={styles.reportLabel}>{t('feed_report_overdue')}</Text>
                  </View>
                  {kidsHidden ? null : (
                  <View style={styles.reportCell}>
                    <Text style={[styles.reportNum, { color: ui.orangeText }]}>{report.stars_earned}</Text>
                    <Text style={styles.reportLabel}>{t('feed_report_stars')}</Text>
                  </View>
                  )}
                </View>
                {report.total_spent > 0 ? (
                  <View style={styles.reportSpent}>
                    <Text style={styles.reportSpentText}>{formatMoney(report.total_spent, lang)} {t('feed_spent_this_week')}</Text>
                  </View>
                ) : null}
                {report.upcoming_deadlines.length > 0 ? (
                  <View style={styles.reportUpcoming}>
                    <Text style={styles.reportUpLabel}>{t('feed_upcoming')}</Text>
                    {report.upcoming_deadlines.slice(0, 3).map((d, i) => (
                      <Text key={i} style={styles.reportUpItem}>• {d.title}{d.assignee ? ` (${d.assignee})` : ''}</Text>
                    ))}
                  </View>
                ) : null}
              </View>
            ) : null}

            <View style={styles.footerSnapshot}>
              <Text style={styles.footerSnapshotText}>
                {kidsHidden
                  ? `${vaultCount} ${t('feed_vault_docs')}`
                  : `${members.filter((m) => m.role?.toLowerCase() === 'child').length} ${t('feed_kids')} · ${rewardCount} ${t('feed_rewards')} · ${vaultCount} ${t('feed_vault_docs')}`}
              </Text>
            </View>
            </>
            ) : null}
          </View>
          <View style={{ height: 160 }} />
      </TabScreen>

      {/* The floating + was removed with the nav redesign: the centre ➕ in the
          tab bar now owns "add from anywhere", and the composer is still one tap
          from the "Add a task…" card at the top of the feed. */}
      {/* The Household menu (Vault, Settings, Account, Hand-off) — opened from
          the grid button in the header, now that Kitchen has its own tab. */}

      <CameraCaptureModal
        visible={showCamera}
        onClose={() => setShowCamera(false)}
        onDraft={(draft) => {
          setPendingDraft({
            transcript: '',
            type: draft.type,
            title: draft.title,
            description: draft.description,
            assignee: draft.assignee,
            due_date: draft.due_date || null,
            image_base64: draft.image_base64 || null,
            // Pass the modal's decision through untouched. The '|| School'
            // that used to sit here re-filed an uncategorised document under
            // School — the exact mis-filing the capture rewrite removed — and
            // was masked only because save_to_vault happens to be false when
            // the category is empty. One line from undoing the invariant.
            vault_category: draft.vault_category || '',
            is_event: draft.is_event,
            expires_on: draft.expires_on || null,
            location: draft.location || null,
            save_to_vault: draft.save_to_vault !== false,
          });
          setAddSource('CAMERA');
          setShowCamera(false);
          setShowAdd(true);
          logEvent('scan_used');
        }}
      />


      <AddCardModal
        visible={showAdd}
        onClose={() => {
          setShowAdd(false);
          setPendingDraft(null);
        }}
        onCreated={() => { logEvent('card_created'); load(); }}
        initialSource={addSource}
        initialDraft={pendingDraft}
      />

      {/* Same sheet, edit mode — reached by the pencil on a task. Lets a task
          on the Feed be corrected or reassigned without deleting and retyping. */}
      <AddCardModal
        visible={!!editing}
        editCard={editing}
        onClose={() => setEditing(null)}
        onCreated={() => { setEditing(null); load(); }}
      />

      <KeyboardAwareBottomSheet visible={!!selectedCard} onClose={() => setSelectedCard(null)} contentStyle={styles.detailSheet}>
        {selectedCard ? (() => {
          const parts = parseDescription(selectedCard.description, t);
          const rel = relativeDue(selectedCard.due_date, t);
          return (
            <>
              <View style={styles.detailHeader}>
                <Text style={styles.detailTitle}>{cleanText(selectedCard.title)}</Text>
                <PressScale
                  testID="feed-card-edit"
                  accessibilityRole="button"
                  accessibilityLabel={t('card_edit')}
                  onPress={() => { setEditing(selectedCard); setSelectedCard(null); }}
                  style={styles.closeBtn}>
                  <Pencil color={ui.text} size={18} />
                </PressScale>
                <PressScale
                  accessibilityRole="button"
                  accessibilityLabel={t('close')} onPress={() => setSelectedCard(null)} style={styles.closeBtn} testID="feed-detail-close">
                  <X color={ui.text} size={20} />
                </PressScale>
              </View>

              {/* Time card — the most important fact, promoted and unmissable */}
              <View style={styles.whenCard}>
                <Clock color={ui.orange} size={17} />
                <Text style={styles.whenText}>{formatDayLine(selectedCard.due_date, t, lang)}</Text>
                {rel ? <View style={styles.whenPill}><Text style={styles.whenPillText}>{rel}</Text></View> : null}
              </View>

              <View style={styles.detailMetaRow}>
                <User color={ui.muted} size={17} />
                <Text style={styles.detailMetaText}>{selectedCard.assignee || t('feed_unassigned')}</Text>
              </View>
              {/* Who set it — the question the other parent asks about a task
                  that landed on a kid, a teen or the co-parent. */}
              {selectedCard.assignee && selectedCard.created_by_name ? (
                <View style={styles.detailMetaRow}>
                  <UserPlus color={ui.muted} size={17} />
                  <Text style={styles.detailMetaText}>{t('card_assigned_by', { name: selectedCard.created_by_name })}</Text>
                </View>
              ) : null}

              {/* Structured chips: location → Maps, links → browser */}
              {parts.location ? (
                <PressScale
                  onPress={() => {
                    const q = encodeURIComponent(parts.location!);
                    openExternal(Platform.OS === 'ios' ? `maps:?q=${q}` : `geo:0,0?q=${q}`, t);
                  }}
                  style={styles.detailChip}
                >
                  <MapPin color={ui.orange} size={16} />
                  <Text style={styles.detailChipText} numberOfLines={2}>{parts.location}</Text>
                  <ExternalLink color={ui.muted} size={13} />
                </PressScale>
              ) : null}
              {parts.links.map((link, i) => (
                <PressScale key={i} onPress={() => openExternal(link.url, t)} style={styles.detailChip}>
                  <ExternalLink color={ui.orange} size={16} />
                  <Text style={styles.detailChipText} numberOfLines={1}>{link.label}</Text>
                  <ExternalLink color={ui.muted} size={13} />
                </PressScale>
              ))}
              {parts.people ? (
                <View style={styles.detailMetaRow}>
                  <Users color={ui.muted} size={17} />
                  <Text style={styles.detailMetaText} numberOfLines={2}>{parts.people}</Text>
                </View>
              ) : null}

              {/* Description exactly once, cleaned of the extracted lines */}
              {parts.text ? (
                <View style={styles.detailBody}>
                  <Text style={styles.detailDescription}>{parts.text}</Text>
                </View>
              ) : !parts.location && parts.links.length === 0 && !parts.people ? (
                <View style={styles.detailBody}>
                  <Text style={[styles.detailDescription, { color: ui.muted }]}>{t('feed_no_details')}</Text>
                </View>
              ) : null}

              {/* Reschedule — the "not today, move it" action. Three presets
                  cover almost every real snooze; the chip closes the sheet so
                  the change is felt immediately. */}
              <Text style={styles.rescheduleLabel}>{t('feed_reschedule')}</Text>
              <View style={styles.rescheduleRow}>
                {snoozeOptions(t).map((opt) => (
                  <PressScale
                    key={opt.label}
                    testID={`feed-snooze-${opt.label}`}
                    onPress={() => { const c = selectedCard; setSelectedCard(null); reschedule(c, opt.date); }}
                    style={styles.rescheduleChip}
                  >
                    <Clock color={ui.orangeText} size={14} />
                    <Text style={styles.rescheduleChipText}>{opt.label}</Text>
                  </PressScale>
                ))}
              </View>

              <PressScale testID="feed-complete-card" onPress={completeSelected} style={styles.completeBtn}>
                <CheckCircle2 color="#FFFFFF" size={18} />
                <Text style={styles.completeBtnText}>{t('feed_mark_done')}</Text>
              </PressScale>
            </>
          );
        })() : null}
      </KeyboardAwareBottomSheet>

      <KeyboardAwareBottomSheet visible={showAlerts} onClose={() => setShowAlerts(false)} contentStyle={styles.detailSheet}>
        <View style={styles.detailHeader}>
          <Text style={styles.detailTitle}>{t('feed_needs_attention')}</Text>
          <PressScale
                  accessibilityRole="button"
                  accessibilityLabel={t('close')} onPress={() => setShowAlerts(false)} style={styles.closeBtn} testID="feed-alerts-close">
            <X color={ui.text} size={20} />
          </PressScale>
        </View>
        {unreadThreads.length ? (
          <View testID="feed-alerts-messages">
            {unreadThreads.map((th) => (
              <PressScale
                key={th.thread}
                testID={`feed-alert-chat-${th.thread}`}
                onPress={() => {
                  setShowAlerts(false);
                  router.navigate({
                    pathname: '/conversation',
                    params: { thread: th.thread, title: th.title || '' },
                  } as never);
                }}
                style={styles.alertRow}
              >
                <View style={[styles.alertDot, styles.alertDotChat]} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={styles.alertRowTitle} numberOfLines={1}>
                    {th.title || t('chat_title')}
                  </Text>
                  <Text style={styles.alertRowMeta} numberOfLines={1}>{th.last_text}</Text>
                </View>
                <View style={styles.alertCount}>
                  <Text style={styles.alertCountText}>{Math.min(th.unread, 9)}</Text>
                </View>
              </PressScale>
            ))}
          </View>
        ) : null}
        {dashboard.priority.length === 0 && !unreadThreads.length ? (
          <View style={styles.alertsEmpty}>
            <CheckCircle2 color={ui.mintText} size={30} />
            <Text style={styles.alertsEmptyText}>{t('feed_all_caught_up')}</Text>
          </View>
        ) : (
          dashboard.priority.map((card, index) => (
            <PressScale
              key={card.card_id}
              testID={`feed-alert-${card.card_id}`}
              onPress={() => { setShowAlerts(false); setSelectedCard(card); }}
              style={[styles.alertRow,
                index === 0 && !unreadThreads.length && { borderTopWidth: 0 }]}
            >
              <View style={styles.alertDot} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.alertRowTitle} numberOfLines={1}>{card.title}</Text>
                <Text style={styles.alertRowMeta} numberOfLines={1}>
                  {handedIds.has(card.card_id) ? t('feed_assigned_to_you') : cardMeta(card, t, { lang })}
                </Text>
              </View>
              <ChevronRight color={ui.muted} size={18} />
            </PressScale>
          ))
        )}
      </KeyboardAwareBottomSheet>
      <AppToast visible={Boolean(toast)} message={toast?.message || null} tone={toast?.tone || 'info'} action={toast?.action} />
    </SwipeableTabView>
  );
}

const createStyles = (ui: UIColors) => StyleSheet.create({
  // The top of Home, as in the reference Roland chose on 2026-10-31.
  greet: { marginTop: 6, marginBottom: 6 },
  tagline: {
    color: ui.muted, fontFamily: 'Figtree_600SemiBold', fontSize: 14, lineHeight: 20, marginTop: 6,
  },
  dayCard: { marginTop: 18 },
  dayList: { marginTop: 8, gap: 8 },
  // Each thing of the day on its own soft ground inside the card.
  todayHead: {
    flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', paddingHorizontal: 2,
  },
  todayTitle: { color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 17 },
  todayLink: { color: ui.orangeText, fontFamily: 'Figtree_700Bold', fontSize: 13 },
  // Each thing of the day is a card of its own on the page (direction A).
  dayRow: {
    minHeight: 62, flexDirection: 'row', alignItems: 'center', gap: 12,
    paddingHorizontal: 12, paddingVertical: 9, borderRadius: 16,
    backgroundColor: ui.card, borderWidth: 1, borderColor: ui.line,
  },
  dayTile: { width: 40, height: 40, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  dayRowTitle: { color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 15, lineHeight: 20 },
  // A finished row: dimmed and crossed out, where it happened in the day.
  dayRowFinished: { opacity: 0.62 },
  dayRowDone: { textDecorationLine: 'line-through' },
  nowLine: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 4 },
  nowLabel: { color: ui.orangeText, fontFamily: 'Figtree_800ExtraBold', fontSize: 11.5, letterSpacing: 1 },
  nowRule: { flex: 1, height: 2, borderRadius: 1, backgroundColor: ui.orange },
  dayRowMeta: {
    color: ui.muted, fontFamily: 'Figtree_600SemiBold', fontSize: 13, lineHeight: 18, marginTop: 1,
    fontVariant: ['tabular-nums'],
  },
  pastBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    borderRadius: 16,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginTop: 10,
  },
  alertDotChat: { backgroundColor: '#4C8DFF' },
  alertCount: {
    minWidth: 22, height: 22, borderRadius: 11, paddingHorizontal: 6,
    alignItems: 'center', justifyContent: 'center', backgroundColor: '#4C8DFF',
  },
  alertCountText: { color: '#fff', fontFamily: 'Figtree_800ExtraBold', fontSize: 12 },
  pastBannerText: { flex: 1, fontFamily: 'Figtree_600SemiBold', fontSize: 12.5, lineHeight: 17 },
  pastBtn: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 9999 },
  pastBtnText: { fontFamily: 'Figtree_700Bold', fontSize: 12.5 },
  emptyScanBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    marginTop: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 9999,
    borderWidth: 1,
  },
  emptyScanText: { fontFamily: 'Figtree_700Bold', fontSize: 13 },
  detailSheet: { backgroundColor: ui.card, borderTopLeftRadius: 30, borderTopRightRadius: 30, borderWidth: 1, borderColor: ui.line, padding: 24, paddingBottom: 110 },
  alertRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 14, borderTopWidth: 1, borderTopColor: ui.line, marginTop: 4 },
  alertDot: { width: 9, height: 9, borderRadius: 99, backgroundColor: ui.orange, flexShrink: 0 },
  alertRowTitle: { color: ui.text, fontFamily: 'Figtree_700Bold', fontSize: 15.5 },
  alertRowMeta: { color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 13, marginTop: 2 },
  alertsEmpty: { alignItems: 'center', gap: 12, paddingVertical: 34 },
  alertsEmptyText: { color: ui.muted, fontFamily: 'Figtree_600SemiBold', fontSize: 15 },
  detailHeader: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 },
  detailTitle: { flex: 1, color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 24, lineHeight: 30, letterSpacing: -0.4 },
  closeBtn: { width: 42, height: 42, borderRadius: 9999, borderWidth: 1, borderColor: ui.line, backgroundColor: ui.soft, alignItems: 'center', justifyContent: 'center' },
  detailMetaRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 14 },
  whenCard: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 16, paddingHorizontal: 15, paddingVertical: 13, borderRadius: 16, backgroundColor: ui.orangeSoft, borderWidth: 1, borderColor: ui.orange + '40' },
  whenText: { color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 16, letterSpacing: -0.2 },
  whenPill: { marginLeft: 'auto', backgroundColor: ui.orange + '22', borderRadius: 99, paddingHorizontal: 10, paddingVertical: 4 },
  whenPillText: { color: ui.orangeText, fontFamily: 'Figtree_700Bold', fontSize: 12.5 },
  detailChip: { flexDirection: 'row', alignItems: 'center', gap: 11, marginTop: 10, paddingHorizontal: 15, paddingVertical: 13, borderRadius: 16, backgroundColor: ui.soft, borderWidth: 1, borderColor: ui.line },
  detailChipText: { flex: 1, color: ui.text, fontFamily: 'Figtree_600SemiBold', fontSize: 14 },
  detailMetaText: { flex: 1, color: ui.muted, fontFamily: 'Figtree_600SemiBold', fontSize: 15, lineHeight: 21 },
  detailBody: { marginTop: 16, gap: 10 },
  detailDescription: { color: ui.text, fontFamily: 'Figtree_500Medium', fontSize: 16, lineHeight: 24 },
  completeBtn: { marginTop: 16, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 9, minHeight: 54, borderRadius: 99, backgroundColor: ui.orangeDeep },
  completeBtnText: { color: '#FFFFFF', fontFamily: 'Figtree_800ExtraBold', fontSize: 16 },
  rescheduleLabel: { color: ui.muted, fontFamily: 'Figtree_700Bold', fontSize: 12, letterSpacing: 0.4, textTransform: 'uppercase', marginTop: 22, marginBottom: 9 },
  rescheduleRow: { flexDirection: 'row', gap: 8 },
  rescheduleChip: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5, paddingVertical: 11, borderRadius: 14, backgroundColor: ui.orangeSoft, borderWidth: 1, borderColor: ui.orange + '30' },
  rescheduleChipText: { color: ui.orangeText, fontFamily: 'Figtree_700Bold', fontSize: 12.5 },
  container: {
    flex: 1,
    backgroundColor: ui.bg,
  },
  scroll: {
    paddingTop: 12,
  },
  page: {
    width: '100%',
    alignSelf: 'center',
  },
  brand: {
    color: ui.orangeText,
    fontFamily: 'Figtree_800ExtraBold',
    fontSize: 13,
    letterSpacing: 1.6,
    textTransform: 'uppercase',
    marginTop: 2,
    marginBottom: 4,
  },
  topMetaRow: {
    minHeight: 42,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 2,
  },
  topActions: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  portraitWrap: { minWidth: 42, minHeight: 42, alignItems: 'center', justifyContent: 'center', gap: 2, paddingTop: 4 },
  portraitLabel: { fontFamily: 'Figtree_700Bold', fontSize: 10, color: ui.muted, letterSpacing: 0.2 },
  portraitGear: {
    position: 'absolute', right: -5, bottom: -4, width: 17, height: 17, borderRadius: 9,
    backgroundColor: ui.card, borderWidth: 1, borderColor: ui.line,
    alignItems: 'center', justifyContent: 'center',
  },
  bellWrap: {
    width: 42,
    height: 42,
    alignItems: 'center',
    justifyContent: 'center',
  },
  bellBadge: {
    position: 'absolute',
    top: 2,
    right: 3,
    minWidth: 19,
    height: 19,
    borderRadius: 99,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: ui.orangeDeep,
    paddingHorizontal: 5,
  },
  bellBadgeText: {
    color: '#FFFFFF',
    fontFamily: 'Figtree_800ExtraBold',
    fontSize: 11,
  },
  heroTitle: {
    color: ui.text,
    // Playfair carries the brand voice from the landing into the app — the
    // greeting is the one place it earns the premium display face.
    fontFamily: 'PlayfairDisplay_700Bold',
    fontSize: 28,
    lineHeight: 34,
    letterSpacing: -0.3,
  },
  seeAllBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    paddingVertical: 11,
    marginTop: 2,
  },
  seeAllText: {
    color: ui.orangeText,
    fontFamily: 'Figtree_700Bold',
    fontSize: 13.5,
  },
  householdRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginTop: 14,
    paddingHorizontal: 14,
    paddingVertical: 13,
    borderRadius: 18,
    backgroundColor: ui.card,
    borderWidth: 1,
    borderColor: ui.line,
  },
  householdIcon: {
    width: 34,
    height: 34,
    borderRadius: 11,
    backgroundColor: ui.mint,
    alignItems: 'center',
    justifyContent: 'center',
  },
  householdTitle: {
    color: ui.text,
    fontFamily: 'Figtree_800ExtraBold',
    fontSize: 15.5,
  },
  householdSub: {
    color: ui.muted,
    fontFamily: 'Figtree_500Medium',
    fontSize: 12.5,
    marginTop: 1,
  },
  householdCount: {
    minWidth: 22,
    height: 22,
    borderRadius: 9999,
    paddingHorizontal: 6,
    backgroundColor: ui.orangeSoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  householdCountText: {
    color: ui.orangeText,
    fontFamily: 'Figtree_800ExtraBold',
    fontSize: 12,
  },
  // Slim quick-capture bar (replaced the tall Add/Photo card).
  addBar: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: ui.card,
    borderWidth: 1,
    borderColor: ui.line,
    borderRadius: 14,
    paddingLeft: 12,
    paddingRight: 4,
    marginBottom: 12,
  },
  addBarMain: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 12, paddingLeft: 12 },
  // No marginLeft here: PressScale copies layout keys onto its inner
  // Animated.View as well as the Pressable, so a margin on it is applied
  // twice. The bar carries the inset instead.
  addBarPlus: { width: 30, height: 30, borderRadius: 9, backgroundColor: ui.orange, alignItems: 'center', justifyContent: 'center' },
  addBarText: { flex: 1, color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 14 },
  // The bar is a field now. Same height and rhythm as the button it replaced,
  // so the Feed does not shift under anyone who knew where it was.
  addBarInput: {
    // minWidth 0 because a flex child on web defaults to min-width:auto, and
    // an <input> reports a content-based minimum. Without it the field refuses
    // to shrink on a narrow phone and shoves the mic off the right edge.
    flex: 1, minWidth: 0, color: ui.text, fontFamily: 'Figtree_500Medium', fontSize: 14,
    paddingVertical: 12, paddingLeft: 10, paddingRight: 4,
  },
  addBarSend: {
    width: 32, height: 32, borderRadius: 999, marginRight: 6,
    backgroundColor: ui.orange, alignItems: 'center', justifyContent: 'center',
  },
  captureCard: {
    borderRadius: 22,
    backgroundColor: ui.card,
    borderWidth: 1,
    borderColor: ui.line,
    padding: 12,
    marginBottom: 12,
    shadowColor: '#000000',
    shadowOpacity: 0.06,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 8 },
    elevation: 2,
  },
  captureInput: {
    minHeight: 42,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginBottom: 9,
  },
  plusSoft: {
    width: 40,
    height: 40,
    borderRadius: 13,
    backgroundColor: ui.orangeSoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  capturePlaceholder: {
    flex: 1,
    color: ui.muted,
    fontFamily: 'Figtree_600SemiBold',
    fontSize: 15,
  },
  captureActions: {
    flexDirection: 'row',
    gap: 8,
  },
  actionPill: {
    flexShrink: 1,
    minWidth: 0,
    flex: 1,
    height: 40,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: ui.line,
    backgroundColor: ui.soft,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
  },
  actionPillAccent: {
    borderWidth: 0,
    backgroundColor: ui.orangeDeep,
  },
  actionDot: {
    width: 26,
    height: 26,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionPillText: {
    color: ui.text,
    fontFamily: 'Figtree_700Bold',
    fontSize: 14,
  },
  actionPillAccentText: {
    color: '#FFFFFF',
    fontFamily: 'Figtree_800ExtraBold',
    fontSize: 14,
  },
  alertBanner: {
    minHeight: 72,
    borderRadius: 22,
    borderWidth: 1,
    borderColor: 'rgba(245,101,25,0.30)',
    backgroundColor: ui.orangeSoft,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginBottom: 18,
  },
  alertIcon: {
    width: 42,
    height: 42,
    borderRadius: 99,
    backgroundColor: ui.orangeDeep,
    alignItems: 'center',
    justifyContent: 'center',
  },
  alertText: {
    flex: 1,
    color: ui.text,
    fontFamily: 'Figtree_800ExtraBold',
    fontSize: 14,
    lineHeight: 20,
  },
  listCard: {
    overflow: 'hidden',
    borderRadius: 24,
    backgroundColor: ui.card,
    borderWidth: 1,
    borderColor: ui.line,
    shadowColor: '#000000',
    shadowOpacity: 0.06,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 8 },
    elevation: 2,
  },
  taskBody: {
    flex: 1,
    minWidth: 0,
  },
  emptyBox: {
    minHeight: 150,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 22,
    gap: 8,
  },
  emptyTitle: {
    color: ui.text,
    fontFamily: 'Figtree_800ExtraBold',
    fontSize: 17,
    textAlign: 'center',
  },
  emptySub: {
    color: ui.muted,
    fontFamily: 'Figtree_500Medium',
    fontSize: 13,
    lineHeight: 19,
    textAlign: 'center',
  },
  footerSnapshot: {
    marginTop: 14,
    alignItems: 'center',
  },
  footerSnapshotText: {
    color: ui.muted,
    fontFamily: 'Figtree_700Bold',
    fontSize: 12,
  },
  roomRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 12,
  },
  roomChip: {
    paddingHorizontal: 13,
    paddingVertical: 8,
    borderRadius: 99,
    backgroundColor: ui.card,
    borderWidth: 1,
    borderColor: ui.line,
  },
  // orangeDeep, not the brand orange: this chip carries white text, and white
  // on #F56519 reads at 3.11:1.
  roomChipOn: { backgroundColor: ui.orangeDeep, borderColor: ui.orangeDeep },
  roomChipText: { color: ui.muted, fontFamily: 'Figtree_700Bold', fontSize: 13, maxWidth: 140 },
  roomChipTextOn: { color: '#FFFFFF' },
  // An in-list group header, not a card: the hand-off group lives inside the
  // task list now, so it needs a label with the weight of a section marker
  // rather than the chrome of a container.
  // A quieter twin of handedHeader: same alignment so the two read as siblings,
  // muted rather than orange so it labels without competing with the section
  // that carries the emphasis.
  restTitle: {
    color: ui.muted, fontFamily: 'Figtree_800ExtraBold', fontSize: 11.5,
    letterSpacing: 0.8, textTransform: 'uppercase',
    paddingHorizontal: 14, paddingTop: 14, paddingBottom: 6,
  },
  handedHeader: {
    flexDirection: 'row', alignItems: 'center', gap: 7,
    paddingHorizontal: 14, paddingTop: 12, paddingBottom: 6,
  },
  handedTitle: {
    flex: 1, color: ui.orangeText, fontFamily: 'Figtree_800ExtraBold',
    fontSize: 11.5, letterSpacing: 0.8, textTransform: 'uppercase',
  },
  handedCount: {
    color: ui.orangeText, fontFamily: 'Figtree_800ExtraBold', fontSize: 11.5,
    backgroundColor: ui.orangeSoft, paddingHorizontal: 8, paddingVertical: 2,
    borderRadius: 999, overflow: 'hidden',
  },
  activityCard: {
    backgroundColor: ui.card, borderRadius: 18, borderWidth: 1, borderColor: ui.line,
    padding: 14, gap: 10, marginBottom: 12,
  },
  activityHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  activityTitle: { color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 15, letterSpacing: -0.2 },
  activityRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 9 },
  activityDot: {
    width: 6, height: 6, borderRadius: 3, backgroundColor: ui.mintText,
    marginTop: 7, flex: 0,
  },
  activityText: { flex: 1, color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 13, lineHeight: 18 },
  activityActor: { color: ui.text, fontFamily: 'Figtree_700Bold' },
  activityWhen: { color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 11, marginTop: 2 },
  activityPrivate: { color: ui.orangeText, fontFamily: 'Figtree_600SemiBold', fontSize: 11 },
  activityRemove: { padding: 4, marginLeft: 2 },
  notesHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 8,
    paddingVertical: 4,
  },
  notesHeaderText: {
    flex: 1,
    color: ui.text,
    fontFamily: 'Figtree_800ExtraBold',
    fontSize: 16,
  },
  notesBadge: {
    color: ui.muted,
    fontFamily: 'Figtree_700Bold',
    fontSize: 13,
  },
  notesCard: {
    borderRadius: 20,
    backgroundColor: ui.card,
    borderWidth: 1,
    borderColor: ui.line,
    padding: 14,
    marginBottom: 14,
    gap: 10,
  },
  noteInputRow: {
    flexDirection: 'row',
    gap: 8,
    alignItems: 'center',
  },
  noteInput: {
    flex: 1,
    borderWidth: 1,
    borderColor: ui.line,
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontFamily: 'Figtree_500Medium',
    fontSize: 14,
    color: ui.text,
    backgroundColor: ui.soft,
  },
  noteSendBtn: {
    width: 38,
    height: 38,
    borderRadius: 12,
    backgroundColor: ui.orangeDeep,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // --- addressed notes -------------------------------------------------
  noteForRow: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingRight: 4 },
  noteForLabel: { color: ui.muted, fontFamily: 'Figtree_700Bold', fontSize: 12.5, marginRight: 2 },
  // 36 tall inside a scroller, so the row stays a row. The strip's own button
  // is the 44 one, because that is the tap that commits to something.
  noteChip: {
    flexDirection: 'row', alignItems: 'center', gap: 6, height: 36,
    paddingHorizontal: 12, borderRadius: 9999,
    backgroundColor: ui.soft, borderWidth: 1, borderColor: ui.line,
  },
  noteChipOn: { backgroundColor: ui.orangeSoft, borderColor: ui.orange, borderWidth: 1.5 },
  noteChipText: { color: ui.muted, fontFamily: 'Figtree_600SemiBold', fontSize: 13, maxWidth: 110 },
  noteChipTextOn: { color: ui.orangeText, fontFamily: 'Figtree_700Bold' },
  noteMetaRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 4, flexWrap: 'wrap' },
  notePill: { flexDirection: 'row', alignItems: 'center', gap: 4, height: 22, paddingHorizontal: 8, borderRadius: 9999 },
  notePillText: { fontFamily: 'Figtree_700Bold', fontSize: 11, maxWidth: 190 },
  noteStrip: {
    borderRadius: 22, borderWidth: 1, borderColor: 'rgba(90,72,232,0.30)',
    backgroundColor: ui.lavender, padding: 14, gap: 12, marginBottom: 14,
  },
  noteStripHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  noteStripWho: { color: ui.lavenderText, fontFamily: 'Figtree_800ExtraBold', fontSize: 13.5 },
  noteStripWhen: { color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 12, marginTop: 1 },
  noteStripText: { color: ui.text, fontFamily: 'Figtree_600SemiBold', fontSize: 15, lineHeight: 21 },
  noteStripFoot: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  noteAckBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7,
    height: 44, paddingHorizontal: 18, borderRadius: 9999, backgroundColor: ui.mintText,
  },
  noteAckText: { color: '#FFFFFF', fontFamily: 'Figtree_700Bold', fontSize: 14.5 },
  noteStripHint: { flex: 1, color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 12, lineHeight: 16 },
  noteRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    paddingVertical: 6,
    borderTopWidth: 1,
    borderTopColor: ui.line,
  },
  noteText: {
    color: ui.text,
    fontFamily: 'Figtree_600SemiBold',
    fontSize: 14,
    lineHeight: 20,
  },
  noteMeta: {
    color: ui.muted,
    fontFamily: 'Figtree_500Medium',
    fontSize: 12,
    marginTop: 2,
  },
  noteEmpty: {
    color: ui.muted,
    fontFamily: 'Figtree_500Medium',
    fontSize: 13,
    textAlign: 'center',
    paddingVertical: 8,
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 18,
    marginBottom: 8,
    paddingVertical: 4,
  },
  sectionHeaderText: {
    flex: 1,
    color: ui.text,
    fontFamily: 'Figtree_800ExtraBold',
    fontSize: 16,
  },
  urgentBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginBottom: 3,
  },
  urgentText: {
    color: ui.danger,
    fontFamily: 'Figtree_800ExtraBold',
    fontSize: 11,
  },
  boardUnread: {
    backgroundColor: ui.orangeDeep, borderRadius: 999,
    paddingHorizontal: 9, paddingVertical: 3, minWidth: 22, alignItems: 'center',
  },
  boardUnreadText: { color: '#FFFFFF', fontFamily: 'Figtree_800ExtraBold', fontSize: 11 },
  boardRowNew: {
    marginHorizontal: -8, paddingHorizontal: 8, borderRadius: 12,
    backgroundColor: ui.orangeSoft,
  },
  boardTagRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 3 },
  boardNewTag: { backgroundColor: ui.orangeDeep, borderRadius: 999, paddingHorizontal: 7, paddingVertical: 2 },
  boardNewTagText: { color: '#FFFFFF', fontFamily: 'Figtree_800ExtraBold', fontSize: 9.5, letterSpacing: 0.4, textTransform: 'uppercase' },
  reportCard: {
    borderRadius: 20,
    backgroundColor: ui.card,
    borderWidth: 1,
    borderColor: ui.line,
    padding: 16,
    marginBottom: 14,
  },
  reportGrid: {
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  reportCell: {
    flex: 1,
    alignItems: 'center',
  },
  reportNum: {
    color: ui.text,
    fontFamily: 'Figtree_800ExtraBold',
    fontSize: 22,
    lineHeight: 26,
  },
  reportLabel: {
    color: ui.muted,
    fontFamily: 'Figtree_600SemiBold',
    fontSize: 11,
    marginTop: 2,
  },
  reportSpent: {
    marginTop: 12,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: ui.line,
    alignItems: 'center',
  },
  reportSpentText: {
    color: ui.orangeText,
    fontFamily: 'Figtree_700Bold',
    fontSize: 14,
  },
  reportUpcoming: {
    marginTop: 10,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: ui.line,
  },
  reportUpLabel: {
    color: ui.muted,
    fontFamily: 'Figtree_800ExtraBold',
    fontSize: 12,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginBottom: 4,
  },
  reportUpItem: {
    color: ui.text,
    fontFamily: 'Figtree_500Medium',
    fontSize: 13,
    lineHeight: 20,
  },
});
