import { translate } from '../i18n';
import { cleanSteps, goalsLine, goalProgress, goalYear, goalsSummary, groupGoals, hasRoom, monthName } from '../yearGoals';
import type { YearGoal } from '../api';

const goal = (over: Partial<YearGoal>): YearGoal => ({
  goal_id: 'g', year: 2027, owner_member_id: null, title: 'A goal', steps: [], steps_done: 0,
  target_month: null, status: 'open', achieved_at: null, created_at: null, ...over,
});
const step = (id: string, done = false) => ({ step_id: id, text: id, done, done_at: null });

describe('goals for the year', () => {
  it('counts what is achieved', () => {
    expect(goalsSummary([])).toEqual({ total: 0, achieved: 0, pct: 0 });
    expect(goalsSummary([goal({}), goal({ status: 'achieved' }), goal({}), goal({})]))
      .toEqual({ total: 4, achieved: 1, pct: 25 });
  });

  it('fills a bar by steps, and fully once achieved', () => {
    expect(goalProgress(goal({}))).toBe(0);
    expect(goalProgress(goal({ steps: [step('a', true), step('b'), step('c')], steps_done: 1 }))).toBe(33);
    expect(goalProgress(goal({ status: 'achieved' }))).toBe(100);
    expect(goalProgress(goal({ status: 'achieved', steps: [step('a')], steps_done: 0 }))).toBe(100);
  });

  it('puts together first, then people in household order, skipping the empty', () => {
    const members = [{ member_id: 'm1', name: 'Maya' }, { member_id: 'm2', name: 'Leo' }, { member_id: 'm3', name: 'Ava' }];
    const groups = groupGoals([
      goal({ goal_id: '1', owner_member_id: 'm2' }),
      goal({ goal_id: '2' }),
      goal({ goal_id: '3', owner_member_id: 'm1' }),
    ], members);
    expect(groups.map((g) => [g.name, g.goals.map((x) => x.goal_id)]))
      .toEqual([[null, ['2']], ['Maya', ['3']], ['Leo', ['1']]]);
  });

  it('never hides a goal whose owner has gone', () => {
    const groups = groupGoals([goal({ goal_id: '9', owner_member_id: 'gone' })], [{ member_id: 'm1', name: 'Maya' }]);
    expect(groups).toHaveLength(1);
    expect(groups[0].ownerId).toBeNull();
  });

  it('knows who still has room', () => {
    const goals = [goal({ owner_member_id: 'm1' }), goal({ owner_member_id: 'm1' }), goal({})];
    expect(hasRoom(goals, 'm1', 2)).toBe(false);
    expect(hasRoom(goals, null, 2)).toBe(true);
    expect(hasRoom(goals, 'm2', 2)).toBe(true);
  });

  it('sends only steps with words, and keeps their ids', () => {
    expect(cleanSteps([{ step_id: 'a', text: ' Run 3 km ' }, { text: '   ' }, { text: 'Sign up' }], 8))
      .toEqual([{ step_id: 'a', text: 'Run 3 km' }, { text: 'Sign up' }]);
    expect(cleanSteps([{ text: '1' }, { text: '2' }, { text: '3' }], 2)).toHaveLength(2);
  });

  it('never names a year before the first one', () => {
    expect(goalYear(new Date(2026, 11, 30))).toBe(2027);
    expect(goalYear(new Date(2027, 5, 1))).toBe(2027);
    expect(goalYear(new Date(2028, 0, 1))).toBe(2028);
  });

  it('says one achieved in the singular, in every language', () => {
    const line = (lang: 'en' | 'es' | 'fr' | 'de', total: number, done: number) =>
      goalsLine(total, done, (k, p) => translate(lang, k, p));
    expect(line('en', 7, 2)).toBe('7 goals · 2 achieved');
    expect(line('en', 1, 1)).toBe('1 goal · 1 achieved');
    expect(line('fr', 2, 1)).toBe('2 objectifs · 1 atteint');
    expect(line('fr', 3, 2)).toBe('3 objectifs · 2 atteints');
    expect(line('es', 2, 1)).toBe('2 objetivos · 1 logrado');
    expect(line('de', 2, 1)).toBe('2 Ziele · 1 erreicht');
  });

  it('names a month in the reader\'s language', () => {
    expect(monthName(10, 'en-GB')).toBe('October');
    expect(monthName(10, 'fr-FR')).toBe('octobre');
  });
});
