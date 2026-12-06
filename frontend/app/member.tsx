import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Text, TextInput, View } from 'react-native';
import { KeyboardAwareScrollView } from '../src/components/KeyboardAwareScrollView';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { ChevronLeft, ChevronRight, Eye, KeyRound, MessageCircle, Pencil, Pill, Plus, Shield, Smile, Star, Syringe, Trash2 } from 'lucide-react-native';

import { PressScale } from '../src/components/PressScale';
import { PersonAvatar, AvatarPicker } from '../src/components/PersonAvatar';
import { PinPadModal } from '../src/components/PinPadModal';
import { HandOverSheet } from '../src/components/HandOverSheet';
import { useKidsSectionsHidden } from '../src/kidsSections';
import { useUI, UIColors } from '../src/components/Kit';
import { useStore } from '../src/store';
import { api, FamilyMember, Medicine, MemberJob, MemberJobsToday, MemberRecord, Redemption, Reward, StarTransaction, Vaccination } from '../src/api';
import { isParentRole } from '../src/household';
import { KidPageTop } from '../src/components/KidPageTop';
import { personTone } from '../src/homeFamily';
import { localDayIso, localeFor } from '../src/utils/date';
import { starReasonText } from '../src/starReason';
import { dueState } from '../src/vaccinations';
import { logger } from '../src/logger';
import { apiErrorText } from '../src/apiError';
import AppToast from '../src/components/AppToast';
import { HEALTH_UNDO_MS, useToast } from '../src/hooks/useToast';

type Kind = 'parent' | 'teen' | 'kid' | 'helper' | 'member';

function kindOf(role: string): Kind {
  const r = (role || '').toLowerCase();
  if (isParentRole(r)) return 'parent';
  if (r === 'teen') return 'teen';
  if (r === 'child') return 'kid';
  if (r === 'helper') return 'helper';
  return 'member';
}

/**
 * A single family member's profile, opened from the Family Hub. What it holds
 * depends on who they are:
 *   • a parent / co-parent → the shared grown-ups conversation;
 *   • a teen → a Chat / Stars toggle (their own private thread + their stars);
 *   • a kid → their stars and a quick way to award more;
 *   • a helper or named family member → who they are (no chat: the server
 *     refuses family chat to a helper, so we never offer a door that 403s).
 * The Hub passes the chat `thread` key (the adults thread for parents, the
 * teen's own thread for a teen); an empty key means "no conversation here".
 */
/**
 * The record, in the order a person would be asked for it.
 *
 * A table rather than markup so the screen and the server cannot drift on what
 * a record contains: every care field the backend defines appears here exactly
 * once, and childRecord.test.ts fails if one is added there and forgotten here.
 * The identifiers are deliberately NOT in this table — they are rendered apart,
 * because they are the half a helper does not get.
 */
/** The text fields only — never `private_hidden` or `can_edit`, which say who
 *  may read the record rather than forming part of it, and never
 *  `vaccinations`, which is a list with its own section below. Excluded by
 *  NAME rather than by type so that adding another list to the record is a
 *  compile error here, not a row that renders as "[object Object]". */
// The record's plain text fields. The exclusions are every key that is NOT a
// string — miss one and `record[field]` silently widens to include an array,
// which typechecks as far as the first `.trim()` and then does not.
type RecordTextField =
  Exclude<keyof MemberRecord,
    'private_hidden' | 'can_edit' | 'vaccinations' | 'medicines'>;

const RECORD_GROUPS: {
  key: string;
  title: string;
  fields: [RecordTextField, string, string?][];
}[] = [
  {
    key: 'care',
    title: 'rec_care',
    fields: [
      ['allergies', 'rec_allergies', 'rec_ph_allergies'],
      ['conditions', 'rec_conditions'],
      ['medications', 'rec_medications'],
      ['blood_group', 'rec_blood'],
      ['doctor_name', 'rec_doctor'],
      ['doctor_phone', 'rec_doctor_phone'],
      ['dentist_name', 'rec_dentist'],
      ['dentist_phone', 'rec_dentist_phone'],
      ['emergency_name', 'rec_emergency'],
      ['emergency_phone', 'rec_emergency_phone'],
    ],
  },
  {
    key: 'school',
    title: 'rec_school',
    fields: [['school_name', 'rec_school_name'], ['teacher_name', 'rec_teacher']],
  },
  {
    key: 'sizes',
    title: 'rec_sizes',
    fields: [['clothes_size', 'rec_clothes'], ['shoe_size', 'rec_shoe']],
  },
];

/**
 * One fact. Saved when the field loses focus, not on every keystroke — an
 * allergy typed a letter at a time would otherwise be written sixteen times,
 * and half of those writes would be a half-typed allergy.
 */
function RecordField({ testID, label, value, placeholder, editable, saving, onSave, bare }: {
  testID: string;
  label: string;
  value: string;
  placeholder?: string;
  editable: boolean;
  saving: boolean;
  onSave: (next: string) => void;
  /** Inside a row that already has its own heading and divider — drop the
   *  label line and the top rule, which would otherwise draw a border across
   *  the middle of the row and leave an empty line where the label was. */
  bare?: boolean;
}) {
  const ui = useUI();
  const { t } = useStore();
  const styles = createStyles(ui);
  const [draft, setDraft] = useState(value);
  // Follow the server when it answers, unless this field is the one being
  // edited — otherwise a save elsewhere would yank the text from under them.
  const [focused, setFocused] = useState(false);
  useEffect(() => { if (!focused) setDraft(value); }, [value, focused]);

  return (
    <View style={bare ? styles.recFieldBare : styles.recField}>
      {label ? <Text style={styles.recLabel}>{label}</Text> : null}
      {editable ? (
        <TextInput
          testID={testID}
          value={draft}
          onChangeText={setDraft}
          onFocus={() => setFocused(true)}
          onBlur={() => { setFocused(false); onSave(draft.trim()); }}
          placeholder={placeholder}
          placeholderTextColor={ui.muted}
          // Empty, the example is in italics, so it cannot pass for something
          // recorded: "Arachides — EpiPen…" read as a real allergy (found
          // 2026-11-12).
          style={[styles.recInput, !draft && styles.recExample]}
          maxLength={400}
        />
      ) : (
        <Text testID={testID} style={[styles.recValue, !value && { color: ui.muted }]}>
          {value || t('rec_empty')}
        </Text>
      )}
      {saving ? <ActivityIndicator color={ui.muted} size="small" style={styles.recSpin} /> : null}
    </View>
  );
}

