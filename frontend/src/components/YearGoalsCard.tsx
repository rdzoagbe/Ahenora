import React, { useCallback, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { ChevronRight, Target } from 'lucide-react-native';

import { api, YearGoalsBoard } from '../api';
import { logger } from '../logger';
import { useStore } from '../store';
import { goalYear, goalsSummary } from '../yearGoals';
import { PressScale } from './PressScale';
import { ProgressBar, useUI } from './Kit';

/**
 * The door to the year's goals, at the top of Family.
 *
 * It draws nothing until the server says the feature is open, so the app can
 * ship before the day the goals come out. A helper never sees it: the goals
 * are the household's own.
 */
export function YearGoalsCard() {
  const ui = useUI();
  const router = useRouter();
  const { t, user } = useStore();
  const [board, setBoard] = useState<YearGoalsBoard | null>(null);
  const helper = Boolean(user?.is_helper);
  const year = goalYear();

  useFocusEffect(useCallback(() => {
    if (helper) return;
    let alive = true;
    api.yearGoals(year)
      .then((b) => { if (alive) setBoard(b); })
      .catch((e) => logger.warn('year goals card failed', e));
    return () => { alive = false; };
  }, [helper, year]));

  if (helper || !board?.available) return null;
  const { total, achieved, pct } = goalsSummary(board.goals);
  const sub = total === 0
    ? t('yg_card_empty')
    : `${total === 1 ? t('yg_count_one') : t('yg_count', { n: total })} · ${t('yg_achieved_n', { n: achieved })}`;

  return (
    <PressScale
      testID="family-year-goals"
      onPress={() => router.push('/goals')}
      style={[styles.card, { backgroundColor: ui.card, borderColor: ui.orange }]}
      accessibilityRole="button"
      accessibilityLabel={`${t('yg_title', { year })}. ${sub}`}
    >
      <View style={styles.row}>
        <View style={[styles.tile, { backgroundColor: ui.orangeSoft }]}>
          <Target color={ui.orangeText} size={20} />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={[styles.title, { color: ui.text }]}>{t('yg_title', { year })}</Text>
          <Text style={[styles.sub, { color: ui.muted }]}>{sub}</Text>
        </View>
        <ChevronRight color={ui.orangeText} size={20} />
      </View>
      {total > 0 ? <View style={{ marginTop: 10 }}><ProgressBar pct={pct} /></View> : null}
    </PressScale>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: 16, borderWidth: 1, padding: 14, marginTop: 4, marginBottom: 10 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  tile: { width: 40, height: 40, borderRadius: 13, alignItems: 'center', justifyContent: 'center' },
  title: { fontFamily: 'Figtree_800ExtraBold', fontSize: 16 },
  sub: { fontFamily: 'Figtree_500Medium', fontSize: 13, marginTop: 2 },
});
