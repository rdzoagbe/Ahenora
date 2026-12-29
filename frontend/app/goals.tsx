import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Alert, Platform, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect, useRouter } from 'expo-router';
import { Check, ChevronLeft, Pencil, Plus, Target, Trash2, X } from 'lucide-react-native';

import { webConfirm } from '../src/confirm';
import { PressScale } from '../src/components/PressScale';
import AppToast from '../src/components/AppToast';
import { useToast } from '../src/hooks/useToast';
import KeyboardAwareBottomSheet from '../src/components/KeyboardAwareBottomSheet';
import { ProgressBar, useUI, UIColors } from '../src/components/Kit';
import { useStore } from '../src/store';
import { api, FamilyMember, YearGoal, YearGoalsBoard } from '../src/api';
import { logger } from '../src/logger';
import { localeFor } from '../src/utils/date';
import { cleanSteps, goalProgress, goalYear, goalsLine, goalsSummary, groupGoals, hasRoom, monthName } from '../src/yearGoals';

/**
 * Goals for the year: what the family together, and each person in it, wants
 * to have achieved by December. Reached from the card at the top of Family.
 *
 * Not a habit tracker. A goal is a sentence, optionally a few steps and a
 * month, and it ends when somebody says "we achieved this". Everything here is
 * visible to the whole household; a helper never reaches the screen.
 */

type Draft = {
  goalId: string | null;
  ownerId: string | null;
  title: string;
  steps: { step_id?: string; text: string }[];
  month: number | null;
};

const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

