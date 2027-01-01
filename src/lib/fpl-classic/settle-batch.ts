/**
 * Which pending entrants one settle pass works on, and in what order.
 *
 * Pure, and kept out of sync.ts (which imports the database client) so it can be unit-tested.
 *
 * Two rules, both learned on JPL India Season 10 (237 entrants) on 2027-01-01:
 *
 * 1. Cached histories first. FPL rate-limited Vercel after ~67 history fetches in ~16s and the
 *    gateway breaker refused every further call for 5 minutes. Eleven pending entrants already had
 *    complete cached histories — but the batch was simply the first ENTRANT_BATCH entrants in table
 *    order, so they sat outside it and were not settled, though they needed no FPL call at all.
 *    Putting them first means every pass, even one the breaker stops dead, uses all of them.
 *
 * 2. A cached history only counts if it reaches the last concluded gameweek. The history key is
 *    shared with the TVT FPL League table and the PL fixture card, so a copy written before that
 *    gameweek concluded can still be live. Using it yields no row for the missing gameweek: the
 *    entrant stays pending, yet the pass counts it as "readable", so no error is ever raised —
 *    and it is re-read from the same stale copy on every pass until the key expires. Treated as a
 *    miss, it is simply fetched fresh.
 */

export interface HistoryWithEvents {
  current: { event: number }[];
}

export function orderSettleBatch<E extends { fplEntryId: number }, H extends HistoryWithEvents>(
  pending: E[],
  cached: Map<string, H>,
  lastConcludedGw: number,
  batchSize: number,
): { batch: E[]; usable: Map<string, H> } {
  const usable = new Map<string, H>();
  for (const [fplId, history] of cached) {
    if (history.current.some((row) => row.event === lastConcludedGw)) usable.set(fplId, history);
  }

  const isUsable = (entrant: E) => usable.has(String(entrant.fplEntryId));
  // Stable within each group: table order, exactly as before, so passes stay predictable.
  const ordered = [...pending.filter(isUsable), ...pending.filter((entrant) => !isUsable(entrant))];

  return { batch: ordered.slice(0, batchSize), usable };
}
