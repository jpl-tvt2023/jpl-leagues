/**
 * FPL Classic — the settle sweep and award freezing.
 *
 * This is the highest-risk logic in the whole format. Two invariants this file exists to pin:
 *
 *  1. The settled cursor only ever advances to a gameweek every active entrant has a row for —
 *     re-running Process must be a true no-op once caught up (zero new rows, zero new FPL calls).
 *  2. A FROZEN award never changes on its own, even if the underlying settled data is edited
 *     afterward — only an explicit superadmin force-recompute can move it, and that recompute
 *     writes the old winner to the audit log first.
 *
 * Run with: npm run test:e2e -- tests/league-types/fpl-classic-process.spec.ts
 */

import { test, expect, type APIRequestContext } from "@playwright/test";
import { eq, and } from "drizzle-orm";
import {
  apiSignInSuperadmin, apiSignOut, createFplClassicLeague, testDb, schema, uniqueSlug,
} from "../harness";

const STUB_ENTRANT_COUNT = 120;

/**
 * A classic league of this file's own, MERGED into the stub's existing set rather than replacing
 * it. /control does outright replacement, so posting just this league would delete the stub's
 * default 900001 league that the other fpl-classic specs depend on — and stub state is global
 * across spec files for the whole run.
 */
/**
 * `firstEntryId` keeps each league's managers disjoint. Entry histories are cached by FPL entry id
 * across leagues, so two leagues sharing ids would read each other's cached histories — from a
 * different simulated world.
 */
async function seedClassicLeague(request: APIRequestContext, fplLeagueId: number, entryCount: number, firstEntryId = 800_001) {
  await apiSignInSuperadmin(request);
  const entryIds = Array.from({ length: entryCount }, (_, i) => firstEntryId + i);
  const current = await request.get("/api/test-fpl-stub/control").then((r) => r.json());
  await request.post("/api/test-fpl-stub/control", {
    data: {
      classicLeagues: {
        ...(current.classicLeagues ?? {}),
        [String(fplLeagueId)]: { name: "Process Test League", startEvent: 1, entryIds },
      },
    },
  });
  const league = await createFplClassicLeague(request, { fplLeagueId, season: uniqueSlug("s") });
  return league;
}

async function process(request: APIRequestContext, leagueId: string, body: Record<string, unknown> = {}) {
  const res = await request.post(`/api/superadmin/fpl-classic/${leagueId}/process`, { data: body });
  expect(res.ok(), await res.text()).toBe(true);
  return res.json();
}

async function processUntilDone(request: APIRequestContext, leagueId: string, maxCalls = 5) {
  let last;
  for (let i = 0; i < maxCalls; i++) {
    last = await process(request, leagueId);
    if (last.done) return last;
  }
  throw new Error(`process did not reach done within ${maxCalls} calls: ${JSON.stringify(last)}`);
}