export default function GoalsRoute() {
  const ui = useUI();
  const router = useRouter();
  const { t, lang } = useStore();
  const { toast, showToast } = useToast();
  const styles = useMemo(() => createStyles(ui), [ui]);
  const locale = localeFor(lang);
  const year = goalYear();

  const [board, setBoard] = useState<YearGoalsBoard | null>(null);
  const [members, setMembers] = useState<FamilyMember[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);

  const goBack = useCallback(
    () => (router.canGoBack() ? router.back() : router.replace('/(tabs)/kids')),
    [router],
  );

  const load = useCallback(async () => {
    try {
      const [b, m] = await Promise.all([api.yearGoals(year), api.familyMembers().catch(() => [])]);
      setBoard(b);
      // A helper sees none of this, so a goal is never set for one.
      setMembers(m.filter((x) => x.standing !== 'helper'));
    } catch (e) {
      // A refresh that fails keeps what is on screen (and any goal being
      // typed). Only a first load that fails has nothing to show.
      logger.warn('year goals load failed', e);
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, [year]);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  // Not open yet (or a helper who followed a link here): there is nothing to
  // show, and the screen says nothing on the way out, not even its name.
  useEffect(() => {
    if (loading) return;
    if (board ? !board.available : loadFailed) goBack();
  }, [loading, loadFailed, board, goBack]);

  const goals = useMemo(() => board?.goals || [], [board]);
  const maxPer = board?.max_per_owner ?? 5;
  const maxSteps = board?.max_steps ?? 8;
  const summary = goalsSummary(goals);
  const groups = useMemo(() => groupGoals(goals, members), [goals, members]);
  const open = goals.find((g) => g.goal_id === openId) || null;

  const put = useCallback((goal: YearGoal) => {
    setBoard((b) => (b ? {
      ...b,
      goals: b.goals.some((g) => g.goal_id === goal.goal_id)
        ? b.goals.map((g) => (g.goal_id === goal.goal_id ? goal : g))
        : [...b.goals, goal],
    } : b));
  }, []);

  const failed = useCallback((what: string, e: unknown) => {
    logger.warn(what, e);
    showToast(t('yg_error'), 'error');
  }, [showToast, t]);

  const ownerName = useCallback(
    (id: string | null) => (id ? members.find((m) => m.member_id === id)?.name || t('yg_together') : t('yg_together')),
    [members, t],
  );

  const startNew = useCallback(() => {
    // Start on the first owner who still has room, together first.
    const owners: (string | null)[] = [null, ...members.map((m) => m.member_id)];
    const first = owners.find((o) => hasRoom(goals, o, maxPer));
    setDraft({ goalId: null, ownerId: first === undefined ? null : first, title: '', steps: [{ text: '' }], month: null });
  }, [members, goals, maxPer]);

  const startEdit = useCallback((goal: YearGoal) => {
    setOpenId(null);
    setDraft({
      goalId: goal.goal_id,
      ownerId: goal.owner_member_id,
      title: goal.title,
      steps: goal.steps.map((s) => ({ step_id: s.step_id, text: s.text })),
      month: goal.target_month,
    });
  }, []);

  const save = useCallback(async () => {
    if (!draft || busy) return;
    const title = draft.title.trim();
    if (!title) return;
    if (!draft.goalId && !hasRoom(goals, draft.ownerId, maxPer)) {
      showToast(t('yg_limit', { name: ownerName(draft.ownerId), n: maxPer }), 'error');
      return;
    }
    const steps = cleanSteps(draft.steps, maxSteps);
    setBusy(true);
    try {
      const saved = draft.goalId
        ? await api.editYearGoal(draft.goalId, { title, steps, target_month: draft.month })
        : await api.createYearGoal({
          year, owner_member_id: draft.ownerId, title,
          steps: steps.map((s) => ({ text: s.text })), target_month: draft.month,
        });
      put(saved);
      setDraft(null);
    } catch (e) {
      if ((e as { status?: number })?.status === 409) {
        showToast(t('yg_limit', { name: ownerName(draft.ownerId), n: maxPer }), 'error');
      } else failed('save goal failed', e);
    } finally {
      setBusy(false);
    }
  }, [draft, busy, goals, maxPer, maxSteps, year, put, failed, showToast, t, ownerName]);

  const tick = useCallback(async (goalId: string, stepId: string, done: boolean) => {
    // Shown at once, and put back if the server refuses. Only this one step
    // is touched either way: two quick ticks answer in any order, and a
    // whole-goal copy from the first would undo the second on screen.
    const setStep = (value: boolean) => setBoard((b) => (b ? {
      ...b,
      goals: b.goals.map((g) => {
        if (g.goal_id !== goalId) return g;
        const steps = g.steps.map((s) => (s.step_id === stepId ? { ...s, done: value } : s));
        return { ...g, steps, steps_done: steps.filter((s) => s.done).length };
      }),
    } : b));
    setStep(done);
    try { await api.tickYearGoalStep(goalId, stepId, done); }
    catch (e) { setStep(!done); failed('tick step failed', e); }
  }, [failed]);

  const setAchieved = useCallback(async (goal: YearGoal, achieved: boolean) => {
    setBusy(true);
    try {
      put(await api.setYearGoalAchieved(goal.goal_id, achieved));
      if (achieved) { setOpenId(null); showToast(t('yg_well_done'), 'success'); }
    } catch (e) { failed('achieve goal failed', e); }
    finally { setBusy(false); }
  }, [put, failed, showToast, t]);

  const remove = useCallback((goal: YearGoal) => {
    const go = async () => {
      setBusy(true);
      try {
        await api.deleteYearGoal(goal.goal_id);
        setBoard((b) => (b ? { ...b, goals: b.goals.filter((g) => g.goal_id !== goal.goal_id) } : b));
        setOpenId(null);
      } catch (e) { failed('delete goal failed', e); }
      finally { setBusy(false); }
    };
    if (Platform.OS === 'web') {
      if (webConfirm(t('yg_delete_confirm'))) go();
      return;
    }
    Alert.alert(t('yg_delete'), t('yg_delete_confirm'), [
      { text: t('gp_cancel'), style: 'cancel' },
      { text: t('yg_delete'), style: 'destructive', onPress: () => go() },
    ]);
  }, [failed, t]);

  /** The line under a goal's name. */
  const subline = (goal: YearGoal): string => {
    if (goal.status === 'achieved') {
      const when = goal.achieved_at ? new Date(goal.achieved_at) : null;
      return when ? t('yg_achieved_in', { month: monthName(when.getMonth() + 1, locale) }) : t('yg_achieved');
    }
    const parts: string[] = [];
    if (goal.steps.length) parts.push(t('yg_steps_done', { done: goal.steps_done, total: goal.steps.length }));
    else parts.push(t('yg_not_started'));
    if (goal.target_month) parts.push(t('yg_by', { month: monthName(goal.target_month, locale) }));
    return parts.join(' · ');
  };

  const draftOwners: { id: string | null; name: string }[] = [
    { id: null, name: t('yg_together') },
    ...members.map((m) => ({ id: m.member_id, name: m.name })),
  ];

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'bottom', 'left', 'right']}>
      <View style={styles.header}>
        <PressScale testID="goals-back" onPress={goBack} style={styles.backBtn} accessibilityRole="button" accessibilityLabel={t('back')}>
          <ChevronLeft color={ui.text} size={22} />
        </PressScale>
        <Text style={styles.headTitle} accessibilityRole="header">{board?.available ? t('yg_title', { year }) : ''}</Text>
        <View style={styles.backBtn} />
      </View>

      {loading || !board?.available ? (
        <View style={styles.center}><ActivityIndicator color={ui.orange} /></View>
      ) : goals.length === 0 ? (
        <View style={styles.center} testID="goals-empty">
          <View style={styles.bigIcon}><Target color={ui.orangeText} size={30} /></View>
          <Text style={styles.emptyTitle}>{t('yg_empty_title', { year })}</Text>
          <Text style={styles.emptyBody}>{t('yg_empty_body')}</Text>
          <PressScale testID="goals-add-first" onPress={startNew} style={styles.cta} accessibilityRole="button">
            <Text style={styles.ctaText}>{t('yg_add')}</Text>
          </PressScale>
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.scroll}>
          <View style={styles.card} testID="goals-summary">
            <Text style={styles.summaryText}>
              {goalsLine(summary.total, summary.achieved, t)}
            </Text>
            <View style={{ marginTop: 10 }}><ProgressBar pct={summary.pct} /></View>
          </View>

          {groups.map((group) => (
            <View key={group.ownerId || 'together'}>
              <Text style={styles.groupLabel} accessibilityRole="header">{group.name || t('yg_together')}</Text>
              {group.goals.map((goal) => {
                const done = goal.status === 'achieved';
                return (
                  <PressScale
                    key={goal.goal_id}
                    testID={`goal-${goal.goal_id}`}
                    onPress={() => setOpenId(goal.goal_id)}
                    style={styles.card}
                    accessibilityRole="button"
                    accessibilityLabel={`${goal.title}. ${subline(goal)}`}
                  >
                    <View style={styles.goalRow}>
                      <View style={[styles.tile, { backgroundColor: done ? ui.mint : ui.orangeSoft }]}>
                        {done ? <Check color={ui.mintText} size={20} /> : <Target color={ui.orangeText} size={20} />}
                      </View>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text style={styles.goalTitle}>{goal.title}</Text>
                        <Text style={styles.goalSub}>{subline(goal)}</Text>
                      </View>
                    </View>
                    {!done && goal.steps.length ? (
                      <View style={{ marginTop: 10 }}><ProgressBar pct={goalProgress(goal)} /></View>
                    ) : null}
                  </PressScale>
                );
              })}
            </View>
          ))}

          <PressScale testID="goals-add" onPress={startNew} style={styles.addBtn} accessibilityRole="button">
            <Plus color={ui.orangeText} size={18} />
            <Text style={styles.addBtnText}>{t('yg_add')}</Text>
          </PressScale>
        </ScrollView>
      )}

      {/* One goal: its steps, and the two things that end it. */}
      <KeyboardAwareBottomSheet visible={Boolean(open)} onClose={() => setOpenId(null)}>
        {open ? (
          <View testID="goal-sheet">
            <View style={styles.sheetHead}>
              <Text style={styles.sheetTitle}>{open.title}</Text>
              <PressScale testID="goal-sheet-close" onPress={() => setOpenId(null)} style={styles.backBtn} accessibilityRole="button" accessibilityLabel={t('gp_cancel')}>
                <X color={ui.muted} size={20} />
              </PressScale>
            </View>
            <Text style={styles.goalSub}>{ownerName(open.owner_member_id)} · {subline(open)}</Text>

            {open.steps.length ? (
              <View style={styles.steps}>
                {open.steps.map((s) => (
                  <PressScale
                    key={s.step_id}
                    testID={`goal-step-${s.step_id}`}
                    onPress={() => tick(open.goal_id, s.step_id, !s.done)}
                    style={styles.stepRow}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: s.done }}
                    accessibilityLabel={s.text}
                  >
                    <View style={[styles.box, s.done && { backgroundColor: ui.doneFill, borderColor: ui.doneFill }]}>
                      {s.done ? <Check color={ui.doneTick} size={14} /> : null}
                    </View>
                    <Text style={[styles.stepText, s.done && styles.stepDone]}>{s.text}</Text>
                  </PressScale>
                ))}
              </View>
            ) : null}

            {open.status === 'achieved' ? (
              <PressScale testID="goal-reopen" onPress={() => setAchieved(open, false)} disabled={busy} style={styles.ghostBtn} accessibilityRole="button">
                <Text style={styles.ghostBtnText}>{t('yg_reopen')}</Text>
              </PressScale>
            ) : (
              <PressScale testID="goal-achieve" onPress={() => setAchieved(open, true)} disabled={busy} style={[styles.cta, { marginTop: 16 }]} accessibilityRole="button">
                <Text style={styles.ctaText}>{t('yg_achieve')}</Text>
              </PressScale>
            )}
            <View style={styles.sheetActions}>
              <PressScale testID="goal-edit" onPress={() => startEdit(open)} disabled={busy} style={[styles.ghostBtn, { flex: 1 }]} accessibilityRole="button">
                <Pencil color={ui.orangeText} size={16} />
                <Text style={styles.ghostBtnText}>{t('yg_edit')}</Text>
              </PressScale>
              <PressScale testID="goal-delete" onPress={() => remove(open)} disabled={busy} style={[styles.ghostBtn, { flex: 1 }]} accessibilityRole="button">
                <Trash2 color={ui.danger} size={16} />
                <Text style={[styles.ghostBtnText, { color: ui.danger }]}>{t('yg_delete')}</Text>
              </PressScale>
            </View>
          </View>
        ) : null}
      </KeyboardAwareBottomSheet>

      {/* Add or edit. */}
      <KeyboardAwareBottomSheet
        visible={Boolean(draft)}
        onClose={() => setDraft(null)}
        footer={
          <PressScale
            testID="goal-save"
            onPress={save}
            disabled={busy || !draft?.title.trim()}
            style={[styles.cta, (busy || !draft?.title.trim()) && { opacity: 0.5 }]}
            accessibilityRole="button"
          >
            <Text style={styles.ctaText}>{draft?.goalId ? t('yg_save_edit') : t('yg_save')}</Text>
          </PressScale>
        }
      >
        {draft ? (
          <View testID="goal-form">
            <View style={styles.sheetHead}>
              <Text style={styles.sheetTitle}>{draft.goalId ? t('yg_edit') : t('yg_new')}</Text>
              <PressScale testID="goal-form-close" onPress={() => setDraft(null)} style={styles.backBtn} accessibilityRole="button" accessibilityLabel={t('gp_cancel')}>
                <X color={ui.muted} size={20} />
              </PressScale>
            </View>

            {/* Whose it is is chosen once: moving a goal between people later
                would move it past somebody's limit. */}
            {!draft.goalId ? (
              <>
                <Text style={styles.fieldLabel}>{t('yg_whose')}</Text>
                <View style={styles.chips}>
                  {draftOwners.map((o) => {
                    const on = draft.ownerId === o.id;
                    const full = !hasRoom(goals, o.id, maxPer);
                    return (
                      <PressScale
                        key={o.id || 'together'}
                        testID={`goal-owner-${o.id || 'together'}`}
                        onPress={() => (full
                          ? showToast(t('yg_limit', { name: o.name, n: maxPer }), 'error')
                          : setDraft({ ...draft, ownerId: o.id }))}
                        style={[styles.chip, on && styles.chipOn, full && { opacity: 0.5 }]}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: on, disabled: full }}
                      >
                        <Text style={[styles.chipText, on && styles.chipTextOn]}>{o.name}</Text>
                      </PressScale>
                    );
                  })}
                </View>
              </>
            ) : null}

            <Text style={styles.fieldLabel}>{t('yg_what')}</Text>
            <TextInput
              testID="goal-title"
              value={draft.title}
              onChangeText={(v) => setDraft({ ...draft, title: v })}
              maxLength={80}
              style={styles.field}
              placeholder={t('yg_what_ph')}
              placeholderTextColor={ui.muted}
              accessibilityLabel={t('yg_what')}
            />

            <Text style={styles.fieldLabel}>{t('yg_steps')}</Text>
            {draft.steps.map((s, i) => (
              <View key={s.step_id || `new-${i}`} style={styles.stepEdit}>
                <TextInput
                  testID={`goal-step-input-${i}`}
                  value={s.text}
                  onChangeText={(v) => setDraft({ ...draft, steps: draft.steps.map((x, j) => (j === i ? { ...x, text: v } : x)) })}
                  maxLength={80}
                  style={[styles.field, { flex: 1 }]}
                  placeholder={t('yg_step_ph')}
                  placeholderTextColor={ui.muted}
                  accessibilityLabel={t('yg_step_ph')}
                />
                <PressScale
                  testID={`goal-step-remove-${i}`}
                  onPress={() => setDraft({ ...draft, steps: draft.steps.filter((_, j) => j !== i) })}
                  style={styles.backBtn}
                  accessibilityRole="button"
                  accessibilityLabel={`${t('yg_remove_step')} ${i + 1}`}
                >
                  <X color={ui.muted} size={18} />
                </PressScale>
              </View>
            ))}
            {draft.steps.length < maxSteps ? (
              <PressScale
                testID="goal-step-add"
                onPress={() => setDraft({ ...draft, steps: [...draft.steps, { text: '' }] })}
                style={styles.linkBtn}
                accessibilityRole="button"
              >
                <Plus color={ui.orangeText} size={16} />
                <Text style={styles.ghostBtnText}>{t('yg_add_step')}</Text>
              </PressScale>
            ) : null}

            <Text style={styles.fieldLabel}>{t('yg_by_when')}</Text>
            <View style={styles.chips}>
              {MONTHS.map((m) => {
                const on = draft.month === m;
                return (
                  <PressScale
                    key={m}
                    testID={`goal-month-${m}`}
                    onPress={() => setDraft({ ...draft, month: on ? null : m })}
                    style={[styles.chip, on && styles.chipOn]}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: on }}
                  >
                    <Text style={[styles.chipText, on && styles.chipTextOn]}>{monthName(m, locale)}</Text>
                  </PressScale>
                );
              })}
            </View>
          </View>
        ) : null}
      </KeyboardAwareBottomSheet>

      <AppToast visible={Boolean(toast)} message={toast?.message || null} tone={toast?.tone || 'info'} />
    </SafeAreaView>
  );
}

