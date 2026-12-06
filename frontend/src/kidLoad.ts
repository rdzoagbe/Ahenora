/**
 * When the kid screen cannot load, does the phone go back to the parent?
 *
 * Only when the server says the child's session is gone (401: expired or
 * revoked). Before 2026-12-06 any failure did it, so a child who lost signal
 * or switched on airplane mode and tapped a job landed in the parent's full
 * app with no PIN asked.
 */
export function shouldLeaveKidMode(e: unknown): boolean {
  return (e as { status?: number } | null)?.status === 401;
}
