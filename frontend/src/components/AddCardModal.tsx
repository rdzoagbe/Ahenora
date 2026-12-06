import React, { useEffect, useState } from 'react';
import {
  Modal,
  useWindowDimensions,
  View,
  Text,
  TextInput,
  StyleSheet,
  ScrollView,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  Keyboard,
  Alert,
} from 'react-native';
import { AlertTriangle, CalendarClock, X, FileSignature, Mail, ListTodo, Repeat, Bell, Sparkles, Cake, School, Stethoscope, Plane, Check, DoorOpen } from 'lucide-react-native';
import { BlurView } from 'expo-blur';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { PressScale } from './PressScale';
import DateTimePickerSheet from './DateTimePickerSheet';
import { useUI } from './Kit';
import { formatCompactDue, toLocalDateInput, toLocalTimeInput } from '../utils/date';
import { useStore } from '../store';
import { detectDateTime } from '../dateParse';
import { ROOMS } from '../rooms';
import { Card, api, CardType, FamilyMember, Recurrence, Room } from '../api';
import { apiErrorText } from '../apiError';
import { logger } from '../logger';
import { sharingPayload, sharingIsIncomplete, shareModeOf, ShareMode } from '../sharing';
import { CARD_ICONS, glyphFor } from '../cardIcons';

interface VoiceDraft {
  transcript: string;
  type: CardType;
  title: string;
  description: string;
  assignee: string;
  due_date?: string | null;
  image_base64?: string | null;
  vault_category?: string;
  save_to_vault?: boolean;
  /** Set by the document scan: this is something happening at a time. */
  is_event?: boolean;
  /** When the document itself stops being valid, not when to act on it. */
  expires_on?: string | null;
  /** Where it happens, when the document says so. */
  location?: string | null;
  /** The server's icon guess for the draft's title (cardIcons.ts key). */
  icon?: string | null;
}

interface Props {
  visible: boolean;
  onClose: () => void;
  onCreated: () => void;
  initialSource?: 'MANUAL' | 'VOICE' | 'CAMERA';
  initialDraft?: VoiceDraft | null;
  /**
   * The card being edited, or null to create a new one. Editing reuses this
   * screen rather than getting one of its own: every field a card has already
   * lives here, and a second copy would drift from this one the first time
   * either changed. Until now a card could not be corrected at all - a typo in
   * a title, a date that moved, the wrong person - short of deleting it and
   * starting again, which took its history with it.
   */
  editCard?: Card | null;
}

const TYPES: { key: CardType; labelKey: string; color: string; icon: any }[] = [
  // The brand's tile inks (sage, brick, plum, sand, sky, orange, teal): each
  // reads at 4.5:1 or better on white, and on its own tint (colour + '22').
  { key: 'TASK', labelKey: 'task', color: '#2E7852', icon: ListTodo },
  { key: 'SIGN_SLIP', labelKey: 'sign_slip', color: '#AE2F27', icon: FileSignature },
  { key: 'RSVP', labelKey: 'rsvp', color: '#843C79', icon: Mail },
  { key: 'BIRTHDAY', labelKey: 'type_birthday', color: '#7C5E16', icon: Cake },
  { key: 'SCHOOL', labelKey: 'type_school', color: '#2F5A96', icon: School },
  { key: 'APPOINTMENT', labelKey: 'type_appointment', color: '#B0450B', icon: Stethoscope },
  { key: 'VACATION', labelKey: 'type_vacation', color: '#2A6F72', icon: Plane },
];

// yearly was missing, so a birthday added by hand fired once and never came
// back. The server has always understood it — calendar import creates yearly
// cards — but there was no way to choose it, and PATCH refused it, which is
// why an imported birthday could not even be edited.
const RECURRENCES: Recurrence[] = ['none', 'daily', 'weekly', 'monthly', 'yearly'];
const REMINDERS: { mins: number; key: string }[] = [
  { mins: 0, key: 'rem_none' },
  { mins: 15, key: 'rem_15' },
  { mins: 60, key: 'rem_60' },
  { mins: 1440, key: 'rem_1440' },
];

