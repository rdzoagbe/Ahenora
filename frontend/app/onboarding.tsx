import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Text, TextInput, View } from 'react-native';
import { KeyboardAwareScrollView } from '../src/components/KeyboardAwareScrollView';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { ArrowRight, Check, Heart, Home, LayoutGrid, ListChecks, Lock, Minus, Plus, Sparkles, Star, User, UserPlus, Users, UtensilsCrossed, X } from 'lucide-react-native';

import { glyphFor } from '../src/cardIcons';

import { PressScale } from '../src/components/PressScale';
import { useStore } from '../src/store';
import { api, logEvent } from '../src/api';
import { LANG_NAMES, SUPPORTED_LANGS } from '../src/i18n';
import type { Lang } from '../src/i18n';
import { logger } from '../src/logger';
import { isoWeek } from '../src/utils/date';
import type { CustodyWeeks } from '../src/utils/date';
import { PLAN_HIGHLIGHTS, planPriceText, recommendPlan, type Living } from '../src/planChange';
import { useDuoOffered } from '../src/duoOffered';

import { DEFAULT_CHORES, STARTER_CHORES } from '../src/starterChores';

// Guided, account-seeding onboarding: by the time the user lands on the
// dashboard it already has a task, a shopping list and (optionally) a co-parent
// invited — so they hit a "first success" instead of an empty screen. Every
// step is optional; whatever they leave filled gets seeded at finish.
export default function Onboarding() {
  const router = useRouter();
  const { user, loading, theme, lang, setLang, refreshUser, refreshSubscription, subscription, t } = useStore();
  const styles = useMemo(() => createStyles(theme.colors), [theme]);

  const [step, setStep] = useState(0);
  const [taskTitle, setTaskTitle] = useState('');
  const [shopItems, setShopItems] = useState<string[]>(['', '', '']);
  const [shopDraft, setShopDraft] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  /**
   * Alternating custody, asked at setup instead of found by accident.
   *
   * It was already built — the calendar colours each week by ISO parity, the
   * way a French judgment is written (semaines paires / impaires) — behind a
   * button on the Calendar tab. So the single feature a separated parent came
   * for could go unfound for a week, which for that parent is the difference
   * between an app that understands their life and another shared to-do list.
   *
   * null = not answered yet, which is also "no". Nothing is written unless a
   * parity is actually chosen.
   */
  const [custodyWeeks, setCustodyWeeks] = useState<CustodyWeeks | null>(null);
  const [finishing, setFinishing] = useState(false);

  // A brand-new household (and only that: never someone who joined by
  // invitation, never an existing family) is asked who lives with them, and
  // shown the plan that fits with a free trial — no card, nothing charged
  // when it ends. Latched once seen, so the steps never shift under the
  // person once the answer has been saved.
  const [askHousehold, setAskHousehold] = useState(false);
  // The subscription is what says whether to ask, and it arrives after sign-in
  // on its own clock. Read it before the first step shows: when it landed
  // mid-way the step list grew under the person's feet (the index stayed, the
  // screen it pointed at changed). A fetch that fails, or takes too long,
  // falls back to the short flow rather than hold the door.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let alive = true;
    const done = () => { if (alive) setReady(true); };
    const giveUp = setTimeout(done, 8000);
    refreshSubscription().catch(() => undefined).finally(() => { clearTimeout(giveUp); done(); });
    return () => { alive = false; clearTimeout(giveUp); };
  }, [refreshSubscription]);
  const setupDue = !!subscription?.household_setup_due;
  if (ready && setupDue && !askHousehold && step === 0) setAskHousehold(true);
  const [living, setLiving] = useState<Living | null>(null);
  const [children, setChildren] = useState(1);
  // The kids' week, asked right after the plan: a name each and their first
  // chores, seeded at finish so the Family tab is lived-in from the first open.
  const [kidNames, setKidNames] = useState<string[]>(['']);
  const [chorePicks, setChorePicks] = useState<string[]>(DEFAULT_CHORES);
  // What finish() actually created, for the summary and the first thing to try.
  const [seededKids, setSeededKids] = useState<string[]>([]);
  const [seededChores, setSeededChores] = useState(0);
  const [planBusy, setPlanBusy] = useState(false);
  // Chose "Subscribe now": setup finishes on the Plans page, not on Home.
  const [subscribeAfter, setSubscribeAfter] = useState(false);
  const withChildren = living === 'family' || living === 'two_homes';
  useEffect(() => {
    setKidNames((prev) => Array.from({ length: children }, (_, i) => prev[i] ?? ''));
  }, [children]);
  const recommended = living ? recommendPlan(living, withChildren ? children : 0) : 'duo';
  // The trial needs no store; buying does. Where Duo cannot be bought yet
  // (an iPhone before Apple approves it), "Subscribe now" is not offered for it.
  const duoOffered = useDuoOffered();
  const canSubscribeNow = recommended !== 'duo' || duoOffered;

  const firstName = (user?.name || '').split(' ')[0];
  const kidsNamed = withChildren ? kidNames.map((n) => n.trim()).filter(Boolean) : [];
  const firstKid = seededKids[0] ?? kidsNamed[0] ?? '';
  // Which ISO week it is right now, so the custody question can be answered by
  // looking at this week rather than remembering a court document.
  const thisWeek = useMemo(() => isoWeek(new Date()), []);

  // Prefill example content once we know the user's language (mockup: "Buy
  // groceries" + Milk/Bread/Eggs). Editable + removable; only non-empty seeds.
  useEffect(() => {
    setTaskTitle(t('ob_task_example'));
    setShopItems([t('ob_shop_ex_1'), t('ob_shop_ex_2'), t('ob_shop_ex_3')]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lang]);

  // If somehow reached without a session, bounce to landing.
  useEffect(() => {
    if (!loading && !user) router.replace('/');
  }, [loading, user, router]);

  const pickLanguage = (l: Lang) => {
    setLang(l).catch((e) => logger.warn('onboarding setLang failed', e));
  };

  const updateShop = (index: number, value: string) =>
    setShopItems((prev) => prev.map((c, i) => (i === index ? value : c)));
  const removeShop = (index: number) => setShopItems((prev) => prev.filter((_, i) => i !== index));
  const addShopDraft = () => {
    const v = shopDraft.trim();
    if (!v) return;
    setShopItems((prev) => [...prev, v]);
    setShopDraft('');
  };

  // A household that just named its children lands on them, not on the feed:
  // the chore chart is what they came for, and the feed is three taps away.
  const goFeed = (toKids = false) =>
    router.replace(subscribeAfter ? '/pricing' : toKids ? '/(tabs)/kids' : '/(tabs)/feed');

  const setKidName = (index: number, value: string) =>
    setKidNames((prev) => prev.map((n, i) => (i === index ? value : n)));
  const toggleChore = (key: string) =>
    setChorePicks((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));

  /** Save the answer, optionally with the trial, and move on either way: a
   *  failed save costs the household nothing it cannot set in Settings. */
  const choosePlan = async (how: 'trial' | 'subscribe' | 'free') => {
    if (!living || planBusy) return;
    setPlanBusy(true);
    try {
      await api.householdSetup(living, withChildren ? children : 0, how === 'trial');
      logEvent('onboarding_household_set');
      if (how === 'trial') logEvent('onboarding_trial_started');
      await refreshSubscription().catch(() => undefined);
    } catch (e) {
      // Said, not swallowed: a family that was told nothing believed the
      // trial had started and found the locks a week later.
      logger.warn('household setup failed', e);
      Alert.alert(t('onb_setup_failed'));
    } finally {
      setPlanBusy(false);
    }
    if (how === 'subscribe') setSubscribeAfter(true);
    next();
  };

  // What the first attempt seeded. Retrying after the final save failed must
  // only retry the save: running the seeding again would add every child,
  // chore, task, shopping item and invitation a second time.
  const seeded = useRef<{ madeKids: string[]; kidFailed: boolean; inviteFailed: boolean; email: string } | null>(null);

  const finish = async () => {
    if (finishing) return;
    setFinishing(true);

    if (!seeded.current) {
      // Seed whatever the user left filled. Each is best-effort — one failure
      // never blocks the others or the flag.
      //
      // The children first, with their first chores: one chore per child per
      // pick, nobody's turn to rotate. A name left blank is a child not added;
      // a child that could not be added is said, not swallowed.
      const kidsToAdd = withChildren ? kidNames.map((n) => n.trim()).filter(Boolean) : [];
      const picks = STARTER_CHORES.filter((c) => chorePicks.includes(c.key));
      const madeKids: string[] = [];
      let madeChores = 0;
      let kidFailed = false;
      for (const name of kidsToAdd) {
        try {
          const member = await api.createFamilyMember({ name, starting_stars: 0 });
          madeKids.push(member.name || name);
          for (const c of picks) {
            try {
              await api.createChore({ title: t(c.labelKey), icon: c.icon, frequency: 'daily',
                assigned_members: [member.member_id], rotate: false, star_reward: c.stars });
              madeChores += 1;
            } catch (e) { logger.warn('onboarding seed chore failed', e); }
          }
        } catch (e) { logger.warn('onboarding seed child failed', e); kidFailed = true; }
      }
      setSeededKids(madeKids);
      setSeededChores(madeChores);
      if (madeKids.length) logEvent('onboarding_kids_seeded');

      const title = taskTitle.trim();
      if (title) {
        try { await api.createCard({ type: 'TASK', title }); }
        catch (e) { logger.warn('onboarding seed task failed', e); }
      }
      const names = shopItems.map((n) => n.trim()).filter(Boolean);
      if (names.length) {
        try { await api.bulkAddShopping(names); }
        catch (e) { logger.warn('onboarding seed shopping failed', e); }
      }
      // Before the invite, because the co-parent's first sight of the app should
      // already have the schedule in it. Best-effort like every other seed.
      if (custodyWeeks) {
        try {
          await api.setCustody({ enabled: true, our_weeks: custodyWeeks, away_label: '' });
          logEvent('onboarding_custody_set');
        } catch (e) { logger.warn('onboarding custody failed', e); }
      }

      const email = inviteEmail.trim();
      let inviteFailed = false;
      if (email && /\S+@\S+\.\S+/.test(email)) {
        try { await api.invite(email); }
        catch (e) { logger.warn('onboarding invite failed', e); inviteFailed = true; }
      }
      seeded.current = { madeKids, kidFailed, inviteFailed, email };
    }
    const { madeKids, kidFailed, inviteFailed, email } = seeded.current;

    try {
      // Only mark done — and leave — if the flag actually persists, else the
      // user would land believing setup saved and get re-onboarded next launch.
      await api.completeOnboarding();
      logEvent('onboarding_done');
      await refreshUser().catch(() => undefined);
      goFeed(madeKids.length > 0);
      // Don't claim the invite went out when it didn't — the co-parent would
      // never get it and the user would never know. Tell them where to retry.
      if (inviteFailed) {
        Alert.alert(t('ob_invite_fail_title'), t('ob_invite_fail_msg', { email }));
      }
      if (kidFailed) Alert.alert(t('ob_add_fail'));
    } catch (e) {
      logger.warn('completeOnboarding failed', e);
      Alert.alert(
        t('ob_finish_fail_title'),
        t('ob_finish_fail_msg'),
        [
          { text: t('ob_skip_for_now'), style: 'cancel', onPress: () => goFeed(madeKids.length > 0) },
          { text: t('ob_retry'), onPress: () => { setFinishing(false); finish(); } },
        ],
      );
    } finally {
      setFinishing(false);
    }
  };

  // "Skip for now" must actually leave setup — it used to just advance a step,
  // so the label promised an exit that wasn't there. Mark onboarding done (so
  // the user isn't re-onboarded next launch) and go straight to the app.
  const skip = async () => {
    if (finishing) return;
    setFinishing(true);
    try {
      await api.completeOnboarding();
      logEvent('onboarding_skipped');
      await refreshUser().catch(() => undefined);
    } catch (e) {
      logger.warn('onboarding skip failed', e);
    } finally {
      setFinishing(false);
      goFeed();
    }
  };

  // The kids' step is added once a home with children is chosen. It sits
  // after the plan, so the steps before it never move under the person.
  const steps: string[] = askHousehold
    ? (withChildren
      ? ['welcome', 'living', 'plan', 'kids', 'setup', 'invite', 'ready']
      : ['welcome', 'living', 'plan', 'setup', 'invite', 'ready'])
    : ['welcome', 'setup', 'invite', 'ready'];
  const current = steps[step];
  const totalSteps = steps.length;
  const isLast = step === totalSteps - 1;
  function next() { setStep((s) => Math.min(s + 1, totalSteps - 1)); }
  // The custody question belongs to two homes; a couple or a family under one
  // roof is not asked it. A household that was not asked who lives there keeps
  // the question as it always had it.
  const askCustody = !askHousehold || living === 'two_homes';

  if (!ready) {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.bg, alignItems: 'center', justifyContent: 'center' }]}>
        <ActivityIndicator color={theme.colors.primary} />
      </View>
    );
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.bg }]}>
      <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
        {/* Progress dots */}
        <View style={styles.dots}>
          {Array.from({ length: totalSteps }).map((_, i) => (
            <View
              key={i}
              style={[
                styles.dot,
                { backgroundColor: i <= step ? theme.colors.accent : theme.colors.cardBorder },
                i === step && styles.dotActive,
              ]}
            />
          ))}
        </View>

        <KeyboardAwareScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
          {/* Step 0 — welcome + language */}
          {current === 'welcome' ? (
            <View>
              <View style={[styles.badge, { backgroundColor: theme.colors.bgSoft, borderColor: theme.colors.cardBorder }]}>
                <Sparkles color={theme.colors.accent} size={13} />
                <Text style={[styles.badgeText, { color: theme.colors.text }]}>{t('ob_welcome')}{firstName ? `, ${firstName}` : ''}</Text>
              </View>
              <Text style={[styles.title, { color: theme.colors.text }]}>{t('ob_choose_language')}</Text>
              <Text style={[styles.sub, { color: theme.colors.textMuted }]}>{t('ob_language_hint')}</Text>

              <View style={styles.list}>
                {SUPPORTED_LANGS.map((l) => {
                  const active = lang === l;
                  return (
                    <PressScale
                      key={l}
                      testID={`onboarding-lang-${l}`}
                      onPress={() => pickLanguage(l)}
                      style={[styles.row, { backgroundColor: theme.colors.bgSoft, borderColor: active ? theme.colors.accent : theme.colors.cardBorder }]}
                    >
                      <Text style={[styles.rowText, { color: theme.colors.text }]}>{LANG_NAMES[l]}</Text>
                      {active ? <Check color={theme.colors.accent} size={18} /> : null}
                    </PressScale>
                  );
                })}
              </View>

              {/* What this app is, before it asks for anything.
                  The middle line is the one that matters and it was missing:
                  every task and document is private until it is shared, and
                  the copy here used to promise the opposite — "one shared
                  feed, everything everyone can see" — which was true before
                  per-item privacy shipped and has been quietly wrong since.
                  A parent reading that at the invite step concludes their
                  private things are already on the family feed, which is the
                  most costly thing this app could get wrong about itself. */}
              <View style={styles.valueList}>
                <View style={styles.valueRow}>
                  <LayoutGrid color={theme.colors.accent} size={16} />
                  <Text style={[styles.valueText, { color: theme.colors.text }]}>{t('ob_value_feed')}</Text>
                </View>
                <View style={styles.valueRow}>
                  <Lock color={theme.colors.accent} size={16} />
                  <Text style={[styles.valueText, { color: theme.colors.text }]}>{t('ob_value_private')}</Text>
                </View>
                <View style={styles.valueRow}>
                  <Star color={theme.colors.accent} size={16} />
                  <Text style={[styles.valueText, { color: theme.colors.text }]}>{t('ob_value_stars')}</Text>
                </View>
              </View>
            </View>
          ) : null}

          {/* Step 1 — first task and first list, together. They were two
              near-empty screens; both are prefilled inputs and belong on one. */}
          {current === 'living' ? (
            <View>
              <View style={[styles.badge, { backgroundColor: theme.colors.bgSoft, borderColor: theme.colors.cardBorder }]}>
                <Home color={theme.colors.accent} size={13} />
                <Text style={[styles.badgeText, { color: theme.colors.text }]}>{t('ob_step_of', { n: step + 1, total: totalSteps })}</Text>
              </View>
              <Text style={[styles.title, { color: theme.colors.text }]}>{t('ob_living_title')}</Text>
              <Text style={[styles.sub, { color: theme.colors.textMuted }]}>{t('ob_living_hint')}</Text>
              <View style={styles.list}>
                {([
                  ['solo', User], ['couple', Heart], ['family', Users], ['two_homes', Home],
                ] as const).map(([key, Icon]) => {
                  const active = living === key;
                  return (
                    <PressScale
                      key={key}
                      testID={`onboarding-living-${key}`}
                      accessibilityRole="radio"
                      accessibilityState={{ selected: active }}
                      onPress={() => setLiving(key)}
                      style={[styles.livingRow, { backgroundColor: theme.colors.bgSoft, borderColor: active ? theme.colors.accent : theme.colors.cardBorder }]}
                    >
                      <Icon color={active ? theme.colors.accentInk : theme.colors.textMuted} size={20} />
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text style={[styles.rowText, { color: theme.colors.text }]}>{t(`ob_living_${key}`)}</Text>
                        <Text style={[styles.subSmall, { color: theme.colors.textMuted, marginTop: 2 }]}>{t(`ob_living_${key}_sub`)}</Text>
                      </View>
                      {active ? <Check color={theme.colors.accent} size={18} /> : null}
                    </PressScale>
                  );
                })}
              </View>
              {withChildren ? (
                <View style={styles.countRow}>
                  <Text style={[styles.rowText, { color: theme.colors.text, flex: 1 }]}>{t('ob_children_count')}</Text>
                  <PressScale testID="onboarding-children-minus" accessibilityRole="button" accessibilityLabel="−"
                    onPress={() => setChildren((n) => Math.max(1, n - 1))}
                    style={[styles.countBtn, { borderColor: theme.colors.cardBorder, backgroundColor: theme.colors.bgSoft }]}>
                    <Minus color={theme.colors.text} size={16} />
                  </PressScale>
                  <Text testID="onboarding-children-count" style={[styles.countText, { color: theme.colors.text }]}>{children}</Text>
                  <PressScale testID="onboarding-children-plus" accessibilityRole="button" accessibilityLabel="+"
                    onPress={() => setChildren((n) => Math.min(10, n + 1))}
                    style={[styles.countBtn, { borderColor: theme.colors.cardBorder, backgroundColor: theme.colors.bgSoft }]}>
                    <Plus color={theme.colors.text} size={16} />
                  </PressScale>
                </View>
              ) : null}
            </View>
          ) : null}

          {current === 'plan' ? (
            <View>
              <View style={[styles.badge, { backgroundColor: theme.colors.bgSoft, borderColor: theme.colors.cardBorder }]}>
                <Sparkles color={theme.colors.accent} size={13} />
                <Text style={[styles.badgeText, { color: theme.colors.text }]}>{t('ob_step_of', { n: step + 1, total: totalSteps })}</Text>
              </View>
              <Text testID="onboarding-plan-title" style={[styles.title, { color: theme.colors.text }]}>
                {t('ob_plan_title', { plan: t(`plan_${recommended}`) })}
              </Text>
              <Text style={[styles.sub, { color: theme.colors.textMuted }]}>{t('ob_plan_try_hint', { plan: t(`plan_${recommended}`) })}</Text>
              <View style={[styles.planCard, { backgroundColor: theme.colors.card, borderColor: theme.colors.accent }]}>
                <Text style={[styles.planName, { color: theme.colors.text }]}>{t(`plan_${recommended}`)}</Text>
                <Text style={[styles.subSmall, { color: theme.colors.textMuted, marginTop: 2 }]}>{t(`plan_${recommended}_tag`)}</Text>
                <Text style={[styles.planPrice, { color: theme.colors.text }]}>
                  {t('ob_plan_price', { price: planPriceText(recommended, 'monthly', lang), yearly: planPriceText(recommended, 'yearly', lang) })}
                </Text>
                <View style={{ gap: 8, marginTop: 12 }}>
                  {(PLAN_HIGHLIGHTS[recommended] ?? []).map((k) => (
                    <View key={k} style={styles.valueRow}>
                      <Check color={theme.colors.accent} size={16} />
                      <Text style={[styles.valueText, { color: theme.colors.text }]}>{t(k)}</Text>
                    </View>
                  ))}
                </View>
              </View>
              <PressScale testID="onboarding-trial" accessibilityRole="button" disabled={planBusy}
                onPress={() => { choosePlan('trial').catch(() => undefined); }}
                style={[styles.trialBtn, { backgroundColor: theme.colors.primary }, planBusy && { opacity: 0.6 }]}>
                <Text style={[styles.nextText, { color: theme.colors.primaryText }]}>{t('ob_trial_cta')}</Text>
              </PressScale>
              <Text style={[styles.subSmall, { color: theme.colors.textMuted, textAlign: 'center', marginTop: 8 }]}>{t('ob_trial_note')}</Text>
              {/* Every new household already has the whole app for fourteen
                  days; "Start on Free" had nothing left to mean. Buying now
                  stays, for whoever already knows. */}
              {canSubscribeNow ? (
                <View style={styles.planAlt}>
                  <PressScale testID="onboarding-subscribe-now" accessibilityRole="button" disabled={planBusy}
                    onPress={() => { choosePlan('subscribe').catch(() => undefined); }}
                    style={[styles.altBtn, { borderColor: theme.colors.cardBorder }]}>
                    <Text style={[styles.altText, { color: theme.colors.text }]}>
                      {t('ob_subscribe_to', { plan: t(`plan_${recommended}`) })}
                    </Text>
                  </PressScale>
                </View>
              ) : null}
            </View>
          ) : null}

          {/* The kids' week — a name each and their first chores. */}
          {current === 'kids' ? (
            <View>
              <View style={[styles.badge, { backgroundColor: theme.colors.bgSoft, borderColor: theme.colors.cardBorder }]}>
                <Star color={theme.colors.accent} size={13} />
                <Text style={[styles.badgeText, { color: theme.colors.text }]}>{t('ob_step_of', { n: step + 1, total: totalSteps })}</Text>
              </View>
              <Text testID="onboarding-kids-title" style={[styles.title, { color: theme.colors.text }]}>{t('ob_kids_title')}</Text>
              <Text style={[styles.sub, { color: theme.colors.textMuted }]}>{t('ob_kids_hint')}</Text>

              {kidNames.map((name, i) => (
                <View key={i} style={[styles.inputRow, { backgroundColor: theme.colors.bgSoft, borderColor: theme.colors.cardBorder }]}>
                  <TextInput
                    testID={`onboarding-child-${i}`}
                    value={name}
                    onChangeText={(v) => setKidName(i, v)}
                    placeholder={t('ob_child_name')}
                    placeholderTextColor={theme.colors.textSoft}
                    autoCapitalize="words"
                    style={[styles.input, { color: theme.colors.text }]}
                  />
                </View>
              ))}
              {kidNames.length < 10 ? (
                <PressScale testID="onboarding-add-child" accessibilityRole="button"
                  onPress={() => setKidNames((prev) => [...prev, ''])} style={styles.skipBtn}>
                  <Text style={[styles.skipText, { color: theme.colors.accent }]}>+ {t('ob_add_another_child')}</Text>
                </PressScale>
              ) : null}

              <Text style={[styles.sectionLabel, { color: theme.colors.textMuted }]}>{t('ob_kids_chores_label')}</Text>
              <View style={styles.choreList}>
                {STARTER_CHORES.map((c) => {
                  const on = chorePicks.includes(c.key);
                  return (
                    <PressScale
                      key={c.key}
                      testID={`onboarding-chore-${c.key}`}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: on }}
                      onPress={() => toggleChore(c.key)}
                      style={[styles.choreRow, { backgroundColor: theme.colors.bgSoft, borderColor: on ? theme.colors.accent : theme.colors.cardBorder }]}
                    >
                      <Text style={styles.choreGlyph}>{glyphFor(c.icon)}</Text>
                      <Text style={[styles.rowText, { color: theme.colors.text, flex: 1 }]}>{t(c.labelKey)}</Text>
                      <Text style={[styles.choreStars, { color: on ? theme.colors.accent : theme.colors.textMuted }]}>+{c.stars} ★</Text>
                      {on ? <Check color={theme.colors.accent} size={18} /> : null}
                    </PressScale>
                  );
                })}
              </View>
              <Text style={[styles.subSmall, { color: theme.colors.textMuted, marginTop: 12 }]}>{t('ob_kids_stars_hint')}</Text>
            </View>
          ) : null}

          {current === 'setup' ? (
            <View>
              <View style={[styles.badge, { backgroundColor: theme.colors.bgSoft, borderColor: theme.colors.cardBorder }]}>
                <ListChecks color={theme.colors.accent} size={13} />
                <Text style={[styles.badgeText, { color: theme.colors.text }]}>{t('ob_step_of', { n: step + 1, total: totalSteps })}</Text>
              </View>
              <Text style={[styles.title, { color: theme.colors.text }]}>{t('ob_setup_title')}</Text>
              <Text style={[styles.sub, { color: theme.colors.textMuted }]}>{t('ob_setup_hint')}</Text>

              <Text style={[styles.sectionLabel, { color: theme.colors.textMuted }]}>{t('ob_sec_task')}</Text>
              <View style={[styles.inputRow, { backgroundColor: theme.colors.bgSoft, borderColor: theme.colors.cardBorder }]}>
                <TextInput
                  testID="onboarding-task"
                  value={taskTitle}
                  onChangeText={setTaskTitle}
                  placeholder={t('ob_task_example')}
                  placeholderTextColor={theme.colors.textSoft}
                  style={[styles.input, { color: theme.colors.text }]}
                />
              </View>

              <Text style={[styles.sectionLabel, { color: theme.colors.textMuted }]}>{t('ob_sec_shop')}</Text>
              {shopItems.map((name, i) => (
                <View key={i} style={[styles.inputRow, { backgroundColor: theme.colors.bgSoft, borderColor: theme.colors.cardBorder }]}>
                  <TextInput
                    testID={`onboarding-shop-${i}`}
                    value={name}
                    onChangeText={(v) => updateShop(i, v)}
                    placeholder={t('ob_shop_placeholder')}
                    placeholderTextColor={theme.colors.textSoft}
                    style={[styles.input, { color: theme.colors.text }]}
                  />
                  <PressScale onPress={() => removeShop(i)} hitSlop={12} style={{ padding: 6 }}>
                    <X color={theme.colors.textSoft} size={16} />
                  </PressScale>
                </View>
              ))}
              <View style={[styles.inputRow, { backgroundColor: theme.colors.bgSoft, borderColor: theme.colors.cardBorder }]}>
                <TextInput
                  testID="onboarding-shop-draft"
                  value={shopDraft}
                  onChangeText={setShopDraft}
                  onSubmitEditing={addShopDraft}
                  placeholder={t('ob_shop_placeholder')}
                  placeholderTextColor={theme.colors.textSoft}
                  style={[styles.input, { color: theme.colors.text }]}
                  returnKeyType="done"
                />
                <PressScale onPress={addShopDraft} style={[styles.addBtn, { backgroundColor: theme.colors.primary }]}>
                  <Plus color={theme.colors.primaryText} size={16} />
                </PressScale>
              </View>
            </View>
          ) : null}

          {/* Step 3 — invite a family member */}
          {current === 'invite' ? (
            <View>
              <View style={[styles.badge, { backgroundColor: theme.colors.bgSoft, borderColor: theme.colors.cardBorder }]}>
                <UserPlus color={theme.colors.accent} size={13} />
                <Text style={[styles.badgeText, { color: theme.colors.text }]}>{t('ob_step_of', { n: step + 1, total: totalSteps })}</Text>
              </View>
              <Text style={[styles.title, { color: theme.colors.text }]}>{t('ob_invite_title')}</Text>
              <Text style={[styles.sub, { color: theme.colors.textMuted }]}>{t('ob_invite_why')}</Text>

              {/* Asked here rather than on a step of its own: this is already
                  the screen about the other parent, and a fifth step is a
                  fifth chance to abandon setup. */}
              {askCustody ? (<>
              <Text style={[styles.subSmall, { color: theme.colors.text, marginTop: 18, marginBottom: 2 }]}>
                {t('ob_custody_q')}
              </Text>
              <Text style={[styles.subSmall, { color: theme.colors.textMuted }]}>
                {/* The current week number, so the answer can be checked against
                    this week rather than recalled from a document. */}
                {t('ob_custody_hint', { week: thisWeek.week, parity: t(thisWeek.even ? 'custody_parity_even' : 'custody_parity_odd') })}
              </Text>
              <View style={styles.custodyRow}>
                {([null, 'even', 'odd'] as const).map((opt) => {
                  const active = custodyWeeks === opt;
                  return (
                    <PressScale
                      key={String(opt)}
                      testID={`onboarding-custody-${opt ?? 'none'}`}
                      onPress={() => setCustodyWeeks(opt)}
                      style={[
                        styles.custodyChip,
                        { backgroundColor: theme.colors.bgSoft, borderColor: active ? theme.colors.accent : theme.colors.cardBorder },
                      ]}
                    >
                      <Text
                        style={[styles.custodyChipText, { color: active ? theme.colors.accent : theme.colors.text }]}
                        numberOfLines={1}
                      >
                        {opt === null ? t('ob_custody_no') : t(opt === 'even' ? 'custody_even_weeks' : 'custody_odd_weeks')}
                      </Text>
                    </PressScale>
                  );
                })}
              </View>
              </>) : null}

              <Text style={[styles.subSmall, { color: theme.colors.textMuted, marginTop: 18 }]}>
                {custodyWeeks ? t('ob_invite_hint_coparent') : t('ob_invite_hint')}
              </Text>
              <View style={[styles.inputRow, { backgroundColor: theme.colors.bgSoft, borderColor: theme.colors.cardBorder }]}>
                <TextInput
                  testID="onboarding-invite"
                  value={inviteEmail}
                  onChangeText={setInviteEmail}
                  placeholder={t('ob_invite_placeholder')}
                  placeholderTextColor={theme.colors.textSoft}
                  autoCapitalize="none"
                  keyboardType="email-address"
                  style={[styles.input, { color: theme.colors.text }]}
                />
              </View>
            </View>
          ) : null}

          {/* Step 3 — you're ready */}
          {current === 'ready' ? (
            <View style={styles.readyWrap}>
              <View style={[styles.readyIcon, { backgroundColor: theme.colors.primary }]}>
                <Sparkles color={theme.colors.primaryText} size={30} />
              </View>
              <Text style={[styles.title, { color: theme.colors.text, textAlign: 'center' }]}>{t('ob_ready_title')}</Text>
              <Text style={[styles.sub, { color: theme.colors.textMuted, textAlign: 'center' }]}>{t('ob_ready_hint')}</Text>
              {/* Point at one concrete first action, and make it the meal
                  planner — a "you're done" screen that suggests nothing hands
                  the person an empty feed and a guess. */}
              <View style={[styles.tryCard, { backgroundColor: theme.colors.bgSoft, borderColor: theme.colors.cardBorder }]}>
                <Sparkles color={theme.colors.accent} size={15} />
                <Text testID="onboarding-ready-try" style={[styles.tryText, { color: theme.colors.text }]}>
                  {firstKid ? t('ob_ready_try_kids', { name: firstKid }) : t('ob_ready_try')}
                </Text>
              </View>
              <View style={styles.chips}>
                {kidsNamed.length ? <SummaryChip label={t('ob_chip_children', { n: kidsNamed.length })} c={theme.colors} /> : null}
                {kidsNamed.length && chorePicks.length ? <SummaryChip label={t('ob_chip_chores', { n: seededChores || kidsNamed.length * chorePicks.length })} c={theme.colors} /> : null}
                {taskTitle.trim() ? <SummaryChip label={t('ob_chip_task')} c={theme.colors} /> : null}
                {shopItems.some((s) => s.trim()) ? <SummaryChip label={t('ob_chip_shopping')} c={theme.colors} /> : null}
                {inviteEmail.trim() ? <SummaryChip label={t('ob_chip_invite')} c={theme.colors} /> : null}
              </View>
            </View>
          ) : null}
        </KeyboardAwareScrollView>

        {/* Footer actions */}
        <View style={styles.footer}>
          {!isLast ? (
            <PressScale testID="onboarding-skip" onPress={skip} disabled={finishing} style={styles.skipBtn}>
              <Text style={[styles.skipText, { color: theme.colors.textMuted }]}>{t('ob_skip_for_now')}</Text>
            </PressScale>
          ) : null /* The last step's button takes the whole row: a spacer here
                       halved it, and "Aller au tableau de bord" was clipped
                       against its rounded ends. */}

          {current === 'plan' ? null : (
          <PressScale
            testID="onboarding-continue"
            onPress={isLast ? finish : next}
            disabled={finishing || (current === 'living' && !living)}
            style={[styles.nextBtn, { backgroundColor: theme.colors.primary }, (finishing || (current === 'living' && !living)) && { opacity: 0.6 }]}
          >
            <Text style={[styles.nextText, { color: theme.colors.primaryText }]}>
              {isLast ? (finishing ? t('ob_setting_up') : t('ob_go_dashboard')) : t('ob_continue')}
            </Text>
            {!isLast ? <ArrowRight color={theme.colors.primaryText} size={16} /> : null}
          </PressScale>
          )}
        </View>
      </SafeAreaView>
    </View>
  );
}

