const MIN = 60_000;

// Spec §4.4: the wait after each failed attempt; the last one repeats until MAX_ATTEMPTS.
export const BACKOFF_MS = [1 * MIN, 5 * MIN, 30 * MIN, 120 * MIN, 720 * MIN] as const;
export const MAX_ATTEMPTS = 8;

// The wait before the next attempt, given how many attempts have run (including the one that just failed).
// null: that was the last one; the event is dead.
export function delayAfterFailure(attempts: number): number | null {
  if (attempts >= MAX_ATTEMPTS) return null;
  return BACKOFF_MS[Math.min(Math.max(attempts, 1), BACKOFF_MS.length) - 1]!;
}