export function AddCardModal({
  visible,
  onClose,
  onCreated,
  initialSource = 'MANUAL',
  initialDraft = null,
  editCard = null,
}: Props) {
  const { t, theme, lang } = useStore();
  const ui = useUI();
  const insets = useSafeAreaInsets();
  // A 360x640 Android phone gets 300px of form for 827px of content: the
  // DESCRIPTION label is cut in half by the footer and five of the eight
  // sections are below the fold. Reported by a user, reproduced at that size.
  //
  // The footer is what eats it — Save and Cancel stacked are ~126px, and they
  // cannot go side by side: the comment on the footer records that flex-pair
  // rows failed to paint their labels on some Android renderers.
  //
  // So on a short screen the Cancel button goes instead. It is the redundant
  // one — the header already carries an X that does the same thing — and
  // removing a control cannot reintroduce a rendering bug the way adding a row
  // would. The sheet also gets closer to the top and loses some padding.
  const { height: windowHeight } = useWindowDimensions();
  const shortScreen = windowHeight < 700;
  const [type, setType] = useState<CardType>('TASK');
  const [title, setTitle] = useState('');
  const [desc, setDesc] = useState('');
  const [assignee, setAssignee] = useState('');
  // Shared unless you say otherwise. The old default was private, which meant
  // the + button produced something nobody else could see or be told about.
  const [shared, setShared] = useState(true);
  // Set when picking a person flips a "Just me" card to shared, so the change
  // is announced rather than silently applied behind the toggle.
  const [sharedByAssignee, setSharedByAssignee] = useState(false);
  // 'everyone' | 'me' | 'chosen' — `shared` above stays the household flag the
  // rest of this sheet reads; 'chosen' narrows it to the people picked.
  const [shareMode, setShareMode] = useState<ShareMode>('everyone');
  const [chosenIds, setChosenIds] = useState<string[]>([]);
  // What the card is about. `undefined` is "nobody chose, let the server
  // guess from the title" — the common case, and the one that keeps the icon
  // following the title on later edits. `null` is a person saying "no icon",
  // which sticks. A key is a person's pick, which also sticks.
  const [iconChoice, setIconChoice] = useState<string | null | undefined>(undefined);
  // The server's live reading of the title, shown until somebody chooses.
  const [iconGuess, setIconGuess] = useState<string | null>(null);
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const [recurrence, setRecurrence] = useState<Recurrence>('none');
  // '' is a real value here, not "unset": most cards are not in a room at all.
  const [room, setRoom] = useState<Room | ''>('');
  const [reminderMins, setReminderMins] = useState<number>(15);
  // Whether the person actually chose the reminder, as opposed to inheriting
  // the default. A repeating task is where that difference bites: the reminder
  // rides every occurrence for ever, and the picker sits at the bottom of a
  // scroll nobody reaches. Reported by a household whose notification "kept
  // coming back" — it was doing exactly what it was told, by nobody.
  const [reminderTouched, setReminderTouched] = useState(false);
  const [confirmRepeat, setConfirmRepeat] = useState(false);
  // A task without a date is a note. The picker existed but nothing wired
  // it in — manually created cards could never appear on the calendar or
  // remind anyone.
  const [dueDate, setDueDate] = useState<string | null>(null);
  // Whether the time on that date was PICKED, or is just where the card had to
  // sit. Only a card with a chosen time takes part in the clash warning — a
  // household's undated tasks all default to the same hour, so without this
  // every one of them would look like a conflict with every other.
  const [timeChosen, setTimeChosen] = useState(false);
  const [showDuePicker, setShowDuePicker] = useState(false);
  const [saving, setSaving] = useState(false);
  const [suggestedAssignee, setSuggestedAssignee] = useState<string>('');
  const [suggestLoading, setSuggestLoading] = useState(false);
  const [members, setMembers] = useState<FamilyMember[]>([]);
  // Smart layer (Phase 2), all additive: a typed-date → Calendar suggestion
  // and a vault/appointment "save as a note" escape.
  const [dateSuggest, setDateSuggest] = useState<{ date: Date; label: string; timeChosen: boolean } | null>(null);
  // The exact title text a suggestion was dismissed for — so the same chip
  // does not pop straight back up for text the user already declined.
  const [dismissedFor, setDismissedFor] = useState<string>('');
  // Mirrors whether this draft is headed for the Vault. Seeded from the scan
  // draft so existing behaviour is unchanged; the "save as note" button can
  // flip it off to redirect a mis-routed scan.
  const [saveToVault, setSaveToVault] = useState(false);

  useEffect(() => {
    if (!visible) return;
    api.familyMembers().then(setMembers).catch(() => setMembers([]));
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    if (assignee.trim()) { setSuggestedAssignee(''); return; }
    const trimmed = title.trim();
    if (trimmed.length < 8) { setSuggestedAssignee(''); return; }
    setSuggestLoading(true);
    const handle = setTimeout(async () => {
      try {
        const res = await api.aiAssign(trimmed, desc, type);
        if (res.assignee) setSuggestedAssignee(res.assignee);
        else setSuggestedAssignee('');
      } catch {
        setSuggestedAssignee('');
      } finally {
        setSuggestLoading(false);
      }
    }, 700);
    return () => clearTimeout(handle);
  }, [title, desc, type, assignee, visible]);

  useEffect(() => {
    if (visible) {
      setSharedByAssignee(false);
      if (editCard) {
        // Editing: every field starts from the card as it stands, including
        // whether it is shared, so saving without touching anything changes
        // nothing.
        setType((editCard.type as CardType) || 'TASK');
        setTitle(editCard.title || '');
        setDesc(editCard.description || '');
        setAssignee(editCard.assignee || '');
        setDueDate(editCard.due_date || null);
        setShared(editCard.shared !== false);
        setShareMode(shareModeOf(editCard));
        // Recurrence and the reminder are part of the card too. They were being
        // reset to the create-defaults ('none' / 15 min) below, so editing only
        // a title silently stopped a weekly chore recurring and changed its
        // reminder — the opposite of "saving without touching anything changes
        // nothing." Load them from the card, and let the defaults apply to new
        // cards only.
        setRecurrence(editCard.recurrence || 'none');
        setReminderMins(editCard.reminder_minutes ?? 15);
        // Loaded from the card like recurrence and the reminder above, and for
        // the same reason: a field reset to its create-default on edit is a
        // field that silently erases itself whenever somebody fixes a typo.
        setRoom((editCard.room as Room) || '');
        // Same reason again: reset to the create-default, a card whose time
        // WAS chosen would quietly stop taking part in the clash warning the
        // first time somebody fixed its title.
        setTimeChosen(editCard.time_set === true);
        setSaveToVault(false);
        // The icon the card has now, whether guessed or chosen. Sent back
        // only if this edit changes it, so a guessed icon stays a guess and
        // keeps following the title.
        setIconGuess(editCard.icon ?? null);
      } else if (initialDraft) {
        setType(initialDraft.type);
        setTitle(initialDraft.title);
        setDesc(initialDraft.description || '');
        setAssignee(initialDraft.assignee || '');
        setDueDate(initialDraft.due_date || null);
        // A scan proposes a date it read off a document. Whether that carried
        // a clock time is the server's reading, not a person's choice, so it
        // does not count as one until somebody opens the picker.
        setTimeChosen(false);
        setRoom('');
        // A scan or voice draft arrives with the server's guess already on it.
        setIconGuess(initialDraft.icon ?? null);
        // A scan draft that came with a vault category and image is the only
        // thing that lands in the Vault — mirror the same condition handleSave
        // used to compute inline, so nothing about the vault path changes.
        setSaveToVault(
          initialSource === 'CAMERA' &&
          !!initialDraft.image_base64 &&
          !!initialDraft.vault_category &&
          initialDraft.save_to_vault !== false,
        );
      } else {
        setType('TASK');
        setTitle('');
        setDesc('');
        setAssignee('');
        setRoom('');
        setTimeChosen(false);
        setSaveToVault(false);
        setIconGuess(null);
      }
      setIconChoice(undefined);
      setIconPickerOpen(false);
      if (!editCard) { setShared(true); setShareMode('everyone'); setChosenIds([]); }
      setDateSuggest(null);
      setDismissedFor('');
      // Defaults for a NEW card only — an edit already loaded these from the
      // card above, and resetting them here is what wiped a recurring card's
      // schedule. Default to a 15-minute reminder rather than none: a dated
      // event with no reminder is the "I never got a heads-up" complaint. It
      // only fires when the card has a due date, and the picker still offers
      // None for anyone who wants silence.
      if (!editCard) {
        setRecurrence('none');
        setReminderMins(15);
      }
    }
  }, [visible, initialDraft, initialSource, editCard]);

  // Watch the title for a clear date/time cue. Conservative by design — it
  // returns null on ordinary text, so the chip stays hidden for most cards.
  useEffect(() => {
    const trimmed = title.trim();
    if (!trimmed) { setDateSuggest(null); return; }
    setDateSuggest(detectDateTime(trimmed, lang));
  }, [title, lang]);

  const showDateChip =
    !!dateSuggest && type !== 'APPOINTMENT' && title.trim() !== dismissedFor;

  const acceptDateSuggestion = () => {
    if (!dateSuggest) return;
    setType('APPOINTMENT');
    setDueDate(dateSuggest.date.toISOString());
    // "at 3pm" is a chosen time; "tomorrow" is a day with a default hour.
    setTimeChosen(dateSuggest.timeChosen);
  };

  // A scanned document the model read as something happening at a time, with a
  // date to go with it. The server decides this (`is_event`) so the rule lives
  // in one place and is tested; the sheet only asks whether this is that case
  // and whether we are creating rather than editing.
  // --- What else is already happening around then -------------------------
  //
  // Asked only when the time was actually chosen. Every dated card carries a
  // clock time because it has to sit somewhere, so a window drawn around any
  // card with a date would put "book the dentist" and "buy milk" inside each
  // other's — and a warning that fires on ordinary tasks is worth nothing by
  // the end of the week.
  const [clashes, setClashes] = useState<Card[]>([]);

  useEffect(() => {
    if (!dueDate || !timeChosen) { setClashes([]); return; }
    let cancelled = false;
    // Debounced: the picker can emit several times while somebody settles on
    // a time, and this is a hint, not something to hammer the server for.
    const id = setTimeout(async () => {
      try {
        const found = await api.conflicts(dueDate, true, editCard?.card_id);
        if (!cancelled) setClashes(found);
      } catch {
        // Silent. A hint that could not load must never stand between a
        // parent and saving the thing they came here to save.
        if (!cancelled) setClashes([]);
      }
    }, 350);
    return () => { cancelled = true; clearTimeout(id); };
  }, [dueDate, timeChosen, editCard?.card_id]);

  // The cake appears as somebody types "birthday". Asked of the server, not
  // guessed here, so the icon shown before saving is the icon saved. Skipped
  // while a person's choice stands, and on an edit whose title is unchanged,
  // where the card's own icon (possibly chosen by somebody) is the answer.
  const trimmedTitle = title.trim();
  const titleUnchanged = !!editCard && trimmedTitle === (editCard.title || '').trim();
  useEffect(() => {
    if (!visible || iconChoice !== undefined || titleUnchanged || trimmedTitle.length < 3) return;
    let cancelled = false;
    const id = setTimeout(async () => {
      try {
        const found = await api.guessCardIcon(trimmedTitle, type);
        if (!cancelled) setIconGuess(found.icon ?? null);
      } catch {
        // Silent: the server guesses again on save, and a hint that could
        // not load must never stand between a parent and saving.
      }
    }, 350);
    return () => { cancelled = true; clearTimeout(id); };
  }, [visible, trimmedTitle, type, iconChoice, titleUnchanged]);

  const liveGuess = titleUnchanged ? (editCard?.icon ?? null) : trimmedTitle.length < 3 ? null : iconGuess;
  const shownIcon = iconChoice !== undefined ? iconChoice : liveGuess;
  const shownGlyph = glyphFor(shownIcon);

  // An edit shows the same chips it was saved with: the card carries user
  // ids, the chips are member rows, and the rows arrive on their own clock.
  useEffect(() => {
    const picked = editCard?.chosen_visible_to;
    if (!picked || !picked.length || members.length === 0) return;
    setChosenIds(members.filter((m) => m.user_id && picked.includes(m.user_id) && !m.is_me).map((m) => m.member_id));
  }, [editCard, members]);

  const stagesAsEvent = !editCard && !!initialDraft?.is_event && !!dueDate;

  // Where this card will land, for the one-line destination hint.
  const destKey =
    stagesAsEvent || type === 'APPOINTMENT'
      ? 'add_dest_calendar'
      : saveToVault ? 'add_dest_vault' : 'add_dest_feed';

  // A standing commitment nobody made. A one-off reminder is what people
  // want — "I never got a heads-up" is why the default exists — but on a
  // REPEATING task the same default means a notification every occurrence,
  // for ever, chosen by nobody. So this asks, once, and only in that case.
  const needsRepeatConfirmation =
    !editCard && recurrence !== 'none' && reminderMins > 0 && !reminderTouched;

  const handleSave = async () => {
    if (!title.trim()) return;
    if (needsRepeatConfirmation && !confirmRepeat) {
      setConfirmRepeat(true);
      return;
    }
    if (sharingIsIncomplete(shareMode, chosenIds)) {
      Alert.alert(t('addcard_share_choose_title'), t('addcard_share_choose_empty'));
      return;
    }
    // One decision for the card and its vault copy alike.
    const sharing = sharingPayload(shareMode, chosenIds);

    setSaving(true);

    try {
      if (editCard) {
        // Only the fields this screen owns. Status, stars and the card's
        // history are none of its business.
        await api.updateCard(editCard.card_id, {
          type,
          title: title.trim(),
          description: desc.trim(),
          assignee: assignee.trim(),
          due_date: dueDate,
          time_set: timeChosen,
          recurrence,
          reminder_minutes: reminderMins,
          room,
          shared: sharing.shared,
          visible_to_members: sharing.visible_to_members ?? [],
          // Only when this edit chose: "" is "no icon", a key is a pick, and
          // leaving it out keeps a guessed icon following the title.
          ...(iconChoice !== undefined ? { icon: iconChoice ?? '' } : {}),
        } as any);
      } else if (stagesAsEvent) {
        // A scanned appointment does not become a card here. It becomes a
        // CANDIDATE, so the keep-or-share decision is made in one place — the
        // calendar's review list — rather than being asked once in this sheet
        // and again in that one. Nothing lands on the calendar unseen.
        await api.stageScannedEvent({
          title: title.trim(),
          description: desc.trim(),
          due_date: dueDate!,
          type,
          location: initialDraft?.location || null,
          reminder_minutes: reminderMins,
        });
      } else {
        await api.createCard({
          type,
          title: title.trim(),
          description: desc.trim(),
          assignee: assignee.trim(),
          due_date: dueDate,
          time_set: timeChosen,
          source: initialSource,
          image_base64: initialDraft?.image_base64 || null,
          recurrence,
          reminder_minutes: reminderMins,
          room,
          shared: sharing.shared,
          visible_to_members: sharing.visible_to_members,
          ...(iconChoice !== undefined ? { icon: iconChoice ?? '' } : {}),
        } as any);
      }
    } catch (e: any) {
      // The card wasn't created — safe to let the user retry.
      logger.warn('create card error', e);
      // Not `e?.message`. That is `403: {"detail":"..."}` — the status and the
      // raw response body, which is what Roland was shown when he tried to
      // edit one of Keigh's tasks.
      //
      // The only 403 this sheet can produce is the sharing rule, so it gets
      // its own sentence rather than a generic refusal: what cannot change,
      // that the rest of the edit is not lost, and what to do about it. A
      // dialog that says "save failed" and nothing else leaves someone
      // guessing which of the six fields they touched was the problem.
      if ((e as { status?: number })?.status === 403) {
        Alert.alert(t('addcard_sharing_locked_title'), t('addcard_sharing_locked_msg'));
      } else {
        Alert.alert(t('addcard_save_failed_title'),
                    apiErrorText(e, t, 'addcard_save_failed_message'));
      }
      setSaving(false);
      return;
    }

    // The card is created. Close the modal FIRST so a failed vault save can
    // never lead the user to tap Save again and create a duplicate card.
    const wantsVault =
      saveToVault &&
      initialSource === 'CAMERA' &&
      !!initialDraft?.image_base64 &&
      !!initialDraft?.vault_category;

    onCreated();
    onClose();
    setSaving(false);

    if (wantsVault) {
      try {
        await api.createVaultDoc({
          title: title.trim() || initialDraft!.title || t('addcard_scanned_document'),
          // No fallback drawer. "School" used to be the default here, which
          // is how a gas bill was filed with the permission slips; the
          // capture sheet now asks, and nothing reaches the vault without
          // an answer.
          category: initialDraft!.vault_category!,
          image_base64: initialDraft!.image_base64!,
          // The same answer the pills gave for the card. Until now this was
          // omitted, so every scanned document was filed private whatever
          // "Who sees this" said — shared task, hidden paper.
          visibility: sharing.vaultVisibility,
          visible_to_members: sharing.visible_to_members,
          // When the document itself stops being valid — a passport, a policy.
          // /api/vault/expiry-alerts has existed for a while with nothing
          // writing this, so it could only ever report "nothing expiring".
          expiry_date: initialDraft?.expires_on || null,
        });
        // One message covering both halves, because both happened: the paper
        // is filed and the appointment is waiting to be confirmed. Saying only
        // "saved to vault" would hide the half the person has to act on.
        Alert.alert(
          t('addcard_saved_title'),
          stagesAsEvent
            ? t('addcard_saved_vault_and_event_message')
            : t('addcard_saved_vault_message'),
        );
      } catch (e: any) {
        // Card already saved; only the vault copy failed — inform, don't retry.
        logger.warn('vault save error', e);
        Alert.alert(t('addcard_card_saved_title'), t('addcard_vault_failed_message'));
      }
    } else if (stagesAsEvent) {
      // Staged but not filed — a letter worth an appointment but not worth
      // keeping. The person still has to be told where the event went, or it
      // looks like the scan did nothing.
      Alert.alert(t('addcard_saved_title'), t('addcard_saved_event_message'));
    }
  };

  return (
    <Modal visible={visible} animationType="fade" transparent onRequestClose={onClose}>
      <BlurView intensity={50} tint={theme.mode === 'light' ? 'light' : 'dark'} style={StyleSheet.absoluteFill} />
      <View style={[styles.backdrop, { backgroundColor: theme.mode === 'light' ? 'rgba(255,255,255,0.46)' : 'rgba(8,9,16,0.6)' }]} />
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={styles.container}
      >
        {/* Keyboard dismissal must not wrap the sheet: a Touchable around a
            ScrollView claims the JS responder on touch start, and on Android
            that blocks the native scroller — the form froze once it grew
            taller than the screen. Underlay tap + drag-to-dismiss instead. */}
        <Pressable style={StyleSheet.absoluteFill} onPress={Keyboard.dismiss} accessible={false} />
        <View style={[styles.sheet, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder, shadowColor: theme.colors.shadow, paddingBottom: 16 + Math.max(insets.bottom, 14) }, shortScreen && styles.sheetShort]}> 
            <View style={styles.header}>
              <Text style={[styles.heading, { color: theme.colors.text }]}>{editCard ? t('addcard_edit_title') : t('add_card')}</Text>
              <PressScale
                  accessibilityRole="button"
                  accessibilityLabel={t('close')} testID="close-add-card" onPress={onClose} style={[styles.closeBtn, { borderColor: theme.colors.cardBorder }]}> 
                <X color={theme.colors.text} size={18} />
              </PressScale>
            </View>

            <ScrollView style={{ flexShrink: 1 }} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
              {initialDraft?.transcript ? (
                <View style={[styles.transcriptBox, { backgroundColor: theme.colors.accentSoft, borderColor: theme.colors.cardBorder }]}> 
                  <Text style={[styles.transcriptLabel, { color: theme.colors.textMuted }]}>{t('transcript')}</Text>
                  <Text style={[styles.transcriptText, { color: theme.colors.text }]} numberOfLines={3}>
                    &ldquo;{initialDraft.transcript}&rdquo;
                  </Text>
                </View>
              ) : null}

              <Text style={[styles.label, { color: theme.colors.textMuted }]}>{t('choose_type')}</Text>
              <View style={styles.typeRow}>
                {TYPES.map((typ) => {
                  const Icon = typ.icon;
                  const active = type === typ.key;
                  return (
                    <PressScale
                      key={typ.key}
                      testID={`type-${typ.key}`}
                      onPress={() => {
                        setType(typ.key);
                        // A birthday that happens once is not a birthday. The
                        // chip existed and the card still fired a single time,
                        // because yearly could not be chosen — so picking the
                        // type now implies the repeat, and leaving BIRTHDAY
                        // takes it back rather than stranding "yearly" on a
                        // dentist appointment.
                        if (typ.key === 'BIRTHDAY') setRecurrence('yearly');
                        else if (recurrence === 'yearly') setRecurrence('none');
                      }}
                      style={[
                        styles.typeBtn,
                        {
                          borderColor: active ? typ.color : theme.colors.cardBorder,
                          backgroundColor: active ? typ.color + '22' : theme.colors.bgSoft,
                        },
                      ]}
                    >
                      <Icon color={active ? typ.color : theme.colors.textMuted} size={18} />
                      <Text
                        style={[
                          styles.typeLabel,
                          { color: active ? typ.color : theme.colors.textMuted },
                        ]}
                        numberOfLines={1}
                      >
                        {t(typ.labelKey)}
                      </Text>
                    </PressScale>
                  );
                })}
              </View>

              <Text style={[styles.label, { color: theme.colors.textMuted }]}>{t('title')}</Text>
              <View style={styles.titleRow}>
                <PressScale
                  testID="icon-tile"
                  accessibilityRole="button"
                  accessibilityLabel={t('addcard_icon')}
                  accessibilityHint={t('addcard_icon_hint')}
                  onPress={() => setIconPickerOpen((open) => !open)}
                  style={[styles.iconTile, { backgroundColor: theme.colors.bgSoft, borderColor: iconPickerOpen ? theme.colors.accent : theme.colors.cardBorder }]}
                >
                  {shownGlyph ? (
                    <Text style={styles.iconTileGlyph}>{shownGlyph}</Text>
                  ) : (
                    <Sparkles color={theme.colors.textSoft} size={20} />
                  )}
                </PressScale>
                <TextInput
                  testID="input-title"
                  value={title}
                  onChangeText={setTitle}
                  placeholder={t('title')}
                  placeholderTextColor={theme.colors.textSoft}
                  style={[styles.input, styles.titleInput, { color: theme.colors.text, backgroundColor: theme.colors.bgSoft, borderColor: theme.colors.cardBorder }]}
                />
              </View>

              {iconPickerOpen ? (
                <View testID="icon-picker" style={styles.iconPicker}>
                  <Text style={[styles.iconHint, { color: theme.colors.textSoft }]}>{t('addcard_icon_hint')}</Text>
                  <View style={styles.pillRow}>
                    <PressScale
                      testID="icon-none"
                      accessibilityRole="button"
                      onPress={() => { setIconChoice(null); setIconPickerOpen(false); }}
                      style={[styles.pill, { borderColor: theme.colors.cardBorder, backgroundColor: shownIcon === null ? theme.colors.primary : theme.colors.bgSoft }]}
                    >
                      <Text style={[styles.pillText, { color: shownIcon === null ? theme.colors.primaryText : theme.colors.textMuted }]}>
                        {t('addcard_icon_none')}
                      </Text>
                    </PressScale>
                    {CARD_ICONS.map((item) => {
                      const on = shownIcon === item.key;
                      return (
                        <PressScale
                          key={item.key}
                          testID={`icon-${item.key}`}
                          accessibilityRole="button"
                          accessibilityLabel={t(item.labelKey)}
                          onPress={() => { setIconChoice(item.key); setIconPickerOpen(false); }}
                          style={[styles.pill, styles.iconPill, { borderColor: theme.colors.cardBorder, backgroundColor: on ? theme.colors.primary : theme.colors.bgSoft }]}
                        >
                          <Text style={styles.iconPillGlyph}>{item.glyph}</Text>
                          <Text style={[styles.pillText, { color: on ? theme.colors.primaryText : theme.colors.textMuted }]}>
                            {t(item.labelKey)}
                          </Text>
                        </PressScale>
                      );
                    })}
                  </View>
                </View>
              ) : null}

              {showDateChip && dateSuggest ? (
                <View style={[styles.dateChip, { backgroundColor: ui.mint, borderColor: ui.mintText + '55' }]}>
                  <CalendarClock color={ui.mintText} size={15} />
                  <Text style={[styles.dateChipText, { color: ui.mintText }]} numberOfLines={2}>
                    {t('add_date_suggest', { when: dateSuggest.label })}
                  </Text>
                  <PressScale
                    testID="date-suggest-add"
                    accessibilityRole="button"
                    accessibilityLabel={t('add_date_suggest_cta')}
                    onPress={acceptDateSuggestion}
                    style={[styles.dateChipCta, { backgroundColor: ui.mintText }]}
                  >
                    <Text style={styles.dateChipCtaText}>{t('add_date_suggest_cta')}</Text>
                  </PressScale>
                  <PressScale
                    testID="date-suggest-dismiss"
                    accessibilityRole="button"
                    accessibilityLabel={t('close')}
                    onPress={() => setDismissedFor(title.trim())}
                    style={styles.dateChipX}
                  >
                    <X color={ui.mintText} size={15} />
                  </PressScale>
                </View>
              ) : null}

              <Text style={[styles.label, { color: theme.colors.textMuted }]}>{t('description')}</Text>
              <TextInput
                testID="input-description"
                value={desc}
                onChangeText={setDesc}
                placeholder={t('description')}
                placeholderTextColor={theme.colors.textSoft}
                multiline
                style={[styles.input, { minHeight: 72, textAlignVertical: 'top', color: theme.colors.text, backgroundColor: theme.colors.bgSoft, borderColor: theme.colors.cardBorder }]}
              />

              <Text style={[styles.label, { color: theme.colors.textMuted }]}>{t('assignee')}</Text>
              {members.length > 0 ? (
                <View style={styles.pillRow}>
                  {members.map((m) => {
                    const active = assignee.trim().toLowerCase() === m.name.trim().toLowerCase();
                    return (
                      <PressScale
                        key={m.member_id}
                        testID={`assign-${m.member_id}`}
                        onPress={() => {
                          const next = active ? '' : m.name;
                          setAssignee(next);
                          // Handing someone a job and keeping it invisible to
                          // them is a contradiction. Rather than the server
                          // quietly overriding the choice, the toggle moves
                          // here, in front of the person making it.
                          if (next && !shared) { setShared(true); setShareMode('everyone'); setSharedByAssignee(true); }
                          if (!next) setSharedByAssignee(false);
                        }}
                        style={[styles.pill, { borderColor: theme.colors.cardBorder, backgroundColor: active ? theme.colors.primary : theme.colors.bgSoft }]}
                      >
                        <Text style={[styles.pillText, { color: active ? theme.colors.primaryText : theme.colors.textMuted }]}>{m.name}</Text>
                      </PressScale>
                    );
                  })}
                </View>
              ) : (
                <TextInput
                  testID="input-assignee"
                  value={assignee}
                  onChangeText={setAssignee}
                  placeholder={t('assignee')}
                  placeholderTextColor={theme.colors.textSoft}
                  style={[styles.input, { color: theme.colors.text, backgroundColor: theme.colors.bgSoft, borderColor: theme.colors.cardBorder }]}
                />
              )}
              {suggestedAssignee || suggestLoading ? (
                <View style={styles.suggestRow}>
                  <Sparkles color={theme.colors.accent} size={11} />
                  {suggestLoading ? (
                    <Text style={[styles.suggestText, { color: theme.colors.textMuted }]}>{t('addcard_ai_thinking')}</Text>
                  ) : (
                    <>
                      <Text style={[styles.suggestText, { color: theme.colors.textMuted }]}>{t('addcard_suggested')}</Text>
                      <PressScale
                        testID={`suggest-${suggestedAssignee}`}
                        onPress={() => setAssignee(suggestedAssignee)}
                        style={[styles.suggestChip, { borderColor: theme.colors.cardBorder, backgroundColor: theme.colors.accentSoft }]}
                      >
                        <Text style={[styles.suggestChipText, { color: theme.colors.accentInk }]}>{suggestedAssignee}</Text>
                      </PressScale>
                    </>
                  )}
                </View>
              ) : null}

              <Text style={[styles.label, { color: theme.colors.textMuted }]}>{t('addcard_who_sees')}</Text>
              <View style={styles.pillRow}>
                <PressScale
                  testID="share-everyone"
                  onPress={() => { setShared(true); setShareMode('everyone'); setSharedByAssignee(false); }}
                  style={[styles.pill, { borderColor: theme.colors.cardBorder, backgroundColor: shareMode === 'everyone' ? theme.colors.primary : theme.colors.bgSoft }]}
                >
                  <Text style={[styles.pillText, { color: shareMode === 'everyone' ? theme.colors.primaryText : theme.colors.textMuted }]}>
                    {t('addcard_share_everyone')}
                  </Text>
                </PressScale>
                <PressScale
                  testID="share-just-me"
                  onPress={() => { setShared(false); setShareMode('me'); setSharedByAssignee(false); }}
                  style={[styles.pill, { borderColor: theme.colors.cardBorder, backgroundColor: shareMode === 'me' ? theme.colors.primary : theme.colors.bgSoft }]}
                >
                  <Text style={[styles.pillText, { color: shareMode === 'me' ? theme.colors.primaryText : theme.colors.textMuted }]}>
                    {t('addcard_share_just_me')}
                  </Text>
                </PressScale>
                <PressScale
                  testID="share-chosen"
                  onPress={() => { setShared(true); setShareMode('chosen'); setSharedByAssignee(false); }}
                  style={[styles.pill, { borderColor: theme.colors.cardBorder, backgroundColor: shareMode === 'chosen' ? theme.colors.primary : theme.colors.bgSoft }]}
                >
                  <Text style={[styles.pillText, { color: shareMode === 'chosen' ? theme.colors.primaryText : theme.colors.textMuted }]}>
                    {t('addcard_share_choose')}
                  </Text>
                </PressScale>
              </View>
              {shareMode === 'chosen' ? (
                <View style={styles.pillRow}>
                  {members.filter((m) => m.has_account && !m.is_me).map((m) => {
                    const on = chosenIds.includes(m.member_id);
                    return (
                      <PressScale
                        key={m.member_id}
                        testID={`share-with-${m.member_id}`}
                        onPress={() => setChosenIds((prev) => (on ? prev.filter((id) => id !== m.member_id) : [...prev, m.member_id]))}
                        style={[styles.pill, { borderColor: theme.colors.cardBorder, backgroundColor: on ? theme.colors.primary : theme.colors.bgSoft }]}
                      >
                        <Text style={[styles.pillText, { color: on ? theme.colors.primaryText : theme.colors.textMuted }]}>{m.name}</Text>
                      </PressScale>
                    );
                  })}
                </View>
              ) : null}
              {/* A gap, not a pull-up: -4 laid the line under the chips above
                  it on the web (review of 2026-12-06). */}
              <Text style={[styles.suggestText, { color: theme.colors.textMuted, marginTop: 6, marginBottom: 4 }]}>
                {(() => {
                  if (shareMode === 'chosen') {
                    const names = members.filter((m) => chosenIds.includes(m.member_id)).map((m) => m.name);
                    return names.length
                      ? t('addcard_share_chosen_hint').replace('{names}', names.join(', '))
                      : t('addcard_share_choose_empty');
                  }
                  if (!shared) return t('addcard_share_just_me_hint');
                  const who = assignee.trim();
                  if (!who) return t('addcard_share_everyone_hint');
                  if (sharedByAssignee) return t('addcard_share_switched');
                  // Naming yourself back to yourself reads as nonsense
                  // ("between you, Roland and the other parent"). When the task
                  // is yours, the set is simply you and the other parent.
                  const me = (members.find((m) => m.is_me)?.name || '').trim();
                  if (me && who.toLowerCase() === me.toLowerCase()) {
                    return t('addcard_share_assigned_self_hint');
                  }
                  return t('addcard_share_assigned_hint').replace('{name}', who);
                })()}
              </Text>

              <View style={styles.rowHeader}>
                <CalendarClock color={theme.colors.textMuted} size={12} />
                <Text style={[styles.label, { color: theme.colors.textMuted }]}>{t('due_label')}</Text>
              </View>
              <View style={styles.pillRow}>
                <PressScale
                  testID="open-due-picker"
                  onPress={() => setShowDuePicker(true)}
                  style={[styles.pill, { borderColor: theme.colors.cardBorder, backgroundColor: dueDate ? theme.colors.primary : theme.colors.bgSoft }]}
                >
                  <Text style={[styles.pillText, { color: dueDate ? theme.colors.primaryText : theme.colors.textMuted }]}>
                    {/* "Today · 18:00", not "2026-09-09 · 18:00". toLocalDateInput exists to
                        fill a date INPUT and returns the machine form — right there, wrong
                        the moment a person reads it. ReviewImportSheet hit this and fixed
                        it locally; the two sheets people actually use kept the raw form. */}
                    {dueDate ? formatCompactDue(dueDate, lang) : t('no_due')}
                  </Text>
                </PressScale>
                {dueDate ? (
                  <PressScale
                    testID="clear-due"
                    onPress={() => { setDueDate(null); setTimeChosen(false); }}
                    accessibilityLabel={t('dt_clear')}
                    style={[styles.pill, { borderColor: theme.colors.cardBorder, backgroundColor: theme.colors.bgSoft }]}
                  >
                    <Text style={[styles.pillText, { color: theme.colors.textMuted }]}>✕</Text>
                  </PressScale>
                ) : null}
              </View>

              {clashes.length > 0 ? (
                <View
                  testID="due-clash"
                  accessibilityRole="alert"
                  style={[styles.clashRow, { backgroundColor: ui.orangeSoft, borderColor: ui.orange + '55' }]}
                >
                  <AlertTriangle color={ui.orangeText} size={14} />
                  <Text style={[styles.clashText, { color: ui.orangeText }]} numberOfLines={3}>
                    {clashes.length === 1
                      ? t('add_clash_one', {
                          title: clashes[0].title,
                          when: formatCompactDue(clashes[0].due_date || '', lang),
                        })
                      : t('add_clash_many', { n: String(clashes.length) })}
                  </Text>
                </View>
              ) : null}

              <View style={styles.rowHeader}>
                <Repeat color={theme.colors.textMuted} size={12} />
                <Text style={[styles.label, { color: theme.colors.textMuted }]}>{t('recurrence')}</Text>
              </View>
              <View style={styles.pillRow}>
                {RECURRENCES.map((r) => {
                  const active = recurrence === r;
                  return (
                    <PressScale
                      key={r}
                      testID={`rec-${r}`}
                      onPress={() => setRecurrence(r)}
                      style={[styles.pill, { borderColor: theme.colors.cardBorder, backgroundColor: active ? theme.colors.primary : theme.colors.bgSoft }]}
                    >
                      <Text style={[styles.pillText, { color: active ? theme.colors.primaryText : theme.colors.textMuted }]}>
                        {t(`rec_${r}`)}
                      </Text>
                    </PressScale>
                  );
                })}
              </View>

              {/* Optional, and the only field here with no default: a dentist
                  appointment is not in a room, and most cards are like that.
                  Tapping the chosen room again clears it — same toggle-off the
                  member picker uses, so there is a way back to "no room"
                  without a "None" chip sitting at the head of the row
                  pretending to be a place. */}
              <View style={styles.rowHeader}>
                <DoorOpen color={theme.colors.textMuted} size={12} />
                <Text style={[styles.label, { color: theme.colors.textMuted }]}>{t('room')}</Text>
              </View>
              <View style={styles.pillRow}>
                {ROOMS.map((r) => {
                  const active = room === r;
                  return (
                    <PressScale
                      key={r}
                      testID={`room-${r}`}
                      accessibilityRole="button"
                      accessibilityLabel={t(`room_${r}`)}
                      accessibilityState={{ selected: active }}
                      onPress={() => setRoom(active ? '' : r)}
                      style={[styles.pill, { borderColor: theme.colors.cardBorder, backgroundColor: active ? theme.colors.primary : theme.colors.bgSoft }]}
                    >
                      <Text style={[styles.pillText, { color: active ? theme.colors.primaryText : theme.colors.textMuted }]}>
                        {t(`room_${r}`)}
                      </Text>
                    </PressScale>
                  );
                })}
              </View>

              <View style={styles.rowHeader}>
                <Bell color={theme.colors.textMuted} size={12} />
                <Text style={[styles.label, { color: theme.colors.textMuted }]}>{t('reminder')}</Text>
              </View>
              <View style={styles.pillRow}>
                {REMINDERS.map((rem) => {
                  const active = reminderMins === rem.mins;
                  return (
                    <PressScale
                      key={rem.mins}
                      testID={`rem-${rem.mins}`}
                      onPress={() => { setReminderMins(rem.mins); setReminderTouched(true); }}
                      style={[styles.pill, { borderColor: theme.colors.cardBorder, backgroundColor: active ? theme.colors.primary : theme.colors.bgSoft }]}
                    >
                      <Text style={[styles.pillText, { color: active ? theme.colors.primaryText : theme.colors.textMuted }]}>
                        {t(rem.key)}
                      </Text>
                    </PressScale>
                  );
                })}
              </View>
            </ScrollView>

            {/* Stacked full-width buttons — mirrors the proven "Mark as done"
                pattern (no flex-pair rows, whose labels failed to paint on some
                Android renderers via PressScale's style duplication). */}
            <View style={styles.footer}>
              {(type === 'APPOINTMENT' || saveToVault) ? (
                <PressScale
                  testID="save-as-note"
                  accessibilityRole="button"
                  onPress={() => { setType('TASK'); setSaveToVault(false); }}
                  style={styles.noteBtn}
                >
                  <Text style={[styles.noteText, { color: theme.colors.textMuted }]}>{t('add_save_as_note')}</Text>
                </PressScale>
              ) : null}
              <View style={styles.destRow}>
                <Text testID="dest-hint" style={[styles.destText, { color: theme.colors.textSoft }]} numberOfLines={1}>
                  {t(destKey)}
                </Text>
              </View>
              <PressScale
                testID="save-add-card"
                onPress={handleSave}
                disabled={saving || !title.trim()}
                style={[styles.saveBtn, (!title.trim() || saving) && { opacity: 0.5 }]}
              >
                <Check color="#FFFFFF" size={18} />
                <Text style={styles.saveText}>{saving ? '...' : t('save')}</Text>
              </PressScale>
              {shortScreen ? null : (
                <PressScale testID="cancel-add-card" onPress={onClose} style={[styles.cancelBtn, { borderColor: theme.colors.cardBorder }]}>
                  <Text style={[styles.cancelText, { color: theme.colors.textMuted }]}>{t('cancel')}</Text>
                </PressScale>
              )}
            </View>
        </View>
      </KeyboardAvoidingView>
      <DateTimePickerSheet
        visible={showDuePicker}
        value={dueDate}
        onChange={(value, chosen) => { setDueDate(value); setTimeChosen(chosen); }}
        onClose={() => setShowDuePicker(false)}
      />

      {/* Asked once, and only for a repeating task whose reminder nobody
          chose. Both answers save — this is a question, not a wall — and the
          wording says what will actually happen rather than asking about a
          setting. Cancel is deliberately absent: the person already pressed
          save, and making them press it twice to change nothing is a worse
          interruption than the reminder was. */}
      <Modal visible={confirmRepeat} transparent animationType="fade" onRequestClose={() => setConfirmRepeat(false)}>
        <View style={styles.confirmBackdrop}>
          <View style={[styles.confirmCard, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}>
            <Text style={[styles.confirmTitle, { color: theme.colors.text }]}>
              {t('addcard_repeat_reminder_title')}
            </Text>
            <Text style={[styles.confirmBody, { color: theme.colors.textMuted }]}>
              {t('addcard_repeat_reminder_body')}
            </Text>
            <PressScale
              testID="repeat-reminder-keep"
              accessibilityRole="button"
              onPress={() => { setReminderTouched(true); setConfirmRepeat(false); handleSave(); }}
              style={[styles.confirmPrimary, { backgroundColor: theme.colors.primary }]}
            >
              <Text style={[styles.confirmPrimaryText, { color: theme.colors.primaryText }]}>
                {t('addcard_repeat_reminder_keep')}
              </Text>
            </PressScale>
            <PressScale
              testID="repeat-reminder-off"
              accessibilityRole="button"
              onPress={() => { setReminderMins(0); setReminderTouched(true); setConfirmRepeat(false); handleSave(); }}
              style={[styles.confirmGhost, { borderColor: theme.colors.cardBorder }]}
            >
              <Text style={[styles.confirmGhostText, { color: theme.colors.text }]}>
                {t('addcard_repeat_reminder_off')}
              </Text>
            </PressScale>
          </View>
        </View>
      </Modal>
    </Modal>
  );
}