test.describe.serial("FPL Classic — settle sweep and award freezing", () => {
  const FPL_LEAGUE_ID = 910_001;
  let leagueId: string;
  let slug: string;

  test.beforeAll(async ({ request }) => {
    const league = await seedClassicLeague(request, FPL_LEAGUE_ID, STUB_ENTRANT_COUNT);
    leagueId = league.id;
    slug = league.slug;
    await request.post("/api/test-fpl-stub/control", { data: { finishedThrough: 3, liveGw: null } });
  });

  test.afterAll(async ({ request }) => {
    await apiSignInSuperadmin(request);
    await request.post("/api/test-fpl-stub/control", { data: { finishedThrough: 0, liveGw: null } });
  });

  test("an unauthenticated process call is rejected", async ({ request }) => {
    await apiSignOut(request);
    const res = await request.post(`/api/superadmin/fpl-classic/${leagueId}/process`, { data: {}, failOnStatusCode: false });
    expect([401, 403]).toContain(res.status());
  });

  test("processing settles every concluded gameweek and freezes what's ready", async ({ request }) => {
    await apiSignInSuperadmin(request);
    const result = await processUntilDone(request, leagueId);
    expect(result.settledThroughGw).toBe(3);
    expect(result.remainingEntrants).toBe(0);

    const db = testDb();
    const rows = await db.select().from(schema.fplClassicEntryGws).where(eq(schema.fplClassicEntryGws.leagueId, leagueId));
    expect(rows.length).toBe(STUB_ENTRANT_COUNT * 3);

    const [config] = await db.select().from(schema.fplClassicConfig).where(eq(schema.fplClassicConfig.leagueId, leagueId)).limit(1);
    expect(config.settledThroughGw).toBe(3);
    expect(config.lastSyncError).toBeNull();
  });

  test("gw:1, gw:2, gw:3 are frozen; season is not (GW38 not reached)", async ({ request }) => {
    const db = testDb();
    const awards = await db.select().from(schema.fplClassicAwards).where(eq(schema.fplClassicAwards.leagueId, leagueId));
    const scopeKeys = new Set(awards.map((a) => a.scopeKey));
    expect(scopeKeys.has("gw:1")).toBe(true);
    expect(scopeKeys.has("gw:2")).toBe(true);
    expect(scopeKeys.has("gw:3")).toBe(true);
    expect(scopeKeys.has("season")).toBe(false);
    expect(scopeKeys.has("gw:4")).toBe(false); // GW4 not settled

    // Reachable through the public API too, and marked final.
    const body = await request.get(`/api/fpl-classic/standings?leagueSlug=${slug}`).then((r) => r.json());
    const gw1Award = body.awards.find((a: { scopeKey: string }) => a.scopeKey === "gw:1");
    expect(gw1Award).toBeTruthy();
    expect(gw1Award.status).toBe("final");
    expect(gw1Award.winners.length).toBeGreaterThan(0);
  });

  test("re-processing after catching up is a true no-op: zero new rows, zero new FPL calls", async ({ request }) => {
    await apiSignInSuperadmin(request);
    await request.post("/api/test-fpl-stub/control", { data: { resetCounts: true } });
    const db = testDb();
    const before = await db.select().from(schema.fplClassicEntryGws).where(eq(schema.fplClassicEntryGws.leagueId, leagueId));

    const result = await process(request, leagueId, { step: "settle" });
    expect(result.done).toBe(true);
    expect(result.remainingEntrants).toBe(0);

    const after = await db.select().from(schema.fplClassicEntryGws).where(eq(schema.fplClassicEntryGws.leagueId, leagueId));
    expect(after.length).toBe(before.length);

    const counts = await request.get("/api/test-fpl-stub/control").then((r) => r.json());
    expect(counts.counts["entry/history"] ?? 0).toBe(0);
  });

  test("a frozen award never changes on its own, even if the underlying row is edited", async ({ request }) => {
    const db = testDb();
    // ALL frozen rows for this scope, not just one: the stub's scores genuinely produce ties, so
    // a gameweek winner can legitimately be several entrants sharing rank 1.
    const frozenBefore = await db
      .select()
      .from(schema.fplClassicAwards)
      .where(and(eq(schema.fplClassicAwards.leagueId, leagueId), eq(schema.fplClassicAwards.scopeKey, "gw:1"), eq(schema.fplClassicAwards.awardType, "gw-winner")));
    expect(frozenBefore.length, "GW1 winner(s) should already be frozen").toBeGreaterThan(0);

    // Simulate FPL correcting scores after the fact: flatten EVERY GW1 row to the same value.
    // A live recompute over this data would report all 120 entrants tied for first; a frozen
    // award reports exactly the one winner that was persisted. That difference is the assertion.
    await db.update(schema.fplClassicEntryGws)
      .set({ netPoints: 99999, points: 99999 })
      .where(and(eq(schema.fplClassicEntryGws.leagueId, leagueId), eq(schema.fplClassicEntryGws.gw, 1)));

    const body = await request.get(`/api/fpl-classic/standings?leagueSlug=${slug}`).then((r) => r.json());
    const gw1Award = body.awards.find((a: { scopeKey: string }) => a.scopeKey === "gw:1");
    expect(gw1Award.status).toBe("final");
    // Exactly the entrants frozen before the edit — read verbatim, never re-derived.
    expect(gw1Award.winners.map((w: { entrantId: string }) => w.entrantId).sort()).toEqual(
      frozenBefore.map((r) => r.entrantId).sort(),
    );
    // And decisively NOT a live recompute: the flattened data above would tie all 120 entrants.
    expect(gw1Award.winners.length).toBeLessThan(STUB_ENTRANT_COUNT);
  });

  test("force-recompute overwrites the frozen award and logs the previous winner", async ({ request }) => {
    await apiSignInSuperadmin(request);
    const db = testDb();
    const [beforeAward] = await db
      .select()
      .from(schema.fplClassicAwards)
      .where(and(eq(schema.fplClassicAwards.leagueId, leagueId), eq(schema.fplClassicAwards.scopeKey, "gw:1"), eq(schema.fplClassicAwards.awardType, "gw-winner")))
      .limit(1);

    const result = await process(request, leagueId, { step: "freeze", force: true });
    expect(result.frozen).toContain("gw:1");

    const [afterAward] = await db
      .select()
      .from(schema.fplClassicAwards)
      .where(and(eq(schema.fplClassicAwards.leagueId, leagueId), eq(schema.fplClassicAwards.scopeKey, "gw:1"), eq(schema.fplClassicAwards.awardType, "gw-winner")))
      .limit(1);
    // Recomputed from the now-99999-everywhere rows: the winner changed and recomputeCount advanced.
    expect(afterAward.recomputeCount).toBeGreaterThan(beforeAward.recomputeCount);

    const logs = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.type, "FPL_CLASSIC_AWARD_RECOMPUTE"));
    const relevant = logs.find((l) => l.description.includes(leagueId) && l.description.includes("gw:1"));
    expect(relevant, "the previous winner should be logged before being overwritten").toBeTruthy();
    expect(relevant!.description).toContain(beforeAward.entrantId);
  });

  test("the Operations tab listing reports this league's settle progress", async ({ request }) => {
    await apiSignInSuperadmin(request);
    const res = await request.get("/api/superadmin/fpl-classic/leagues");
    expect(res.ok()).toBe(true);
    const body = await res.json();
    const row = body.leagues.find((l: { id: string }) => l.id === leagueId);
    expect(row).toBeTruthy();
    expect(row.entrantCount).toBe(STUB_ENTRANT_COUNT);
    expect(row.settledThroughGw).toBe(3);
    expect(row.frozenScopeCount).toBeGreaterThanOrEqual(3); // at least gw:1, gw:2, gw:3
    expect(row.startGameweek).toBe(1);
  });

  test("Process GWn re-fetches that one gameweek and overwrites its rows, leaving frozen awards alone", async ({ request }) => {
    await apiSignInSuperadmin(request);
    const db = testDb();
    // By now GW1's rows are flattened to 99999 and gw:1 was force-recomputed from them — a stand-in
    // for stored data that disagrees with FPL after the winners were already announced.
    const awardsBefore = await db
      .select()
      .from(schema.fplClassicAwards)
      .where(and(eq(schema.fplClassicAwards.leagueId, leagueId), eq(schema.fplClassicAwards.scopeKey, "gw:1")));
    expect(awardsBefore.length).toBeGreaterThan(0);
    await request.post("/api/test-fpl-stub/control", { data: { resetCounts: true } });

    // Paged by offset: 120 entrants at 50 per call is three calls.
    let offset = 0;
    let changed = 0;
    let failed = 0;
    let last: { done: boolean; nextOffset: number; total: number; changed: number; failed: number; settledThroughGw: number } | undefined;
    for (let call = 0; call < 10; call++) {
      last = await process(request, leagueId, { gw: 1, offset });
      changed += last!.changed;
      failed += last!.failed;
      if (last!.done) break;
      expect(last!.nextOffset, "every pass must advance the offset").toBeGreaterThan(offset);
      offset = last!.nextOffset;
    }
    expect(last?.done).toBe(true);
    expect(last!.total).toBe(STUB_ENTRANT_COUNT);
    expect(failed).toBe(0);
    expect(changed, "every flattened row differs from FPL").toBe(STUB_ENTRANT_COUNT);
    expect(last!.settledThroughGw).toBe(3);

    // Fresh fetches, one per entrant — a refresh must not be satisfied from the history cache.
    const counts = await request.get("/api/test-fpl-stub/control").then((r) => r.json());
    expect(counts.counts["entry/history"] ?? 0).toBe(STUB_ENTRANT_COUNT);

    const rows = await db.select().from(schema.fplClassicEntryGws).where(eq(schema.fplClassicEntryGws.leagueId, leagueId));
    expect(rows.length, "overwritten in place — no duplicates").toBe(STUB_ENTRANT_COUNT * 3);
    const gw1 = rows.filter((r) => r.gw === 1);
    expect(gw1.length).toBe(STUB_ENTRANT_COUNT);
    expect(gw1.every((r) => r.points !== 99999 && r.netPoints === r.points - r.transferCost)).toBe(true);

    // Frozen winners are untouched, row for row.
    const awardsAfter = await db
      .select()
      .from(schema.fplClassicAwards)
      .where(and(eq(schema.fplClassicAwards.leagueId, leagueId), eq(schema.fplClassicAwards.scopeKey, "gw:1")));
    const snapshot = (a: typeof awardsBefore) =>
      a.map((r) => ({ id: r.id, entrantId: r.entrantId, value: r.value, recomputeCount: r.recomputeCount })).sort((x, y) => x.id.localeCompare(y.id));
    expect(snapshot(awardsAfter)).toEqual(snapshot(awardsBefore));
  });

  test("Process GWn rejects a gameweek outside the league's concluded range", async ({ request }) => {
    await apiSignInSuperadmin(request);
    for (const gw of [0, 4]) { // stub has concluded GW1-3
      const res = await request.post(`/api/superadmin/fpl-classic/${leagueId}/process`, { data: { gw }, failOnStatusCode: false });
      expect(res.status(), `GW${gw}`).toBe(400);
    }
  });
});

