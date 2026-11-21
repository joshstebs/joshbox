// Browser-side polling policy. Kept in one module so the tests can assert it
// matches the server helpers in lib/job-state.mts.
export const MAX_POLL_FAILURES = 8;

export function pollDelay(attempt) {
  const base = Math.min(15000, 3000 * Math.pow(1.6, Math.max(0, attempt)));
  return Math.round(base);
}

// A browser session must never poll a generation forever, even if every response is successful.
export const MAX_AUTOMATIC_POLLS = 240;
export function canPoll(attempts, hidden) { return !hidden && attempts < MAX_AUTOMATIC_POLLS; }