function SummaryChip({ label, c }: { label: string; c: any }) {
  return (
    <View style={[chipStyles.chip, { backgroundColor: c.bgSoft, borderColor: c.cardBorder }]}>
      <Check color={c.accent} size={13} />
      <Text style={[chipStyles.text, { color: c.text }]}>{label}</Text>
    </View>
  );
}

const chipStyles = StyleSheet.create({
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 9999, borderWidth: 1 },
  text: { fontFamily: 'Figtree_600SemiBold', fontSize: 13 },
});

const createStyles = (c: any) =>
  StyleSheet.create({
    custodyRow: { flexDirection: 'row', gap: 8, marginTop: 10 },
    custodyChip: {
      flex: 1, alignItems: 'center', justifyContent: 'center',
      paddingVertical: 11, paddingHorizontal: 8, borderRadius: 12, borderWidth: 1,
    },
    custodyChipText: { fontFamily: 'Figtree_700Bold', fontSize: 13 },
    container: { flex: 1 },
    safe: { flex: 1, paddingHorizontal: 22 },
    dots: { flexDirection: 'row', gap: 8, justifyContent: 'center', paddingTop: 14, paddingBottom: 6 },
    dot: { width: 8, height: 8, borderRadius: 9999 },
    dotActive: { width: 22 },
    scroll: { paddingTop: 24, paddingBottom: 20 },
    badge: { alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 7, paddingHorizontal: 12, paddingVertical: 7, borderRadius: 9999, borderWidth: 1, marginBottom: 16 },
    badgeText: { fontFamily: 'Figtree_600SemiBold', fontSize: 12 },
    title: { fontFamily: 'PlayfairDisplay_400Regular_Italic', fontSize: 38, lineHeight: 44 },
    sub: { fontFamily: 'Figtree_400Regular', fontSize: 15, lineHeight: 22, marginTop: 10, marginBottom: 8 },
    list: { marginTop: 18, gap: 12 },
    row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 18, paddingVertical: 16, borderRadius: 16, borderWidth: 1 },
    rowText: { fontFamily: 'Figtree_600SemiBold', fontSize: 16 },
    inputRow: { flexDirection: 'row', alignItems: 'center', borderRadius: 16, borderWidth: 1, paddingHorizontal: 16, marginTop: 12 },
    valueList: { marginTop: 26, gap: 14 },
    valueRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
    valueText: { flex: 1, fontFamily: 'Figtree_500Medium', fontSize: 14.5, lineHeight: 20 },
    sectionLabel: { fontFamily: 'Figtree_700Bold', fontSize: 12, letterSpacing: 0.6, textTransform: 'uppercase', marginTop: 20 },
    subSmall: { fontFamily: 'Figtree_400Regular', fontSize: 13, lineHeight: 19, marginTop: 6 },
    tryCard: { flexDirection: 'row', alignItems: 'flex-start', gap: 9, borderWidth: 1, borderRadius: 14, paddingHorizontal: 14, paddingVertical: 12, marginTop: 20 },
    tryText: { flex: 1, fontFamily: 'Figtree_600SemiBold', fontSize: 13.5, lineHeight: 19 },
    input: { flex: 1, paddingVertical: 15, fontFamily: 'Figtree_500Medium', fontSize: 16 },
    addBtn: { width: 34, height: 34, borderRadius: 9999, alignItems: 'center', justifyContent: 'center' },
    readyWrap: { alignItems: 'center', paddingTop: 40, gap: 4 },
    readyIcon: { width: 84, height: 84, borderRadius: 9999, alignItems: 'center', justifyContent: 'center', marginBottom: 22 },
    chips: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 10, marginTop: 22 },
    footer: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 14 },
    skipBtn: { paddingVertical: 14, paddingHorizontal: 10, flexShrink: 1 },
    skipText: { fontFamily: 'Figtree_600SemiBold', fontSize: 14 },
    nextBtn: { flex: 1, minHeight: 54, paddingHorizontal: 16, borderRadius: 9999, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
    nextText: { fontFamily: 'Figtree_700Bold', fontSize: 15, flexShrink: 1, textAlign: 'center' },
    livingRow: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingHorizontal: 16, paddingVertical: 14, borderRadius: 16, borderWidth: 1 },
    choreList: { marginTop: 10, gap: 8 },
    choreRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 12, borderRadius: 14, borderWidth: 1 },
    choreGlyph: { fontSize: 20, width: 28, textAlign: 'center' },
    choreStars: { fontFamily: 'Figtree_700Bold', fontSize: 13 },
    countRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 20 },
    countBtn: { width: 40, height: 40, borderRadius: 9999, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
    countText: { fontFamily: 'Figtree_700Bold', fontSize: 18, minWidth: 24, textAlign: 'center' },
    planCard: { borderWidth: 1.5, borderRadius: 20, padding: 18, marginTop: 18 },
    planName: { fontFamily: 'PlayfairDisplay_400Regular_Italic', fontSize: 28 },
    planPrice: { fontFamily: 'Figtree_700Bold', fontSize: 15, marginTop: 10 },
    planAlt: { flexDirection: 'row', gap: 10, marginTop: 16 },
    // Its own style, not nextBtn's: nextBtn grows to fill the footer row, and
    // "flex: 0" to undo that collapses it to nothing on the web.
    trialBtn: { minHeight: 54, borderRadius: 9999, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 18, marginTop: 18 },
    altBtn: { flex: 1, minHeight: 48, borderRadius: 9999, borderWidth: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10 },
    altText: { fontFamily: 'Figtree_600SemiBold', fontSize: 14 },
  });