export default function MemberProfile() {
  const ui = useUI();
  const router = useRouter();
  const { t, lang, user } = useStore();
  // Handing the phone to this child: a thing you do from the child's page,
  // where you are already looking at them. Never for a helper, who cannot
  // leave kid mode (that needs a parent's PIN), and not while the children's
  // side of the app is put away.
  const kidsHidden = useKidsSectionsHidden();
  const [handOver, setHandOver] = useState(false);
  const styles = createStyles(ui);
  const params = useLocalSearchParams<{ id?: string; name?: string; role?: string; thread?: string }>();

  const id = String(params.id || '');
  const name = String(params.name || '');
  const role = String(params.role || '');
  const thread = String(params.thread || '');
  const kind = kindOf(role);
  const canChat = Boolean(thread) && (kind === 'parent' || kind === 'teen');
  const showsStars = kind === 'teen' || kind === 'kid';

  const [member, setMember] = useState<FamilyMember | null>(null);
  // The whole household too: a child's colour is their place among the
  // faces on Home, so it has to be worked out from the same list.
  const [members, setMembers] = useState<FamilyMember[]>([]);
  const [history, setHistory] = useState<StarTransaction[]>([]);
  // A child's page also shows what they are saving for and what they are
  // owed — the rewards list and their pending redemptions.
  const [rewards, setRewards] = useState<Reward[]>([]);
  const [owed, setOwed] = useState<Redemption[]>([]);
  // Today's jobs, from the chore wheel, with what is done. Null until read
  // (and after a failed read): no grid, rather than an empty "0 of 0".
  const [jobs, setJobs] = useState<MemberJobsToday | null>(null);
  const [busy, setBusy] = useState(false);
  // Rename happens in place: a whole screen for one text field is the kind of
  // detour this redesign exists to remove.
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState(name);
  const [savingName, setSavingName] = useState(false);
  const [displayName, setDisplayName] = useState(name);
  const [pinOpen, setPinOpen] = useState(false);

  // Loads for EVERY kind, not just the ones with stars: is_me and is_founder
  // live on this row, and they decide whether Remove may be offered at all. When
  // it only ran for kids and teens, both flags were undefined on a grown-up's
  // page — the one place this screen is actually opened from — so Remove was
  // shown on your own row and on the founder's, where the server then refused it.
  const loadMember = useCallback(async () => {
    if (!id) return;
    try {
      const all = await api.familyMembers();
      setMembers(all);
      setMember(all.find((m) => m.member_id === id) || null);
      if (!showsStars) return;
      const h = await api.memberStarHistory(id).catch(() => [] as StarTransaction[]);
      setHistory(h.slice(0, 6));
      if (kind === 'kid') {
        // Best effort, each on its own: a rewards list that fails to load must
        // not take the stars and the record down with it.
        api.listRewards().then(setRewards).catch(() => setRewards([]));
        api.listRedemptions('pending').then(setOwed).catch(() => setOwed([]));
        api.memberJobs(id).then(setJobs).catch(() => setJobs(null));
      }
    } catch (e) {
      logger.warn('member load failed', e);
    }
  }, [id, showsStars, kind]);

  useEffect(() => { loadMember(); }, [loadMember]);

  const giveStars = useCallback(async (delta: number, reason?: string) => {
    if (!id || busy) return;
    setBusy(true);
    try {
      await api.adjustMemberStars(id, { delta, reason: reason || t('kids_parent_added_stars') });
      await loadMember();
    } catch (e) {
      logger.warn('give stars failed', e);
      Alert.alert(t('rec_title'), apiErrorText(e, t, 'rec_save_failed'));
    } finally {
      setBusy(false);
    }
  }, [id, busy, loadMember, t]);

  // "Use it": the treat has been handed over. The server marks it fulfilled;
  // the card goes only once it says so, so a tap that did not reach it leaves
  // the treat still owed on screen rather than quietly forgotten.
  const useReward = useCallback(async (r: Redemption) => {
    if (busy) return;
    setBusy(true);
    try {
      await api.fulfilRedemption(r.redemption_id);
      await loadMember();
    } catch (e) {
      logger.warn('fulfil redemption failed', e);
      Alert.alert(t('hub_earned_ready'), apiErrorText(e, t, 'set_please_try_again'));
    } finally {
      setBusy(false);
    }
  }, [busy, loadMember, t]);

  // A parent ticks a job for the child: the wheel pays what the job says and
  // writes the log the grid reads, then everything (stars, goal, grid) is
  // re-read from the server rather than guessed.
  const doJob = useCallback(async (job: MemberJob) => {
    if (busy || job.done) return;
    setBusy(true);
    try {
      await api.completeChore(job.chore_id);
      await loadMember();
    } catch (e) {
      logger.warn('complete chore failed', e);
      Alert.alert(t('hub_todays_jobs'), apiErrorText(e, t, 'set_please_try_again'));
    } finally {
      setBusy(false);
    }
  }, [busy, loadMember, t]);

  // The picture is one PATCH away and there are five choices, so it saves on
  // tap rather than behind a Save button. Optimistic: the row you just tapped
  // has to look chosen immediately or the tap reads as ignored.
  /**
   * The child record — what a carer, a co-parent or a school would ask for.
   *
   * Loaded on its own rather than folded into /family/members, because that
   * list is fetched by every screen and by helpers, and a child's health
   * information has no business riding along with it. Who may see which half
   * is decided on the server; this screen renders what it is given.
   */
  const [record, setRecord] = useState<MemberRecord | null>(null);
  const [savingField, setSavingField] = useState<string | null>(null);
  // Three states, not two. "Still loading", "failed to load" and "loaded and
  // empty" all rendered as the same nothing — the section simply was not
  // there. On a page holding a child's allergies that is the worst of the
  // three to get wrong: a carer who opens this to check cannot tell "no
  // allergy recorded" from "the request did not come back".
  const [recordState, setRecordState] = useState<'loading' | 'ready' | 'failed'>('loading');

  const loadRecord = useCallback(async () => {
    setRecordState('loading');
    try {
      setRecord(await api.getMemberRecord(id));
      setRecordState('ready');
    } catch (e) {
      logger.warn('member record load failed', e);
      setRecordState('failed');
    }
  }, [id]);

  useEffect(() => {
    let cancelled = false;
    setRecordState('loading');
    api.getMemberRecord(id)
      .then((r) => { if (!cancelled) { setRecord(r); setRecordState('ready'); } })
      .catch((e) => {
        logger.warn('member record load failed', e);
        if (!cancelled) setRecordState('failed');
      });
    return () => { cancelled = true; };
  }, [id]);

  // Saved on blur, one field at a time — the PATCH carries only what changed,
  // so two parents editing different halves from two phones do not overwrite
  // each other. An unchanged field is not sent at all.
  const saveField = useCallback(async (field: RecordTextField, next: string) => {
    if (!record || (record[field] ?? '') === next) return;
    setRecord((prev) => (prev ? { ...prev, [field]: next } : prev));
    setSavingField(field);
    try {
      setRecord(await api.updateMemberRecord(id, { [field]: next }));
    } catch (e) {
      logger.warn('member record save failed', e);
      setRecord((prev) => (prev ? { ...prev, [field]: record[field] ?? '' } : prev));
      Alert.alert(t('rec_title'), t('rec_save_failed'));
    } finally {
      setSavingField(null);
    }
  }, [id, record, t]);

  // What this reader actually gets rows for. An editor gets every field,
  // because a blank is how a parent knows there is something to fill in.
  const visibleGroups = useMemo(() => {
    if (!record) return [];
    if (record.can_edit) return RECORD_GROUPS;
    return RECORD_GROUPS
      .map((g) => ({ ...g, fields: g.fields.filter(([f]) => (record[f] ?? '').trim()) }))
      .filter((g) => g.fields.length > 0);
  }, [record]);

  // --- medicines ---------------------------------------------------------
  // Same per-entry discipline as vaccinations, and the same reason: two
  // parents writing down two different things from two phones must both
  // survive. Each call returns the whole record, so the list redraws from
  // the server rather than from a guess about what it did.
  const [medBusy, setMedBusy] = useState<string | null>(null);
  const { toast, showToast } = useToast();
  const [newMed, setNewMed] = useState(
    { name: '', dose: '', times: '', starts_on: '', ends_on: '' });

  const allMedicines = record?.medicines ?? [];
  // Taken now, then the ones that stopped ("Médicaments passés"). Stopping
  // keeps a medicine rather than erasing it: health details are not to be
  // lost (Roland, 2026-11-11).
  const medicines = allMedicines.filter((m) => !m.stopped_on);
  const pastMedicines = allMedicines.filter((m) => m.stopped_on);

  /** "8:00, 14:00" -> ["8:00", "14:00"]. Split only — the SERVER decides what
   *  is a real time, so that the app and the web agree and neither invents a
   *  reading of "8am". Blank entries drop out; anything else goes as typed
   *  and comes back refused if it is not a time. */
  const splitTimes = (text: string) =>
    text.split(',').map((t2) => t2.trim()).filter(Boolean);

  const medError = useCallback((e: any) => {
    const detail = String(e?.detail || e?.message || '');
    if (/not a time of day/i.test(detail)) return t('rec_med_bad_time');
    if (/times a day/i.test(detail)) return t('rec_med_too_many_times');
    if (/end before it starts/i.test(detail)) return t('rec_med_backwards');
    if (/date like/i.test(detail)) return t('rec_vax_bad_date');
    if (/at most/i.test(detail)) return t('rec_med_full');
    return t('rec_save_failed');
  }, [t]);

  const addMedicine = async () => {
    const name = newMed.name.trim();
    if (!name || medBusy) return;
    setMedBusy('new');
    try {
      setRecord(await api.addMedicine(id, {
        name,
        dose: newMed.dose.trim(),
        times: splitTimes(newMed.times),
        starts_on: newMed.starts_on.trim(),
        ends_on: newMed.ends_on.trim(),
      }));
      setRecordState('ready');
      setNewMed({ name: '', dose: '', times: '', starts_on: '', ends_on: '' });
    } catch (e) {
      logger.warn('medicine add failed', e);
      Alert.alert(t('rec_med'), medError(e));
    } finally {
      setMedBusy(null);
    }
  };

  const saveMedicine = useCallback(async (
    medId: string, patch: Partial<Omit<Medicine, 'med_id'>>,
  ) => {
    setMedBusy(medId);
    try {
      setRecord(await api.updateMedicine(id, medId, patch));
      setRecordState('ready');
    } catch (e) {
      logger.warn('medicine save failed', e);
      Alert.alert(t('rec_med'), medError(e));
      // Put the server's version back, for the same reason the vaccination
      // path does: a dose left on screen that we failed to save is a dose
      // somebody believes is recorded. If even the re-read fails, say so
      // rather than leave a number nobody stored.
      api.getMemberRecord(id)
        .then((r) => { setRecord(r); setRecordState('ready'); })
        .catch((e2) => {
          logger.warn('member record re-read failed after a failed save', e2);
          setRecordState('failed');
        });
    } finally {
      setMedBusy(null);
    }
  }, [id, t, medError]);

  /** Erasing a health detail. It goes from the server at once: deleting is
   *  how a parent withdraws consent to keep it, and the policy promises that
   *  is immediate (GDPR art. 7(3), 17(1)(b)). The server hands this phone the
   *  row as it was stored, and for 10 seconds "Annuler" writes it back
   *  unchanged (same id, reminder marks included). Everything erased within
   *  those 10 seconds comes back together, so a second erase never takes the
   *  first one's way back. Nothing is kept anywhere after that. */
  const pendingHealth = useRef<{ putBack: () => Promise<MemberRecord>; at: number }[]>([]);

  const offerHealthUndo = useCallback((message: string, putBack: () => Promise<MemberRecord>) => {
    const now = Date.now();
    pendingHealth.current = [
      ...pendingHealth.current.filter((p) => now - p.at < HEALTH_UNDO_MS),
      { putBack, at: now },
    ];
    const offer = (text: string, tone: 'success' | 'error', label: string) => {
      let pressed = false;
      showToast(text, tone, {
        label,
        onPress: async () => {
          if (pressed) return;
          pressed = true;
          const waiting = pendingHealth.current;
          pendingHealth.current = [];
          const failed: typeof waiting = [];
          for (const p of waiting) {
            try {
              setRecord(await p.putBack());
              setRecordState('ready');
            } catch (e) {
              logger.warn('health undo failed', e);
              failed.push(p);
            }
          }
          if (failed.length === 0) {
            showToast(t('trash_restored'), 'success');
          } else {
            // Not lost: offered again, for as long as the first offer.
            pendingHealth.current = failed.map((p) => ({ ...p, at: Date.now() }));
            offer(t('rec_health_undo_failed'), 'error', t('rec_health_retry'));
          }
        },
      }, HEALTH_UNDO_MS);
    };
    const many = pendingHealth.current.length;
    offer(many > 1 ? t('rec_health_erased_n', { n: many }) : message, 'success', t('trash_undo'));
  }, [showToast, t]);

  const removeMedicine = useCallback((m: Medicine) => {
    const go = async () => {
      setMedBusy(m.med_id);
      try {
        const res = await api.deleteMedicine(id, m.med_id);
        setRecord(res);
        setRecordState('ready');
        const row = res.erased;
        offerHealthUndo(t('rec_health_erased', { name: m.name }), () => (row
          ? api.putBackMedicine(id, row)
          // A server from before put-back: write it down again from the screen.
          : api.addMedicine(id, {
            name: m.name, dose: m.dose, times: m.times, starts_on: m.starts_on,
            ends_on: m.ends_on, note: m.note, stopped_on: m.stopped_on,
          })));
      } catch (e) {
        logger.warn('medicine delete failed', e);
        Alert.alert(t('rec_med'), t('rec_save_failed'));
      } finally {
        setMedBusy(null);
      }
    };
    // Named in the question. "Remove this medicine?" on a list of four is a
    // question nobody can answer correctly.
    Alert.alert(t('rec_med_remove_q', { name: m.name }), t('rec_health_erase_body'), [
      { text: t('cancel'), style: 'cancel' },
      { text: t('set_remove'), style: 'destructive', onPress: () => { go(); } },
    ]);
  }, [id, t, offerHealthUndo]);

  /** "Arrêté" today, by the phone's own calendar, or '' to take it again. */
  const stopMedicine = useCallback((m: Medicine, stop: boolean) => {
    saveMedicine(m.med_id, { stopped_on: stop ? localDayIso(new Date()) : '' });
  }, [saveMedicine]);

  // --- vaccinations ------------------------------------------------------
  // Written per ENTRY, never by sending the whole list back: two parents
  // adding two different shots from two phones must both survive. Each call
  // returns the whole record, so the list redraws from the server rather than
  // from a guess about what the server did.
  const [vaxBusy, setVaxBusy] = useState<string | null>(null);
  const [newVax, setNewVax] = useState({ name: '', given_on: '', next_due: '' });

  const vaccinations = record?.vaccinations ?? [];

  const vaxError = useCallback((e: any) => {
    // The server refuses a date it cannot read rather than storing a date that
    // reads as an answer and is wrong. Say which of the two happened.
    const detail = String(e?.detail || e?.message || '');
    if (/date like/i.test(detail)) return t('rec_vax_bad_date');
    if (/at most/i.test(detail)) return t('rec_vax_full');
    return t('rec_save_failed');
  }, [t]);

  // Plain function, not a useCallback: the manual memo blocks React Compiler
  // on this screen (the same reason handleRefresh in the vault is one), and it
  // is only ever handed to an onPress, where memoising buys nothing.
  const addVaccination = async () => {
    const name = newVax.name.trim();
    if (!name || vaxBusy) return;
    setVaxBusy('new');
    try {
      setRecord(await api.addVaccination(id, {
        name,
        given_on: newVax.given_on.trim(),
        next_due: newVax.next_due.trim(),
      }));
      setNewVax({ name: '', given_on: '', next_due: '' });
    } catch (e) {
      logger.warn('vaccination add failed', e);
      Alert.alert(t('rec_vax'), vaxError(e));
    } finally {
      setVaxBusy(null);
    }
  };

  const saveVaccination = useCallback(async (
    vaxId: string, patch: Partial<Omit<Vaccination, 'vax_id'>>,
  ) => {
    setVaxBusy(vaxId);
    try {
      setRecord(await api.updateVaccination(id, vaxId, patch));
    } catch (e) {
      logger.warn('vaccination save failed', e);
      Alert.alert(t('rec_vax'), vaxError(e));
      // Put the server's version back: a field left showing what we failed to
      // save is a date the parent believes is recorded and is not.
      //
      // And say so if even THAT fails, rather than swallowing it — silence
      // here leaves exactly the harm the line above describes, with the
      // screen showing a date nobody stored.
      api.getMemberRecord(id)
        .then((r) => { setRecord(r); setRecordState('ready'); })
        .catch((e) => {
          logger.warn('member record re-read failed after a failed save', e);
          setRecordState('failed');
        });
    } finally {
      setVaxBusy(null);
    }
  }, [id, t, vaxError]);

  const removeVaccination = useCallback((v: Vaccination) => {
    const go = async () => {
      setVaxBusy(v.vax_id);
      try {
        const res = await api.deleteVaccination(id, v.vax_id);
        setRecord(res);
        const row = res.erased;
        offerHealthUndo(t('rec_health_erased', { name: v.name }), () => (row
          ? api.putBackVaccination(id, row)
          : api.addVaccination(id, {
            name: v.name, given_on: v.given_on, next_due: v.next_due, note: v.note,
          })));
      } catch (e) {
        logger.warn('vaccination delete failed', e);
        Alert.alert(t('rec_vax'), t('rec_save_failed'));
      } finally {
        setVaxBusy(null);
      }
    };
    Alert.alert(t('rec_vax_remove_q', { name: v.name }), t('rec_health_erase_body'), [
      { text: t('cancel'), style: 'cancel' },
      { text: t('rec_vax_remove'), style: 'destructive', onPress: () => { go(); } },
    ]);
  }, [id, t, offerHealthUndo]);

  const [avatar, setAvatar] = useState<string | null>(null);
  const [savingAvatar, setSavingAvatar] = useState(false);
  useEffect(() => { setAvatar(member?.avatar ?? null); }, [member?.avatar]);

  const saveAvatar = async (next: string | null) => {
    if (!id || savingAvatar || next === avatar) return;
    const previous = avatar;
    setAvatar(next);
    setSavingAvatar(true);
    try {
      // The API takes a string; '' is how you clear it back to the letter.
      await api.updateFamilyMember(id, { avatar: next ?? '' });
    } catch (e: any) {
      setAvatar(previous);
      Alert.alert(t('set_remove_member_error'), apiErrorText(e, t, 'set_please_try_again'));
    } finally {
      setSavingAvatar(false);
    }
  };

  const saveName = async () => {
    const next = nameDraft.trim();
    if (!next || next === displayName) { setRenaming(false); return; }
    setSavingName(true);
    try {
      await api.updateFamilyMember(id, { name: next });
      setDisplayName(next);
      setRenaming(false);
    } catch (e: any) {
      Alert.alert(t('set_remove_member_error'), apiErrorText(e, t, 'set_please_try_again'));
    } finally {
      setSavingName(false);
    }
  };

  const removeMember = useCallback(() => {
    Alert.alert(
      `${t('set_remove')} ${displayName}?`,
      kind === 'kid' ? t('set_remove_member_msg') : t('set_remove_coparent_msg'),
      [
        { text: t('cancel'), style: 'cancel' },
        {
          text: t('set_remove'),
          style: 'destructive',
          onPress: async () => {
            try {
              await api.deleteFamilyMember(id);
              router.back();
            } catch (e: any) {
              Alert.alert(t('set_remove_member_error'), apiErrorText(e, t, 'set_please_try_again'));
            }
          },
        },
      ],
    );
  }, [id, displayName, kind, router, t]);

  // A conversation always opens as its own screen — one door, whether you got
  // here from the Hub or from the person's page.
  const openConversation = useCallback(() => {
    router.push({
      pathname: '/conversation',
      params: { thread, title: displayName, adults: kind === 'parent' ? '1' : '0' },
    });
  }, [router, thread, displayName, kind]);

  const roleLabel = useMemo(() => {
    // The founder is the Owner, not a co-parent — matching the roster badge.
    // Opening your own profile used to badge you "Co-parent", which is wrong for
    // the person who created the household.
    if (kind === 'parent') return member?.is_founder ? t('hub_role_owner') : t('hub_role_coparent');
    if (kind === 'teen') return t('hub_role_teen');
    if (kind === 'kid') return t('hub_role_kid');
    if (kind === 'helper') return t('hub_role_helper');
    return role; // a named family member keeps their own label (Grandma, Nanny…)
  }, [kind, role, t, member?.is_founder]);

  const badgeTone = kind === 'teen'
    ? { bg: ui.lavender, fg: ui.lavenderText }
    : kind === 'kid'
      ? { bg: ui.mint, fg: ui.mintText }
      : kind === 'parent'
        ? { bg: ui.orangeSoft, fg: ui.orangeText }
        : { bg: ui.soft, fg: ui.muted };

  const stars = member?.stars ?? 0;
  const weekEarned = member?.week_earned ?? 0;
  const weeklyTarget = member?.weekly_target ?? 0;

  // A child's stars, the goal and the well-done buttons are in the page's top
  // (KidPageTop); a teen keeps the plain card. The recent-stars list is for both.
  const renderStars = () => (
    <>
      {kind !== 'kid' ? (
        <>
          <View style={styles.starCard}>
            <View style={styles.starBig}>
              <Star color={ui.mintText} size={30} fill={ui.mintText} />
              <Text style={styles.starBigNum}>{stars}</Text>
            </View>
            <Text style={styles.starLbl}>
              {weeklyTarget > 0
                ? t('hub_stars_week', { earned: weekEarned, target: weeklyTarget })
                : t('hub_stars_saved')}
            </Text>
          </View>

          <Text style={styles.sec}>{t('hub_give_stars')}</Text>
          <View style={styles.giveRow}>
            {[1, 3, 5].map((n) => (
              <PressScale
                key={n}
                testID={`member-give-${n}`}
                disabled={busy}
                onPress={() => giveStars(n)}
                style={[styles.giveBtn, busy && { opacity: 0.5 }]}
              >
                <Star color="#fff" size={15} fill="#fff" />
                <Text style={styles.giveBtnText}>+{n}</Text>
              </PressScale>
            ))}
          </View>
        </>
      ) : null}

      {history.length > 0 ? (
        <>
          <Text style={styles.sec}>{t('hub_recent_stars')}</Text>
          {history.map((h) => (
            <View key={h.transaction_id} style={styles.histRow}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.histReason} numberOfLines={1}>{starReasonText(h.reason, t, 'hub_stars_adjustment')}</Text>
                {h.created_at ? (
                  <Text style={styles.histDate}>
                    {new Date(h.created_at).toLocaleDateString(localeFor(lang), { month: 'short', day: 'numeric' })}
                  </Text>
                ) : null}
              </View>
              <Text style={[styles.histDelta, { color: h.delta >= 0 ? ui.mintText : ui.orangeText }]}>
                {h.delta >= 0 ? '+' : ''}{h.delta}★
              </Text>
            </View>
          ))}
        </>
      ) : null}
    </>
  );

  const renderInfo = () => (
    <>
      <View style={styles.infoCard}>
        <Text style={styles.infoTitle}>{t('hub_role_on_team', { role: roleLabel })}</Text>
        <Text style={styles.infoBody}>
          {kind === 'helper' ? t('hub_helper_access') : t('hub_member_access')}
        </Text>
      </View>
      {kind === 'helper' ? (
        <Text style={styles.footNote}>{t('hub_helper_no_chat')}</Text>
      ) : null}
    </>
  );

  // The web build prerenders this route with no query string, so every value
  // taken from params — the name, the role, the thread — differs between that
  // HTML and the first client render. React then discards the whole tree and
  // logs a hydration error. Render the same empty shell both sides start from,
  // and read the params on the next tick. Native mounts immediately, so this
  // costs nothing there.
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  if (!ready) return <SafeAreaView style={styles.safe} edges={['top', 'bottom', 'left', 'right']} />;

  const goBack = () => (router.canGoBack() ? router.back() : router.replace('/(tabs)/kids'));

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'bottom', 'left', 'right']}>
      {kind !== 'kid' ? (
        <View style={styles.header}>
          <PressScale testID="member-back" onPress={goBack} style={styles.backBtn} accessibilityLabel={t('back')}>
            <ChevronLeft color={ui.text} size={22} />
          </PressScale>
          <View style={styles.headMid}>
            <Text style={styles.headName} numberOfLines={2}>{displayName}</Text>
            <View style={[styles.headBadge, { backgroundColor: badgeTone.bg }]}>
              <Text style={[styles.headBadgeText, { color: badgeTone.fg }]}>{roleLabel}</Text>
            </View>
          </View>
          <View style={{ width: 36 }} />
        </View>
      ) : null}

      <KeyboardAwareScrollView contentContainerStyle={kind === 'kid' ? styles.bodyKid : styles.body} keyboardShouldPersistTaps="handled">
        {/* A child's page opens on the child — their colour, their stars,
            what they are saving for — rather than on a grey header. The
            chores and treats themselves are edited on the Family tab. */}
        {kind === 'kid' ? (
          <KidPageTop
            member={member}
            name={displayName}
            avatar={avatar}
            tone={personTone(displayName, members)}
            rewards={rewards}
            owed={owed}
            jobs={jobs?.jobs ?? []}
            busy={busy}
            onBack={goBack}
            onEditJobs={() => router.push('/(tabs)/kids')}
            onGive={giveStars}
            onUseIt={useReward}
            onDoJob={doJob}
          />
        ) : null}
        <View style={kind === 'kid' ? styles.bodyKidInner : null}>
        {kind === 'kid' && !user?.is_helper && !kidsHidden ? (
          <>
            <Text style={styles.sec}>{t('kid_hand_over')}</Text>
            <PressScale testID="member-hand-over" onPress={() => setHandOver(true)} style={styles.row}>
              <View style={[styles.rowIcon, { backgroundColor: ui.mint }]}>
                <Smile color={ui.mintText} size={18} />
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.rowTitle}>{t('member_hand_over', { name: displayName })}</Text>
                <Text style={styles.rowSub} numberOfLines={1}>{t('kid_hand_over_sub')}</Text>
              </View>
              <ChevronRight color={ui.muted} size={18} />
            </PressScale>
          </>
        ) : null}
        {/* The conversation is a door, not the page: it opens as its own screen,
            the same one the Hub opens, so there is a single chat surface. Not on
            your OWN profile — you cannot message yourself, and offering
            "Message Roland" to Roland reads as a bug. */}
        {canChat && !member?.is_me ? (
          <>
            <Text style={styles.sec}>{t('hub_conversation')}</Text>
            <PressScale testID="member-open-chat" onPress={openConversation} style={styles.row}>
              <View style={[styles.rowIcon, { backgroundColor: ui.orangeSoft }]}>
                <MessageCircle color={ui.orangeText} size={18} />
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.rowTitle}>{t('hub_message_name', { name: displayName })}</Text>
                <Text style={styles.rowSub} numberOfLines={1}>
                  {kind === 'parent' ? t('chat_empty_adults') : t('chat_empty_teen')}
                </Text>
              </View>
              <ChevronRight color={ui.muted} size={18} />
            </PressScale>
          </>
        ) : null}

        {showsStars ? renderStars() : null}
        {kind === 'helper' || kind === 'member' ? renderInfo() : null}

        {/* Key facts — what a family IS, as opposed to what it is doing.
            Above Manage, because this is the half a parent comes back for. */}
        {recordState === 'failed' ? (
          /* Tappable to retry, the same shape the Feed uses for a failed load.
             A section that is simply absent reads as "this child has no
             record", which on an allergy is the wrong thing to believe. */
          <>
            <Text style={styles.sec}>{t('rec_title')}</Text>
            <PressScale testID="record-retry" onPress={loadRecord} style={styles.recCard}>
              <Text style={styles.recEmptyAll}>{t('rec_load_failed')}</Text>
            </PressScale>
          </>
        ) : null}

        {recordState === 'loading' && !record ? (
          <>
            <Text style={styles.sec}>{t('rec_title')}</Text>
            <View style={styles.recCard}>
              <ActivityIndicator color={ui.muted} size="small" />
            </View>
          </>
        ) : null}

        {record && recordState !== 'failed' ? (
          <>
            <Text style={styles.sec}>{t('rec_title')}</Text>
            <Text style={styles.recSub}>{t('rec_sub')}</Text>

            {!record.can_edit ? (
              <View style={styles.recNote}>
                <Eye color={ui.muted} size={15} />
                <Text style={styles.recNoteText}>{t('rec_helper_note')}</Text>
              </View>
            ) : null}

            {/* A reader sees what is filled in; an editor sees the blanks.
                A carer opening this wants the allergy, and ten rows of
                "Nothing recorded yet" is where the one line that matters goes
                to hide. A parent needs the blanks — they are the invitation to
                fill them. */}
            {visibleGroups.length === 0 ? (
              <View style={styles.recCard}>
                <Text style={styles.recEmptyAll}>{t('rec_empty')}</Text>
              </View>
            ) : visibleGroups.map((group) => (
              <View key={group.key} style={styles.recCard}>
                <Text style={styles.recGroup}>{t(group.title)}</Text>
                {group.fields.map(([field, label, placeholder]) => (
                  <RecordField
                    key={field}
                    testID={`record-${field}`}
                    label={t(label)}
                    placeholder={placeholder ? t(placeholder) : ''}
                    value={record[field] ?? ''}
                    editable={record.can_edit}
                    saving={savingField === field}
                    onSave={(next) => saveField(field, next)}
                  />
                ))}
              </View>
            ))}

            {/* Vaccinations — the one part of the record that is a LIST.
                Care tier, like the allergy above it: a nanny at a clinic desk
                is exactly who is asked "when was the last one?".
                Hidden entirely from a reader when empty, for the same reason
                the blank text fields are: a carer opening this wants the one
                line that matters, not a section inviting them to fill it. */}
            {/* What somebody is taking NOW, above the vaccination history.
                A carer opening this record is far more often checking today's
                course than last year's booster, and the order of the page is
                the order of the question being asked.

                Hidden entirely from a reader when empty, like the blank text
                fields: an empty section invites a parent to fill it and tells
                a carer nothing. */}
            {record.can_edit || allMedicines.length > 0 ? (
              <View style={styles.recCard} testID="record-medicines">
                <View style={styles.recGroupRow}>
                  <Text style={styles.recGroup}>{t('rec_med')}</Text>
                  <Pill color={ui.muted} size={14} />
                </View>

                {medicines.length === 0 ? (
                  <Text style={styles.recEmptyAll}>
                    {t(pastMedicines.length > 0 ? 'rec_med_none_now' : 'rec_med_empty')}
                  </Text>
                ) : medicines.map((m) => (
                  <View key={m.med_id} style={styles.vaxRow} testID={`med-${m.med_id}`}>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={styles.vaxName} numberOfLines={2}>{m.name}</Text>
                      {m.dose ? (
                        <Text style={styles.vaxWhen} testID={`med-dose-${m.med_id}`}>
                          {m.dose}
                        </Text>
                      ) : null}
                      {/* The times as they were chosen, read straight out.
                          Never rendered as "3 times a day": the whole point of
                          storing moments is that nobody downstream has to
                          turn a frequency back into hours. */}
                      {m.times.length > 0 ? (
                        <View style={styles.medTimes} testID={`med-times-${m.med_id}`}>
                          {m.times.map((at) => (
                            <View key={at} style={styles.medTime}>
                              <Text style={styles.medTimeText}>{at}</Text>
                            </View>
                          ))}
                        </View>
                      ) : null}
                      {m.ends_on ? (
                        <Text style={styles.vaxWhen} testID={`med-until-${m.med_id}`}>
                          {t('rec_med_until', { date: m.ends_on })}
                        </Text>
                      ) : null}
                      {m.note ? <Text style={styles.vaxNote}>{m.note}</Text> : null}
                    </View>
                    {medBusy === m.med_id ? (
                      <ActivityIndicator color={ui.muted} size="small" />
                    ) : record.can_edit ? (
                      <View style={styles.medActions}>
                        <PressScale
                          testID={`med-stop-${m.med_id}`}
                          onPress={() => stopMedicine(m, true)}
                          style={styles.medStop}
                          accessibilityRole="button"
                        >
                          <Text style={styles.medStopText}>{t('rec_med_stop')}</Text>
                        </PressScale>
                        <PressScale
                          testID={`med-remove-${m.med_id}`}
                          onPress={() => removeMedicine(m)}
                          style={styles.vaxRemove}
                          accessibilityLabel={t('rec_med_remove')}
                        >
                          <Trash2 color={ui.muted} size={16} />
                        </PressScale>
                      </View>
                    ) : null}
                  </View>
                ))}

                {/* Médicaments passés: stopped, kept, out of the way. */}
                {pastMedicines.length > 0 ? (
                  <View testID="record-medicines-past" style={styles.medPast}>
                    <Text style={styles.recGroup}>{t('rec_med_past')}</Text>
                    {pastMedicines.map((m) => (
                      <View key={m.med_id} style={styles.vaxRow} testID={`med-past-${m.med_id}`}>
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text style={styles.vaxName} numberOfLines={2}>{m.name}</Text>
                          {m.dose ? <Text style={styles.vaxWhen}>{m.dose}</Text> : null}
                          <Text style={styles.vaxWhen} testID={`med-stopped-${m.med_id}`}>
                            {t('rec_med_stopped_on', { date: m.stopped_on })}
                          </Text>
                        </View>
                        {medBusy === m.med_id ? (
                          <ActivityIndicator color={ui.muted} size="small" />
                        ) : record.can_edit ? (
                          <View style={styles.medActions}>
                            <PressScale
                              testID={`med-resume-${m.med_id}`}
                              onPress={() => stopMedicine(m, false)}
                              style={styles.medStop}
                              accessibilityRole="button"
                            >
                              <Text style={styles.medStopText}>{t('rec_med_resume')}</Text>
                            </PressScale>
                            <PressScale
                              testID={`med-remove-${m.med_id}`}
                              onPress={() => removeMedicine(m)}
                              style={styles.vaxRemove}
                              accessibilityLabel={t('rec_med_remove')}
                            >
                              <Trash2 color={ui.muted} size={16} />
                            </PressScale>
                          </View>
                        ) : null}
                      </View>
                    ))}
                  </View>
                ) : null}

                {record.can_edit ? (
                  <View style={styles.vaxAdd}>
                    <TextInput
                      testID="med-new-name"
                      value={newMed.name}
                      onChangeText={(x) => setNewMed((p) => ({ ...p, name: x }))}
                      placeholder={t('rec_med_ph_name')}
                      placeholderTextColor={ui.muted}
                      style={[styles.recInput, styles.vaxInputName, !newMed.name && styles.recExample]}
                      maxLength={120}
                    />
                    <View style={styles.vaxDates}>
                      <View style={styles.vaxDateBox}>
                        <Text style={styles.vaxMini}>{t('rec_med_dose')}</Text>
                        <TextInput
                          testID="med-new-dose"
                          value={newMed.dose}
                          onChangeText={(x) => setNewMed((p) => ({ ...p, dose: x }))}
                          placeholder={t('rec_med_ph_dose')}
                          placeholderTextColor={ui.muted}
                          style={[styles.recInput, !newMed.dose && styles.recExample]}
                          maxLength={80}
                        />
                      </View>
                      <View style={styles.vaxDateBox}>
                        <Text style={styles.vaxMini}>{t('rec_med_times')}</Text>
                        <TextInput
                          testID="med-new-times"
                          value={newMed.times}
                          onChangeText={(x) => setNewMed((p) => ({ ...p, times: x }))}
                          placeholder={t('rec_med_ph_times')}
                          placeholderTextColor={ui.muted}
                          style={[styles.recInput, !newMed.times && styles.recExample]}
                          autoCapitalize="none"
                          maxLength={40}
                        />
                      </View>
                    </View>
                    <View style={styles.vaxDates}>
                      <View style={styles.vaxDateBox}>
                        <Text style={styles.vaxMini}>{t('rec_med_from')}</Text>
                        <TextInput
                          testID="med-new-starts"
                          value={newMed.starts_on}
                          onChangeText={(x) => setNewMed((p) => ({ ...p, starts_on: x }))}
                          placeholder={t('rec_vax_ph_date')}
                          placeholderTextColor={ui.muted}
                          style={styles.recInput}
                          autoCapitalize="none"
                          maxLength={10}
                        />
                      </View>
                      <View style={styles.vaxDateBox}>
                        <Text style={styles.vaxMini}>{t('rec_med_to')}</Text>
                        <TextInput
                          testID="med-new-ends"
                          value={newMed.ends_on}
                          onChangeText={(x) => setNewMed((p) => ({ ...p, ends_on: x }))}
                          placeholder={t('rec_vax_ph_date')}
                          placeholderTextColor={ui.muted}
                          style={styles.recInput}
                          autoCapitalize="none"
                          maxLength={10}
                        />
                      </View>
                    </View>
                    <PressScale
                      testID="med-add"
                      onPress={addMedicine}
                      disabled={!newMed.name.trim() || medBusy === 'new'}
                      style={[styles.vaxAddBtn,
                        (!newMed.name.trim() || medBusy === 'new') && styles.vaxAddOff]}
                    >
                      {medBusy === 'new'
                        ? <ActivityIndicator color={'#FFFFFF'} size="small" />
                        : <Plus color={'#FFFFFF'} size={16} />}
                      <Text style={styles.vaxAddText}>{t('rec_med_add')}</Text>
                    </PressScale>
                  </View>
                ) : null}
              </View>
            ) : null}

            {record.can_edit || vaccinations.length > 0 ? (
              <View style={styles.recCard} testID="record-vaccinations">
                <View style={styles.recGroupRow}>
                  <Text style={styles.recGroup}>{t('rec_vax')}</Text>
                  <Syringe color={ui.muted} size={14} />
                </View>

                {vaccinations.length === 0 ? (
                  <Text style={styles.recEmptyAll}>{t('rec_vax_empty')}</Text>
                ) : vaccinations.map((v) => {
                  const state = dueState(v.next_due);
                  return (
                    <View key={v.vax_id} style={styles.vaxRow} testID={`vax-${v.vax_id}`}>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text style={styles.vaxName} numberOfLines={2}>{v.name}</Text>
                        {/* The dates stay editable in place. A date typed
                            wrongly has to be correctable without deleting the
                            row, because deleting it takes the note with it. */}
                        {record.can_edit ? (
                          <View style={styles.vaxDates}>
                            <View style={styles.vaxDateBox}>
                              <Text style={styles.vaxMini}>{t('rec_vax_given')}</Text>
                              <RecordField
                                testID={`vax-given-${v.vax_id}`}
                                label=""
                                value={v.given_on}
                                placeholder={t('rec_vax_ph_date')}
                                editable
                                bare
                                saving={false}
                                onSave={(next) => {
                                  if (next !== v.given_on) {
                                    saveVaccination(v.vax_id, { given_on: next });
                                  }
                                }}
                              />
                            </View>
                            <View style={styles.vaxDateBox}>
                              <Text style={styles.vaxMini}>{t('rec_vax_due')}</Text>
                              <RecordField
                                testID={`vax-due-edit-${v.vax_id}`}
                                label=""
                                value={v.next_due}
                                placeholder={t('rec_vax_ph_date')}
                                editable
                                bare
                                saving={false}
                                onSave={(next) => {
                                  if (next !== v.next_due) {
                                    saveVaccination(v.vax_id, { next_due: next });
                                  }
                                }}
                              />
                            </View>
                          </View>
                        ) : (
                          <Text style={styles.vaxWhen}>
                            {v.given_on || t('rec_vax_undated')}
                          </Text>
                        )}
                        {v.next_due ? (
                          <View style={styles.vaxDueRow}>
                            <Text
                              testID={`vax-due-${v.vax_id}`}
                              style={[
                                styles.vaxDue,
                                state === 'due' && styles.vaxDueNow,
                                state === 'soon' && styles.vaxDueSoon,
                              ]}
                            >
                              {state === 'due' ? t('rec_vax_overdue')
                                : state === 'soon' ? t('rec_vax_soon')
                                : t('rec_vax_due_on', { date: v.next_due })}
                            </Text>
                            {/* The date beside the chip, but only for a
                                reader: an editor already has it in the field
                                directly above, and printing it twice makes the
                                row look like it holds two different dates. */}
                            {state !== 'none' && !record.can_edit ? (
                              <Text style={styles.vaxWhen}>{v.next_due}</Text>
                            ) : null}
                          </View>
                        ) : null}
                        {v.note ? <Text style={styles.vaxNote}>{v.note}</Text> : null}
                      </View>
                      {vaxBusy === v.vax_id ? (
                        <ActivityIndicator color={ui.muted} size="small" />
                      ) : record.can_edit ? (
                        <PressScale
                          testID={`vax-remove-${v.vax_id}`}
                          onPress={() => removeVaccination(v)}
                          style={styles.vaxRemove}
                          accessibilityLabel={t('rec_vax_remove')}
                        >
                          <Trash2 color={ui.muted} size={16} />
                        </PressScale>
                      ) : null}
                    </View>
                  );
                })}

                {record.can_edit ? (
                  <View style={styles.vaxAdd}>
                    <TextInput
                      testID="vax-new-name"
                      value={newVax.name}
                      onChangeText={(x) => setNewVax((p) => ({ ...p, name: x }))}
                      placeholder={t('rec_vax_ph_name')}
                      placeholderTextColor={ui.muted}
                      style={[styles.recInput, styles.vaxInputName, !newVax.name && styles.recExample]}
                      maxLength={120}
                    />
                    <View style={styles.vaxDates}>
                      <View style={styles.vaxDateBox}>
                        <Text style={styles.vaxMini}>{t('rec_vax_given')}</Text>
                        <TextInput
                          testID="vax-new-given"
                          value={newVax.given_on}
                          onChangeText={(x) => setNewVax((p) => ({ ...p, given_on: x }))}
                          placeholder={t('rec_vax_ph_date')}
                          placeholderTextColor={ui.muted}
                          style={styles.recInput}
                          autoCapitalize="none"
                          maxLength={10}
                        />
                      </View>
                      <View style={styles.vaxDateBox}>
                        <Text style={styles.vaxMini}>{t('rec_vax_due')}</Text>
                        <TextInput
                          testID="vax-new-due"
                          value={newVax.next_due}
                          onChangeText={(x) => setNewVax((p) => ({ ...p, next_due: x }))}
                          placeholder={t('rec_vax_ph_date')}
                          placeholderTextColor={ui.muted}
                          style={styles.recInput}
                          autoCapitalize="none"
                          maxLength={10}
                        />
                      </View>
                    </View>
                    <PressScale
                      testID="vax-add"
                      onPress={addVaccination}
                      disabled={!newVax.name.trim() || vaxBusy === 'new'}
                      style={[styles.vaxAddBtn,
                        (!newVax.name.trim() || vaxBusy === 'new') && styles.vaxAddOff]}
                    >
                      {vaxBusy === 'new'
                        ? <ActivityIndicator color={'#FFFFFF'} size="small" />
                        : <Plus color={'#FFFFFF'} size={16} />}
                      <Text style={styles.vaxAddText}>{t('rec_vax_add')}</Text>
                    </PressScale>
                  </View>
                ) : null}
              </View>
            ) : null}

            {/* The identifiers, and the fact of them.
                A helper is told the drawer exists and is not theirs, rather
                than shown nothing — silence would send them asking a parent
                for a number that is already recorded here. */}
            <View style={styles.recCard}>
              <View style={styles.recGroupRow}>
                <Text style={styles.recGroup}>{t('rec_ids')}</Text>
                {record.private_hidden ? (
                  <View style={styles.recLock}>
                    <Shield color={ui.muted} size={12} />
                    <Text style={styles.recLockText}>{t('rec_hidden')}</Text>
                  </View>
                ) : null}
              </View>
              {record.private_hidden ? null : (
                <>
                  <RecordField
                    testID="record-medical_number"
                    label={t('rec_medical_number')}
                    value={record.medical_number ?? ''}
                    editable={record.can_edit}
                    saving={savingField === 'medical_number'}
                    onSave={(next) => saveField('medical_number', next)}
                  />
                  <RecordField
                    testID="record-insurance_policy"
                    label={t('rec_policy')}
                    value={record.insurance_policy ?? ''}
                    editable={record.can_edit}
                    saving={savingField === 'insurance_policy'}
                    onSave={(next) => saveField('insurance_policy', next)}
                  />
                </>
              )}
            </View>
          </>
        ) : null}

        {/* Manage — the reason Settings no longer needs a members section. */}
        <Text style={styles.sec}>{t('hub_manage')}</Text>

        <View style={styles.pictureBox}>
          <View style={styles.pictureHead}>
            <PersonAvatar name={displayName} avatar={avatar} size={40} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.rowTitle}>{t('hub_picture')}</Text>
              <Text style={styles.rowSub} numberOfLines={2}>{t('hub_picture_sub')}</Text>
            </View>
          </View>
          <AvatarPicker name={displayName} value={avatar} onPick={saveAvatar} busy={savingAvatar} forChild={showsStars} />
        </View>

        {renaming ? (
          <View style={styles.renameBox}>
            <TextInput
              testID="member-rename-input" returnKeyType="done" onSubmitEditing={() => saveName()}
              value={nameDraft}
              onChangeText={setNameDraft}
              placeholder={displayName}
              placeholderTextColor={ui.muted}
              style={styles.renameInput}
              autoFocus
              maxLength={40}
            />
            <PressScale testID="member-rename-save" onPress={saveName} disabled={savingName} style={[styles.saveBtn, savingName && { opacity: 0.6 }]}>
              {savingName ? <ActivityIndicator color="#fff" size="small" /> : <Text style={styles.saveBtnText}>{t('save')}</Text>}
            </PressScale>
          </View>
        ) : (
          <PressScale testID="member-rename" onPress={() => { setNameDraft(displayName); setRenaming(true); }} style={styles.act}>
            <Pencil color={ui.muted} size={17} />
            <Text style={styles.actText}>{t('hub_rename')}</Text>
          </PressScale>
        )}

        <View style={styles.act}>
          <Shield color={ui.muted} size={17} />
          <Text style={styles.actText}>{t('hub_role_row', { role: roleLabel })}</Text>
        </View>

        {/* A PIN guards kid mode on a shared device, so it only means something
            for a managed child. Offering it on a co-parent would be a control
            that does nothing. */}
        {kind === 'kid' ? (
          <PressScale testID="member-pin" onPress={() => setPinOpen(true)} style={styles.act}>
            <KeyRound color={ui.muted} size={17} />
            <Text style={styles.actText}>{member?.has_pin ? t('kids_change_pin') : t('kids_set_pin')}</Text>
          </PressScale>
        ) : null}

        {/* You cannot remove yourself, and the founder is the one parent nobody
            can remove — the server enforces both; the UI should not tempt. */}
        {member && !member.is_me && !member.is_founder ? (
          <PressScale testID="member-remove" onPress={removeMember} style={styles.act}>
            <Trash2 color={ui.danger} size={17} />
            <Text style={[styles.actText, { color: ui.danger }]}>{t('hub_remove')}</Text>
          </PressScale>
        ) : null}
        </View>
      </KeyboardAwareScrollView>


      <HandOverSheet visible={handOver} onClose={() => setHandOver(false)} />
      <PinPadModal
        visible={pinOpen}
        mode="set"
        title={member?.has_pin ? t('kids_change_pin') : t('kids_set_pin')}
        subtitle={displayName}
        onClose={() => setPinOpen(false)}
        onSubmit={async (pin) => {
          try {
            await api.setMemberPin(id, pin);
            await loadMember();
            setPinOpen(false);
            return true;
          } catch (e) {
            logger.warn('set pin failed', e);
            return false;
          }
        }}
      />
      <AppToast visible={Boolean(toast)} message={toast?.message || null} tone={toast?.tone || 'info'} action={toast?.action ?? null} />
    </SafeAreaView>
  );
}

