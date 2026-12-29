import type { FamilyMember, YearGoal } from './api';

/**
 * Goals for the year, as the screen and the Family card read them.
 *
 * Kept apart from the screen so the arithmetic a parent looks at ("2 of 7
 * achieved", how full a bar is, who still has room for a goal) is tested
 * without drawing anything.
 */

/** One heading on the board: the family together, or one person. */
export type GoalGroup = {
  /** Null is "together". */
  ownerId: string | null;
  name: string | null;
  goals: YearGoal[];
};

export function goalsSummary(goals: YearGoal[]): { total: number; achieved: number; pct: number } {
  const total = goals.length;
  const achieved = goals.filter((g) => g.status === 'achieved').length;
  return { total, achieved, pct: total ? Math.round((achieved / total) * 100) : 0 };
}

/**
 * How full a goal's bar is. An achieved goal is full whatever its steps say;
 * one with no steps is empty until it is achieved, because there is nothing
 * honest to draw in between.
 */
export function goalProgress(goal: YearGoal): number {
  if (goal.status === 'achieved') return 100;
  const steps = goal.steps.length;
  return steps ? Math.round((goal.steps_done / steps) * 100) : 0;
}

/**
 * The board's order: together first, then each person in the household's own
 * order, and only those who have a goal. A goal whose owner is no longer in
 * the list is shown under "together" so it is never lost from view.
 */
export function groupGoals(goals: YearGoal[], members: Pick<FamilyMember, 'member_id' | 'name'>[]): GoalGroup[] {
  const known = new Set(members.map((m) => m.member_id));
  const together = goals.filter((g) => !g.owner_member_id || !known.has(g.owner_member_id));
  const groups: GoalGroup[] = [];
  if (together.length) groups.push({ ownerId: null, name: null, goals: together });
  for (const m of members) {
    const mine = goals.filter((g) => g.owner_member_id === m.member_id);
    if (mine.length) groups.push({ ownerId: m.member_id, name: m.name, goals: mine });
  }
  return groups;
}

/** Whether this owner (null for together) may still add a goal. */
export function hasRoom(goals: YearGoal[], ownerId: string | null, max: number): boolean {
  return goals.filter((g) => (g.owner_member_id || null) === ownerId).length < max;
}

/** The steps as typed in the sheet, ready to send: trimmed, blanks dropped. */
export function cleanSteps<T extends { text: string }>(steps: T[], max: number): T[] {
  return steps
    .map((s) => ({ ...s, text: s.text.trim() }))
    .filter((s) => s.text.length > 0)
    .slice(0, max);
}

/**
 * The year the phone is in. Before 2027 the board is a preview of the first
 * year, so it never says "Our 2026" over goals stored for 2027.
 */
export function goalYear(now: Date = new Date()): number {
  return Math.max(now.getFullYear(), 2027);
}

/** "October", in the reader's language. */
export function monthName(month: number, locale: string): string {
  return new Date(2027, month - 1, 15).toLocaleDateString(locale, { month: 'long' });
}

/** "7 goals · 2 achieved", with the singular each language needs. */
export function goalsLine(
  total: number,
  achieved: number,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  const goals = total === 1 ? t('yg_count_one') : t('yg_count', { n: total });
  const done = achieved === 1 ? t('yg_achieved_one') : t('yg_achieved_n', { n: achieved });
  return `${goals} · ${done}`;
}