const styles = StyleSheet.create({
  confirmBackdrop: {
    flex: 1, backgroundColor: 'rgba(0,0,0,0.45)',
    alignItems: 'center', justifyContent: 'center', padding: 24,
  },
  confirmCard: { width: '100%', maxWidth: 380, borderRadius: 22, borderWidth: 1, padding: 20, gap: 10 },
  confirmTitle: { fontFamily: 'Figtree_800ExtraBold', fontSize: 18, lineHeight: 24 },
  confirmBody: { fontFamily: 'Figtree_500Medium', fontSize: 14, lineHeight: 20, marginBottom: 4 },
  confirmPrimary: { height: 52, borderRadius: 9999, alignItems: 'center', justifyContent: 'center' },
  confirmPrimaryText: { fontFamily: 'Figtree_700Bold', fontSize: 15.5 },
  confirmGhost: {
    height: 50, borderRadius: 9999, borderWidth: 1,
    alignItems: 'center', justifyContent: 'center',
  },
  confirmGhostText: { fontFamily: 'Figtree_600SemiBold', fontSize: 15 },
  backdrop: { ...StyleSheet.absoluteFill },
  container: { flex: 1, justifyContent: 'flex-end' },
  sheet: {
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    borderWidth: 1,
    padding: 24,
    // Bottom padding set inline from the safe-area inset (nav bar height).
    // Never taller than the screen: the middle scrolls, the footer stays
    // visible on every phone size.
    maxHeight: '88%',
    shadowOpacity: 0.18,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: -10 },
    elevation: 16,
  },
  // Short screens trade chrome for form: see the note beside shortScreen.
  sheetShort: {
    maxHeight: '95%',
    paddingHorizontal: 16,
    paddingTop: 16,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 18,
  },
  heading: {
    fontFamily: 'Figtree_800ExtraBold',
    fontSize: 26,
    letterSpacing: -0.3,
  },
  closeBtn: {
    padding: 8,
    borderRadius: 9999,
    borderWidth: 1,
  },
  transcriptBox: {
    borderWidth: 1,
    borderRadius: 14,
    padding: 12,
    marginBottom: 10,
  },
  transcriptLabel: {
    fontFamily: 'Figtree_700Bold',
    fontSize: 10,
    letterSpacing: 1,
    textTransform: 'uppercase',
    marginBottom: 4,
  },
  transcriptText: {
    fontFamily: 'Figtree_600SemiBold',
    fontSize: 15,
    lineHeight: 21,
  },
  label: {
    fontFamily: 'Figtree_800ExtraBold',
    fontSize: 11,
    textTransform: 'uppercase',
    letterSpacing: 1,
    marginTop: 12,
    marginBottom: 8,
  },
  rowHeader: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 4 },
  typeRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 9 },
  // Icon above the word, so the word has the chip's whole width: beside it,
  // "Anniversaire", "Rendez-vous" and "Appointment" were cut short on a phone
  // (review of 2026-12-06).
  typeBtn: {
    flexBasis: '30%',
    flexGrow: 1,
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderRadius: 16,
    paddingVertical: 9,
    paddingHorizontal: 4,
    gap: 4,
  },
  typeLabel: { fontFamily: 'Figtree_700Bold', fontSize: 12 },
  input: {
    borderWidth: 1,
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontFamily: 'Figtree_500Medium',
    fontSize: 15,
  },
  suggestRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 8,
    marginBottom: 2,
  },
  suggestText: {
    fontFamily: 'Figtree_600SemiBold',
    fontSize: 12,
  },
  suggestChip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 9999,
    borderWidth: 1,
  },
  suggestChipText: {
    fontFamily: 'Figtree_800ExtraBold',
    fontSize: 12,
  },
  clashRow: { flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, marginBottom: 4 },
  clashText: { flex: 1, fontFamily: 'Figtree_600SemiBold', fontSize: 12.5, lineHeight: 17 },
  dateChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 10,
    borderWidth: 1,
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  dateChipText: { flex: 1, minWidth: 0, fontFamily: 'Figtree_700Bold', fontSize: 13 },
  dateChipCta: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 9999,
  },
  dateChipCtaText: { fontFamily: 'Figtree_800ExtraBold', fontSize: 12, color: '#FFFFFF' },
  dateChipX: { padding: 4 },
  destRow: { alignItems: 'center', marginBottom: 2 },
  destText: { fontFamily: 'Figtree_600SemiBold', fontSize: 12 },
  noteBtn: { alignItems: 'center', paddingVertical: 6 },
  noteText: { fontFamily: 'Figtree_700Bold', fontSize: 13, textDecorationLine: 'underline' },
  pillRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  titleInput: { flex: 1, minWidth: 0 },
  iconTile: {
    width: 48,
    height: 48,
    borderRadius: 14,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconTileGlyph: { fontSize: 24, lineHeight: 30, textAlign: 'center' },
  iconPicker: { marginTop: 10, gap: 8 },
  iconHint: { fontFamily: 'Figtree_500Medium', fontSize: 12.5 },
  iconPill: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 7 },
  iconPillGlyph: { fontSize: 16, lineHeight: 20 },
  pill: {
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 9999,
    borderWidth: 1,
  },
  pillText: {
    fontFamily: 'Figtree_700Bold',
    fontSize: 12,
  },
  footer: {
    marginTop: 16,
    gap: 10,
  },
  cancelBtn: {
    minHeight: 46,
    borderWidth: 1,
    borderRadius: 99,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelText: { fontFamily: 'Figtree_700Bold', fontSize: 15 },
  saveBtn: {
    minHeight: 54,
    borderRadius: 99,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 9,
    backgroundColor: '#CA470A',
  },
  saveText: { fontFamily: 'Figtree_800ExtraBold', fontSize: 16, color: '#FFFFFF' },
});