/**
 * The first Process after several unsettled gameweeks, and the ways a pass can come back empty.
 *
 * Every entrant's total moves each gameweek, so after a gap the roster sync rewrites the whole
 * league. Production's 237-entrant league spent ~53s doing that one UPDATE at a time and was
 * killed at the 60s ceiling before settle began (2027-01-01), leaving it at GW11 with GW12-18
 * concluded. The sync is chunked upserts now; the first test pins what those must preserve.
 *
 * The other two pin that an empty pass SAYS why. Both used to come back as a quiet success: an FPL
 * status outage as "done, settled through GW<old>", refused histories as done:false forever.
 */
test.describe.serial("FPL Classic — catching up after several gameweeks", () => {
  const FPL_LEAGUE_ID = 910_002;
  const FIRST_ENTRY = 820_001;
  let leagueId: string;

  const control = (request: APIRequestContext, data: Record<string, unknown>) =>
    request.post("/api/test-fpl-stub/control", { data });

  test.beforeAll(async ({ request }) => {
    await apiSignInSuperadmin(request);
    await control(request, { finishedThrough: 2, liveGw: null, failRoutes: [] });
    const league = await seedClassicLeague(request, FPL_LEAGUE_ID, STUB_ENTRANT_COUNT, FIRST_ENTRY);
    leagueId = league.id;
  });

  test.afterAll(async ({ request }) => {
    await apiSignInSuperadmin(request);
    await control(request, { finishedThrough: 0, liveGw: null, failRoutes: [] });
  });

  test("one roster sync rewrites every moved total, keeps row ids and eligibility floors, adds joiners, retires leavers", async ({ request }) => {
    await apiSignInSuperadmin(request);
    const db = testDb();
    const before = await db.select().from(schema.fplClassicEntrants).where(eq(schema.fplClassicEntrants.leagueId, leagueId));
    expect(before.length).toBe(STUB_ENTRANT_COUNT);

    // Three more gameweeks conclude; one manager leaves the mini-league and one joins.
    const leaver = FIRST_ENTRY;
    const joiner = FIRST_ENTRY + STUB_ENTRANT_COUNT;
    const current = await request.get("/api/test-fpl-stub/control").then((r) => r.json());
    const stubLeague = current.classicLeagues[String(FPL_LEAGUE_ID)];
    await control(request, {
      finishedThrough: 5,
      classicLeagues: {
        ...current.classicLeagues,
        [String(FPL_LEAGUE_ID)]: { ...stubLeague, entryIds: [...stubLeague.entryIds.filter((id: number) => id !== leaver), joiner] },
      },
    });

    const result = await process(request, leagueId, { step: "roster" });
    expect(result.ok, JSON.stringify(result)).toBe(true);

    // What FPL now reports, straight from the stub's own standings pages.
    const totals = new Map<number, number>();
    for (let page = 1; page <= 5; page++) {
      const body = await request.get(`/api/test-fpl-stub/leagues-classic/${FPL_LEAGUE_ID}/standings/?page_standings=${page}`).then((r) => r.json());
      for (const r of body.standings.results as { entry: number; total: number }[]) totals.set(r.entry, r.total);
      if (!body.standings.has_next) break;
    }

    const after = await db.select().from(schema.fplClassicEntrants).where(eq(schema.fplClassicEntrants.leagueId, leagueId));
    expect(after.length, "the leaver is kept (soft-deleted), the joiner added").toBe(STUB_ENTRANT_COUNT + 1);
    const byFplId = new Map(after.map((e) => [e.fplEntryId, e]));

    let moved = 0;
    for (const old of before) {
      const row = byFplId.get(old.fplEntryId)!;
      // The SAME row: every settled gameweek row and frozen award points at this id.
      expect(row.id).toBe(old.id);
      expect(row.firstSeenGw, "an upsert must not reset the award-eligibility floor").toBe(old.firstSeenGw);
      if (old.fplEntryId === leaver) {
        expect(row.isActive).toBe(false);
        continue;
      }
      expect(row.isActive).toBe(true);
      expect(row.totalPoints).toBe(totals.get(old.fplEntryId));
      if (row.totalPoints !== old.totalPoints) moved++;
    }
    expect(moved, "the scenario only means something if (nearly) every total moved").toBeGreaterThan(STUB_ENTRANT_COUNT * 0.9);

    // A joiner's floor is the gameweek the sync ran in: the one after the last concluded.
    const listing = await request.get("/api/superadmin/fpl-classic/leagues").then((r) => r.json());
    const listed = listing.leagues.find((l: { id: string }) => l.id === leagueId);
    const joined = byFplId.get(joiner);
    expect(joined?.isActive).toBe(true);
    expect(joined!.firstSeenGw).toBe(listed.lastConcludedGw + 1);
    expect(joined!.totalPoints).toBe(totals.get(joiner));

    const [config] = await db.select().from(schema.fplClassicConfig).where(eq(schema.fplClassicConfig.leagueId, leagueId)).limit(1);
    expect(config.entrantCount).toBe(STUB_ENTRANT_COUNT);
    expect(config.lastSyncError).toBeNull();
  });

  test("a roster sync with nothing changed writes nothing", async ({ request }) => {
    await apiSignInSuperadmin(request);
    const db = testDb();
    const stamp = async () => new Map(
      (await db.select().from(schema.fplClassicEntrants).where(eq(schema.fplClassicEntrants.leagueId, leagueId)))
        .map((e) => [e.id, e.updatedAt.getTime()]),
    );
    const before = await stamp();
    // updatedAt has one-second resolution; make sure a rewrite could not hide inside it.
    await new Promise((r) => setTimeout(r, 1_100));
    const result = await process(request, leagueId, { step: "roster" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(await stamp()).toEqual(before);
  });

  test("a pass where FPL returns no histories says so and leaves the cursor alone", async ({ request }) => {
    await apiSignInSuperadmin(request);
    const db = testDb();
    // 503, the stub's default failStatus: an FPL failure that does not trip the gateway breaker,
    // which would refuse background calls for every spec after this one.
    await control(request, { failRoutes: ["entry/history"] });
    try {
      const result = await process(request, leagueId, { skipRoster: true });
      expect(result.ok).toBe(false);
      expect(result.done).toBe(false);
      expect(result.settleError).toMatch(/FPL returned no histories/);
      expect(result.settledThroughGw).toBe(0);
    } finally {
      await control(request, { failRoutes: [] });
    }
    const rows = await db.select().from(schema.fplClassicEntryGws).where(eq(schema.fplClassicEntryGws.leagueId, leagueId));
    expect(rows.length).toBe(0);
  });

  test("when FPL cannot say which gameweeks have concluded, Process and the listing say so — never 'up to date'", async ({ request }) => {
    await apiSignInSuperadmin(request);
    await control(request, { failRoutes: ["event-status", "fixtures", "bootstrap-static"] });
    try {
      const sweep = await process(request, leagueId, { skipRoster: true });
      expect(sweep.ok).toBe(false);
      expect(sweep.done, "an outage must not read as caught up").toBe(false);
      expect(sweep.settleError).toMatch(/Can't tell which gameweeks FPL has concluded/);

      // Process GWn too — an outage is retryable, so not a 400 "out of range".
      const gwRes = await request.post(`/api/superadmin/fpl-classic/${leagueId}/process`, { data: { gw: 1 }, failOnStatusCode: false });
      expect(gwRes.status()).toBe(200);
      expect((await gwRes.json()).settleError).toMatch(/Can't tell which gameweeks FPL has concluded/);

      const listing = await request.get("/api/superadmin/fpl-classic/leagues").then((r) => r.json());
      expect(listing.fplStatus.source).toBe("unavailable");
    } finally {
      await control(request, { failRoutes: [] });
    }
  });

  test("once FPL answers again, Process catches up every pending gameweek", async ({ request }) => {
    await apiSignInSuperadmin(request);
    const result = await processUntilDone(request, leagueId);
    expect(result.settledThroughGw).toBe(5);
    expect(result.remainingEntrants).toBe(0);

    const db = testDb();
    const rows = await db.select().from(schema.fplClassicEntryGws).where(eq(schema.fplClassicEntryGws.leagueId, leagueId));
    // The joiner's floor is GW6, so only the STUB_ENTRANT_COUNT - 1 remaining founders have GW1-5 rows.
    expect(rows.length).toBe((STUB_ENTRANT_COUNT - 1) * 5);
  });
});