const createStyles = (ui: UIColors) => StyleSheet.create({
  safe: { flex: 1, backgroundColor: ui.bg },
  header: {
    flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingBottom: 10,
    borderBottomWidth: 1, borderBottomColor: ui.line,
  },
  backBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  headTitle: { flex: 1, textAlign: 'center', fontFamily: 'Figtree_800ExtraBold', fontSize: 18, color: ui.text },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 28 },
  scroll: { padding: 16, paddingBottom: 40 },

  bigIcon: { width: 64, height: 64, borderRadius: 20, backgroundColor: ui.orangeSoft, alignItems: 'center', justifyContent: 'center', marginBottom: 14 },
  emptyTitle: { color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 20, textAlign: 'center' },
  emptyBody: { color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 14, lineHeight: 20, textAlign: 'center', marginTop: 8, marginBottom: 20 },
  cta: { backgroundColor: ui.orangeDeep, paddingVertical: 14, paddingHorizontal: 28, borderRadius: 14, alignItems: 'center' },
  ctaText: { color: '#fff', fontFamily: 'Figtree_800ExtraBold', fontSize: 15 },

  card: { backgroundColor: ui.card, borderRadius: 16, borderWidth: 1, borderColor: ui.line, padding: 14, marginBottom: 10 },
  summaryText: { color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 15 },
  groupLabel: { color: ui.muted, fontFamily: 'Figtree_800ExtraBold', fontSize: 12.5, letterSpacing: 0.6, textTransform: 'uppercase', marginTop: 12, marginBottom: 8, marginLeft: 2 },
  goalRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  tile: { width: 40, height: 40, borderRadius: 13, alignItems: 'center', justifyContent: 'center' },
  goalTitle: { color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 15 },
  goalSub: { color: ui.muted, fontFamily: 'Figtree_500Medium', fontSize: 13, marginTop: 2 },
  addBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, marginTop: 8,
    borderWidth: 1.5, borderStyle: 'dashed', borderColor: ui.checkLine, borderRadius: 16, paddingVertical: 14,
  },
  addBtnText: { color: ui.orangeText, fontFamily: 'Figtree_800ExtraBold', fontSize: 14 },

  sheetHead: { flexDirection: 'row', alignItems: 'center', marginBottom: 4 },
  sheetTitle: { flex: 1, color: ui.text, fontFamily: 'Figtree_800ExtraBold', fontSize: 18 },
  sheetActions: { flexDirection: 'row', gap: 10, marginTop: 10 },
  steps: { marginTop: 14, borderRadius: 14, borderWidth: 1, borderColor: ui.line, backgroundColor: ui.card, paddingHorizontal: 12 },
  stepRow: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 48, paddingVertical: 8 },
  box: { width: 24, height: 24, borderRadius: 8, borderWidth: 2, borderColor: ui.checkLine, alignItems: 'center', justifyContent: 'center' },
  stepText: { flex: 1, color: ui.text, fontFamily: 'Figtree_600SemiBold', fontSize: 15 },
  stepDone: { color: ui.muted, textDecorationLine: 'line-through' },
  ghostBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, marginTop: 10,
    backgroundColor: ui.card, borderWidth: 1, borderColor: ui.line, paddingVertical: 13, borderRadius: 14,
  },
  ghostBtnText: { color: ui.orangeText, fontFamily: 'Figtree_800ExtraBold', fontSize: 14 },
  linkBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44 },

  fieldLabel: { color: ui.muted, fontFamily: 'Figtree_700Bold', fontSize: 12.5, marginBottom: 6, marginTop: 14 },
  field: {
    backgroundColor: ui.card, borderRadius: 12, borderWidth: 1, borderColor: ui.line,
    paddingHorizontal: 14, paddingVertical: 13, color: ui.text, fontFamily: 'Figtree_600SemiBold', fontSize: 15,
  },
  stepEdit: { flexDirection: 'row', alignItems: 'center', gap: 4, marginBottom: 8 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: {
    minHeight: 40, paddingHorizontal: 14, justifyContent: 'center', borderRadius: 999,
    borderWidth: 1, borderColor: ui.line, backgroundColor: ui.card,
  },
  chipOn: { backgroundColor: ui.orangeSoft, borderColor: ui.orange },
  chipText: { color: ui.text, fontFamily: 'Figtree_600SemiBold', fontSize: 13.5 },
  chipTextOn: { color: ui.orangeText, fontFamily: 'Figtree_800ExtraBold' },
});
