/**
 * FPL Classic — which pending entrants one settle pass works on.
 *
 * Pins the two rules in settle-batch.ts: entrants whose history is already cached go first (they
 * cost no FPL call, so a pass the rate limiter stops dead still settles every one of them), and a
 * cached history only counts if it reaches the last concluded gameweek (a stale copy would leave
 * the entrant pending with no error, pass after pass).
 *
 * Run with: npm run test:unit
 */

import test from "node:test";
import assert from "node:assert/strict";
import { orderSettleBatch } from "../../src/lib/fpl-classic/settle-batch";

const entrant = (fplEntryId: number) => ({ id: `e${fplEntryId}`, fplEntryId });
const historyThrough = (lastGw: number) => ({
  current: Array.from({ length: lastGw }, (_, i) => ({ event: i + 1 })),
});

test("entrants with a usable cached history come first, even from beyond the batch size", () => {
  // Table order puts the cached ones at the very end — outside a batch of 3 if taken in order.
  const pending = [1, 2, 3, 4, 5, 6].map(entrant);
  const cached = new Map([
    ["5", historyThrough(18)],
    ["6", historyThrough(18)],
  ]);

  const { batch, usable } = orderSettleBatch(pending, cached, 18, 3);

  assert.deepEqual(batch.map((e) => e.fplEntryId), [5, 6, 1]);
  assert.deepEqual([...usable.keys()].sort(), ["5", "6"]);
});

test("a cached history that stops short of the last concluded gameweek is a miss, not a hit", () => {
  const pending = [1, 2, 3].map(entrant);
  const cached = new Map([
    ["1", historyThrough(17)], // written before GW18 concluded — would yield no GW18 row
    ["3", historyThrough(18)],
  ]);

  const { batch, usable } = orderSettleBatch(pending, cached, 18, 3);

  assert.equal(usable.has("1"), false, "the stale copy must be re-fetched, so it cannot count as readable");
  assert.equal(usable.has("3"), true);
  assert.deepEqual(batch.map((e) => e.fplEntryId), [3, 1, 2]);
});

test("table order is kept within each group, and the batch size is respected", () => {
  const pending = [10, 11, 12, 13, 14, 15, 16].map(entrant);
  const cached = new Map([
    ["14", historyThrough(5)],
    ["11", historyThrough(5)],
  ]);

  const { batch } = orderSettleBatch(pending, cached, 5, 5);

  assert.deepEqual(batch.map((e) => e.fplEntryId), [11, 14, 10, 12, 13]);
});

test("nothing cached: the batch is simply the first entrants in table order", () => {
  const pending = [1, 2, 3, 4].map(entrant);
  const { batch, usable } = orderSettleBatch(pending, new Map(), 18, 2);
  assert.deepEqual(batch.map((e) => e.fplEntryId), [1, 2]);
  assert.equal(usable.size, 0);
});
