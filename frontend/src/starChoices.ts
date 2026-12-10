/** Star choices offered when a grown-up approves a child's finished job. */
export const STAR_CHOICES = [1, 3, 5] as const;

/**
 * The choices for one row: the usual three, plus what the job is worth when it
 * is something else, and that value picked out. A chore set at 4 stars could
 * only be approved for 1, 3 or 5, so the child was paid 3 for a "+4" job.
 */
export function starChoicesFor(stars?: number): { choices: number[]; main: number } {
  const worth = typeof stars === 'number' && Number.isFinite(stars) && stars >= 1 && stars <= 20
    ? Math.round(stars) : null;
  const choices = Array.from(new Set<number>([...STAR_CHOICES, ...(worth ? [worth] : [])])).sort((a, b) => a - b);
  return { choices, main: worth ?? 3 };
}

/**
 * At most `limit` of those choices, always keeping the job's own value, then
 * the nearest others. Android shows only three buttons in a dialog (Cancel
 * plus two), so Cancel + 1/3/4/5 dropped the 4 a child had been promised.
 */
export function dialogStarChoices(stars: number | undefined, limit: number): number[] {
  const { choices, main } = starChoicesFor(stars);
  if (choices.length <= limit) return choices;
  const rest = choices.filter((n) => n !== main)
    .sort((a, b) => Math.abs(a - main) - Math.abs(b - main) || b - a);
  return [main, ...rest.slice(0, Math.max(0, limit - 1))].sort((a, b) => a - b);
}