const createStyles = (ui: UIColors) => StyleSheet.create({
  safe: { flex: 1, backgroundColor: ui.bg },
  header: {
    flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingBottom: 10,
    borderBottomWidth: 1, borderBottomColor: ui.line,
  },
  backBtn: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  headMid: { flex: 1, alignItems: 'center', gap: 4 },
  headName: { fontFamily: 'Figtree_800ExtraBold', fontSize: 18, color: ui.text, maxWidth: '90%', textAlign: 'center' },
  headBadge: { borderRadius: 999, paddingHorizontal: 9, paddingVertical: 2 },
  headBadgeText: { fontFamily: 'Figtree_700Bold', fontSize: 10.5, letterSpacing: 0.4, textTransform: 'uppercase' },

  segt: {
    flexDirection: 'row', gap: 4, margin: 14, padding: 3,
    backgroundColor: ui.soft, borderWidth: 1, borderColor: ui.line, borderRadius: 12,
  },
  segBtn: { flex: 1, alignItems: 'center', paddingVertical: 8, borderRadius: 9 },
  segOn: { backgroundColor: ui.card },
  segText: { fontFamily: 'Figtree_700Bold', fontSize: 13, color: ui.muted },
  segTextOn: { color: ui.text },

  body: { paddingHorizontal: 20, paddingTop: 14, paddingBottom: 40 },
  // The child's tinted top runs edge to edge; the rest of the page keeps the
  // usual gutter underneath it.
  bodyKid: { paddingBottom: 40 },
  bodyKidInner: { paddingHorizontal: 20, paddingTop: 22 },

  starCard: {
    alignItems: 'center', backgroundColor: ui.mint, borderRadius: 20, paddingVertical: 22,
    borderWidth: 1, borderColor: ui.line, marginBottom: 18,
  },
  starBig: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  starBigNum: { fontFamily: 'Figtree_800ExtraBold', fontSize: 40, color: ui.mintText },
  starLbl: { fontFamily: 'Figtree_600SemiBold', fontSize: 13, color: ui.mintText, marginTop: 6, opacity: 0.9 },

  sec: { fontFamily: 'Figtree_800ExtraBold', fontSize: 11, letterSpacing: 0.8, textTransform: 'uppercase', color: ui.muted, marginBottom: 10, marginTop: 4 },
  giveRow: { flexDirection: 'row', gap: 10, marginBottom: 22 },
  giveBtn: {
    flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6,
    backgroundColor: ui.orange, borderRadius: 14, paddingVertical: 13,
  },
  giveBtnText: { fontFamily: 'Figtree_800ExtraBold', fontSize: 15, color: '#fff' },

  histRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: ui.card,
    borderWidth: 1, borderColor: ui.line, borderRadius: 12, paddingVertical: 11, paddingHorizontal: 13, marginBottom: 8,
  },
  histReason: { fontFamily: 'Figtree_600SemiBold', fontSize: 13.5, color: ui.text },
  histDate: { fontFamily: 'Figtree_400Regular', fontSize: 12, color: ui.muted, marginTop: 2 },
  histDelta: { fontFamily: 'Figtree_800ExtraBold', fontSize: 14 },

  infoCard: { backgroundColor: ui.card, borderWidth: 1, borderColor: ui.line, borderRadius: 18, padding: 18 },
  infoTitle: { fontFamily: 'Figtree_800ExtraBold', fontSize: 16, color: ui.text, marginBottom: 6 },
  infoBody: { fontFamily: 'Figtree_400Regular', fontSize: 14, color: ui.muted, lineHeight: 20 },
  row: {
    flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: ui.card,
    borderWidth: 1, borderColor: ui.line, borderRadius: 16, padding: 13, marginBottom: 8,
  },
  rowIcon: { width: 38, height: 38, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  rowTitle: { fontFamily: 'Figtree_700Bold', fontSize: 15, color: ui.text },
  rowSub: { fontFamily: 'Figtree_400Regular', fontSize: 12.5, color: ui.muted, marginTop: 2 },
  act: {
    flexDirection: 'row', alignItems: 'center', gap: 11, backgroundColor: ui.soft,
    borderWidth: 1, borderColor: ui.line, borderRadius: 12, paddingVertical: 13, paddingHorizontal: 13,
    marginBottom: 8,
  },
  // flex so a long label (German's 'Aus dem Haushalt entfernen') wraps inside
  // the row instead of pushing the row wider than the screen.
  actText: { flex: 1, fontFamily: 'Figtree_600SemiBold', fontSize: 14.5, color: ui.text },
  recSub: { fontFamily: 'Figtree_400Regular', fontSize: 12.5, color: ui.muted, marginTop: -6, marginBottom: 10 },
  recNote: {
    flexDirection: 'row', alignItems: 'flex-start', gap: 8, backgroundColor: ui.soft,
    borderRadius: 14, padding: 11, marginBottom: 10,
  },
  recNoteText: { flex: 1, fontFamily: 'Figtree_500Medium', fontSize: 12.5, lineHeight: 17, color: ui.muted },
  recCard: {
    backgroundColor: ui.card, borderWidth: 1, borderColor: ui.line,
    borderRadius: 16, paddingHorizontal: 14, paddingVertical: 6, marginBottom: 10,
  },
  recGroup: { fontFamily: 'Figtree_800ExtraBold', fontSize: 12, letterSpacing: 0.4, textTransform: 'uppercase', color: ui.muted, marginTop: 10, marginBottom: 4 },
  recGroupRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  recLock: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  recLockText: { fontFamily: 'Figtree_600SemiBold', fontSize: 11, color: ui.muted },
  recField: { paddingVertical: 8, borderTopWidth: 1, borderTopColor: ui.line },
  recFieldBare: { paddingVertical: 0 },
  recLabel: { fontFamily: 'Figtree_600SemiBold', fontSize: 12, color: ui.muted, marginBottom: 3 },
  recInput: {
    fontFamily: 'Figtree_500Medium', fontSize: 15, color: ui.text,
    paddingVertical: 6, minHeight: 34,
  },
  recValue: { fontFamily: 'Figtree_500Medium', fontSize: 15, color: ui.text, paddingVertical: 6, minHeight: 34 },
  recSpin: { position: 'absolute', right: 0, top: 12 },
  recEmptyAll: { fontFamily: 'Figtree_500Medium', fontSize: 14, color: ui.muted, paddingVertical: 14 },
  vaxRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    paddingVertical: 10, borderTopWidth: 1, borderTopColor: ui.line,
  },
  vaxName: { fontFamily: 'Figtree_600SemiBold', fontSize: 15, color: ui.text },
  vaxWhen: { fontFamily: 'Figtree_500Medium', fontSize: 12.5, color: ui.muted, marginTop: 2 },
  vaxNote: { fontFamily: 'Figtree_500Medium', fontSize: 12.5, color: ui.muted, marginTop: 3 },
  vaxDueRow: { flexDirection: 'row', alignItems: 'center', gap: 7, marginTop: 5, flexWrap: 'wrap' },
  // A plain future date is just information; the two that need a parent to DO
  // something get a fill, so the list can be scanned rather than read.
  vaxDue: { fontFamily: 'Figtree_600SemiBold', fontSize: 12, color: ui.muted },
  vaxDueNow: {
    color: ui.danger, backgroundColor: ui.dangerSoft,
    paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, overflow: 'hidden',
  },
  vaxDueSoon: {
    color: ui.goldText, backgroundColor: ui.gold,
    paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, overflow: 'hidden',
  },
  medTimes: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 5 },
  medTime: { paddingHorizontal: 9, paddingVertical: 3, borderRadius: 99,
             backgroundColor: ui.bg, borderWidth: 1, borderColor: '#E7E3DC' },
  medTimeText: { fontFamily: 'Figtree_700Bold', fontSize: 12, color: ui.text },
  vaxRemove: { padding: 6 },
  // An example in an empty field, never mistaken for a recorded value.
  // The italic face itself: fontStyle alone is ignored on iOS for a custom
  // font, and only faked on Android.
  recExample: { fontFamily: 'Figtree_500Medium_Italic' },
  medActions: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  medStop: {
    height: 30, paddingHorizontal: 10, borderRadius: 15, borderWidth: 1, borderColor: ui.line,
    backgroundColor: ui.soft, alignItems: 'center', justifyContent: 'center',
  },
  medStopText: { fontFamily: 'Figtree_700Bold', fontSize: 12, color: ui.text },
  medPast: { marginTop: 6 },
  vaxAdd: { borderTopWidth: 1, borderTopColor: ui.line, paddingTop: 10, paddingBottom: 12, gap: 8 },
  vaxInputName: {
    borderWidth: 1, borderColor: ui.line, borderRadius: 12,
    paddingHorizontal: 10, backgroundColor: ui.soft,
  },
  // Two date boxes side by side, wrapping to one column when the labels
  // ("Date der Impfung") are long enough to need it.
  vaxDates: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
  vaxDateBox: { flex: 1, minWidth: 130 },
  vaxMini: { fontFamily: 'Figtree_600SemiBold', fontSize: 11, color: ui.muted },
  vaxAddBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7,
    backgroundColor: ui.orangeDeep, borderRadius: 12, paddingVertical: 11, minHeight: 44,
  },
  vaxAddOff: { opacity: 0.45 },
  vaxAddText: { fontFamily: 'Figtree_700Bold', fontSize: 14, color: '#FFFFFF' },
  pictureBox: {
    backgroundColor: ui.card, borderWidth: 1, borderColor: ui.line,
    borderRadius: 16, padding: 14, gap: 12, marginBottom: 10,
  },
  pictureHead: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  renameBox: { flexDirection: 'row', alignItems: 'center', gap: 9, marginBottom: 8 },
  renameInput: {
    flex: 1, backgroundColor: ui.card, borderWidth: 1, borderColor: ui.line, borderRadius: 12,
    paddingHorizontal: 14, paddingVertical: 12, fontFamily: 'Figtree_500Medium', fontSize: 15, color: ui.text,
  },
  saveBtn: {
    backgroundColor: ui.orange, borderRadius: 12, paddingHorizontal: 18, paddingVertical: 13,
    alignItems: 'center', justifyContent: 'center', minWidth: 84,
  },
  saveBtnText: { fontFamily: 'Figtree_800ExtraBold', fontSize: 14, color: '#fff' },
  footNote: {
    fontFamily: 'Figtree_500Medium', fontSize: 12.5, color: ui.muted, lineHeight: 18,
    backgroundColor: ui.soft, borderRadius: 12, padding: 12, marginTop: 16,
  },
});
