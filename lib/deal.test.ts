import { describe, expect, it, vi } from "vitest";
import {
  dealBatch,
  type DealFrom,
  type DealSession,
  type DealStore,
  type FreshRow,
  type PoolRow,
  type RestaurantLite,
  type YesRow,
} from "./deal";
import type { AddRow, DeckSearchBody, NearbyBody } from "./deck";
import type { GooglePlace } from "./places/place";
import { DEFAULT_FILTERS } from "./session-filters";

const SESSION = "11111111-1111-4111-8111-111111111111";
const A = "user-a";
const B = "user-b";
const harvard = { lat: 42.3736, lng: -71.119 };

function add(user_id: string, place_id: string, minute: number): AddRow {
  return { user_id, place_id, created_at: `2026-11-06T18:${String(minute).padStart(2, "0")}:00.000Z` };
}

function place(id: string, miles = 0.5, extra: Partial<GooglePlace> = {}): GooglePlace {
  return {
    id,
    displayName: { text: `Place ${id}` },
    location: { latitude: harvard.lat, longitude: harvard.lng + miles / 51.6 },
    priceLevel: "PRICE_LEVEL_MODERATE",
    photos: [{ name: `places/${id}/photos/p` }],
    ...extra,
  };
}

function places(prefix: string, count: number, miles = 0.5) {
  return Array.from({ length: count }, (_, i) => place(`${prefix}${i + 1}`, miles));
}

type Row = RestaurantLite & { session_id: string; data?: unknown };

type Memory = {
  session: DealSession;
  adds: AddRow[];
  restaurants: Row[];
  members: string[];
  /** Suggestion rows the commits inserted, in order: dealt ones and spares for the pool. */
  inserted: FreshRow[];
  yes: YesRow[];
  /** The session has a results row (the finalists of the last tally). */
  hasResult: boolean;
  /** Members whose done_swiping flag is set. */
  done: string[];
  /** Every commit attempted, won or lost. */
  claims: { status: string; batch: number }[];
  /** Commits that won and were written. */
  commits: number;
  /** Make the next N commits throw partway, the way a failed statement aborts the SQL function. */
  failCommits: number;
  /** Filter saves outside a deal (a wider search that found nothing). */
  filterSaves: number;
};

type Seed = {
  session?: Partial<DealSession>;
  adds?: AddRow[];
  restaurants?: Row[];
  members?: string[];
  done?: string[];
  hasResult?: boolean;
};

function memory(overrides: Seed = {}) {
  const db: Memory = {
    session: {
      id: SESSION,
      status: "lobby",
      batch: 0,
      filters: DEFAULT_FILTERS,
      center_lat: harvard.lat,
      center_lng: harvard.lng,
      batch_size: 20,
      deck_mix: "mostly_adds",
      search_body: null,
      page_token: null,
      ...overrides.session,
    },
    adds: overrides.adds ?? [],
    restaurants: overrides.restaurants ?? [],
    members: overrides.members ?? [A, B],
    inserted: [],
    yes: [],
    hasResult: overrides.hasResult ?? false,
    done: overrides.done ?? [],
    claims: [],
    commits: 0,
    failCommits: 0,
    filterSaves: 0,
  };
  // Every add has its member-source row from the lobby.
  for (const a of db.adds) {
    if (!db.restaurants.some((r) => r.place_id === a.place_id)) {
      db.restaurants.push({ session_id: SESSION, place_id: a.place_id, source: "member", batch: null });
    }
  }
  const store: DealStore = {
    async listAdds() {
      return db.adds;
    },
    async listRestaurants() {
      return db.restaurants.map(({ place_id, source, batch }) => ({ place_id, source, batch }));
    },
    async listMemberIds() {
      return db.members;
    },
    async listPool() {
      return db.restaurants
        .filter((r) => r.source === "suggested" && r.batch === null)
        .map((r) => ({ place_id: r.place_id, data: r.data as PoolRow["data"] }));
    },
    // The commit_deal SQL function: the claim and every write in one
    // transaction. The writes land on a draft that replaces the data only at
    // the end, so a failure partway leaves nothing behind. There is no await
    // inside, so two callers can't interleave, which is the row lock's job.
    async commitDeal(_id, expect, commit) {
      db.claims.push(expect);
      if (db.session.status !== expect.status || db.session.batch !== expect.batch) return false;
      const batch = expect.batch + 1;
      const draft = structuredClone({
        session: db.session,
        restaurants: db.restaurants,
        inserted: db.inserted,
        yes: db.yes,
      });
      draft.session = {
        ...draft.session,
        status: "swiping",
        batch,
        search_body: commit.searchBody,
        page_token: commit.pageToken,
        ...(commit.filters ? { filters: commit.filters } : {}),
      };
      for (const row of commit.fresh) {
        if (draft.restaurants.some((r) => r.place_id === row.place_id)) continue;
        draft.inserted.push(row);
        draft.restaurants.push({
          session_id: SESSION,
          place_id: row.place_id,
          source: "suggested",
          batch: row.dealt ? batch : null,
          data: row.data,
        });
      }
      for (const row of commit.pool) {
        const kept = draft.restaurants.find(
          (r) => r.place_id === row.place_id && r.source === "suggested" && r.batch === null,
        );
        if (kept) Object.assign(kept, { batch, data: row.data });
      }
      if (db.failCommits > 0) {
        db.failCommits -= 1;
        throw new Error("commit_deal failed partway");
      }
      for (const r of draft.restaurants) {
        if (r.source === "member" && r.batch === null && commit.adds.includes(r.place_id)) r.batch = batch;
      }
      for (const y of commit.yes) {
        if (!draft.yes.some((have) => have.user_id === y.user_id && have.place_id === y.place_id)) draft.yes.push(y);
      }
      Object.assign(db, draft, {
        hasResult: false,
        done: db.members.filter((id) => commit.idle.includes(id)),
        commits: db.commits + 1,
      });
      return true;
    },
    async saveFilters(_id, expect, filters) {
      if (db.session.status !== expect.status || db.session.batch !== expect.batch) return false;
      db.session = { ...db.session, filters, search_body: null, page_token: null };
      db.filterSaves += 1;
      return true;
    },
  };
  return { db, store };
}

/** Everything a deal can write, to compare before and after. */
const written = (db: Memory) =>
  structuredClone({
    session: db.session,
    restaurants: db.restaurants,
    inserted: db.inserted,
    yes: db.yes,
    hasResult: db.hasResult,
    done: db.done,
    commits: db.commits,
  });

function google(pages: { places?: GooglePlace[]; nextPageToken?: string }[] = [], nearby: GooglePlace[][] = []) {
  let page = 0;
  let circle = 0;
  return {
    searchText: vi.fn<(body: DeckSearchBody & { pageToken?: string }) => Promise<{ places?: GooglePlace[]; nextPageToken?: string }>>(
      async () => pages[page++] ?? { places: [] },
    ),
    searchNearby: vi.fn<(body: NearbyBody) => Promise<{ places?: GooglePlace[] }>>(
      async () => ({ places: nearby[circle++] ?? [] }),
    ),
    photoUri: vi.fn(async (name: string) => `https://lh3.googleusercontent.com/${name}`),
  };
}

const input = (db: Memory, from: DealFrom = "lobby") => ({ session: db.session, hostLocation: null, from });

/** What the tally does between batches: swiping → deciding. */
const decide = (db: Memory) => {
  db.session = { ...db.session, status: "deciding" };
};

describe("dealBatch: start", () => {
  it("deals the adds, fills the batch from one Text Search, and resolves photos only for dealt cards", async () => {
    const { db, store } = memory({ adds: [add(A, "a1", 1), add(B, "b1", 2), add(A, "a2", 3)] });
    const g = google([{ places: places("s", 25), nextPageToken: "page2" }]);

    const result = await dealBatch({ store, places: g }, input(db));

    expect(result).toMatchObject({ ok: true, batch: 1, adds: ["a1", "b1", "a2"], exhausted: false });
    if (!result.ok) throw new Error("failed");
    expect(result.suggestions).toHaveLength(17);
    expect(result.suggestions).toEqual(places("s", 17).map((p) => p.id));
    expect(g.searchText).toHaveBeenCalledTimes(1);
    expect(g.searchText.mock.calls[0][0]).toMatchObject({ textQuery: "restaurants", pageSize: 20, openNow: true });
    expect(g.searchText.mock.calls[0][0]).not.toHaveProperty("pageToken");
    expect(g.searchNearby).not.toHaveBeenCalled();
    expect(g.photoUri).toHaveBeenCalledTimes(17);

    expect(db.inserted[0]).toMatchObject({ dealt: true, place_id: "s1" });
    expect(db.restaurants.find((r) => r.place_id === "s1")).toMatchObject({ source: "suggested", batch: 1 });
    // The 8 results the batch didn't use wait in the pool, with no photo yet.
    const pool = db.inserted.filter((row) => !row.dealt);
    expect(pool.map((row) => row.place_id)).toEqual(places("s", 25).slice(17).map((p) => p.id));
    expect(pool[0].data).toMatchObject({ name: "Place s18", photoUri: null });
    expect(db.inserted[0].data).toMatchObject({ name: "Place s1", photoUri: "https://lh3.googleusercontent.com/places/s1/photos/p" });
    expect(db.restaurants.filter((r) => r.source === "member").map((r) => r.batch)).toEqual([1, 1, 1]);
    expect(db.yes).toEqual([
      { user_id: A, place_id: "a1" },
      { user_id: B, place_id: "b1" },
      { user_id: A, place_id: "a2" },
    ]);
    expect(db.session).toMatchObject({ status: "swiping", batch: 1, page_token: "page2" });
    expect(db.session.search_body).toMatchObject({ nearbyNext: 0, body: { textQuery: "restaurants" } });
    // The claim and every write went in as one commit.
    expect(db.claims).toEqual([{ status: "lobby", batch: 0 }]);
    expect(db.commits).toBe(1);
  });

  it("deals only the adds when the mix is adds only, without calling Google", async () => {
    const { db, store } = memory({ session: { deck_mix: "adds_only" }, adds: [add(A, "a1", 1), add(B, "b1", 2)] });
    const g = google();

    const result = await dealBatch({ store, places: g }, input(db));

    expect(result).toMatchObject({ ok: true, batch: 1, adds: ["a1", "b1"], suggestions: [], exhausted: false });
    expect(g.searchText).not.toHaveBeenCalled();
    expect(g.photoUri).not.toHaveBeenCalled();
    expect(db.session.search_body).toBeNull();
  });

  it("refuses to start with no adds when the mix is adds only, touching nothing", async () => {
    const { db, store } = memory({ session: { deck_mix: "adds_only" } });
    const g = google();

    expect(await dealBatch({ store, places: g }, input(db))).toEqual({ ok: false, code: "nothing_to_deal" });
    expect(db.claims).toHaveLength(0);
    expect(db.session.status).toBe("lobby");
  });

  it("filters suggestions by distance and skips places already in the session", async () => {
    const { db, store } = memory({ adds: [add(A, "a1", 1)] });
    const g = google([{ places: [place("far", 5), place("a1"), place("near", 1), place("near"), place("edge", 2.5)] }]);

    const result = await dealBatch({ store, places: g }, input(db));

    expect(result).toMatchObject({ ok: true, adds: ["a1"], suggestions: ["near"] });
  });

  it("refuses when the session has left the lobby", async () => {
    const { db, store } = memory({ session: { status: "swiping", batch: 1 } });
    expect(await dealBatch({ store, places: google() }, input(db))).toEqual({ ok: false, code: "not_lobby" });
  });

  it("gives way when someone else started first", async () => {
    const { db, store } = memory({ adds: [add(A, "a1", 1)] });
    const g = google([{ places: places("s", 5) }]);
    store.commitDeal = async () => false;

    expect(await dealBatch({ store, places: g }, input(db))).toEqual({ ok: false, code: "conflict" });
    expect(db.inserted).toHaveLength(0);
    expect(db.yes).toHaveLength(0);
  });

  it("deals a shared spot once and records both members' yes", async () => {
    const { db, store } = memory({
      session: { deck_mix: "adds_only" },
      adds: [add(A, "shared", 1), add(B, "shared", 2), add(B, "b1", 3)],
    });

    const result = await dealBatch({ store, places: google() }, input(db));

    expect(result).toMatchObject({ ok: true, adds: ["shared", "b1"] });
    expect(db.yes.map((y) => `${y.user_id}:${y.place_id}`)).toEqual([`${A}:shared`, `${B}:shared`, `${B}:b1`]);
  });
});

describe("dealBatch: one commit", () => {
  const seed = (): Seed => ({ adds: [add(A, "a1", 1), add(B, "b1", 2)] });

  it("leaves nothing half-written when the commit fails partway, and the retry deals the batch once", async () => {
    const { db, store } = memory(seed());
    const g = google([{ places: places("s", 20), nextPageToken: "page2" }, { places: places("s", 20), nextPageToken: "page2" }]);
    const before = written(db);
    db.failCommits = 1;

    await expect(dealBatch({ store, places: g }, input(db))).rejects.toThrow("commit_deal failed partway");

    // Still the lobby: no batch number, no cards, no yeses, no search state.
    expect(written(db)).toEqual(before);
    expect(db.session).toMatchObject({ status: "lobby", batch: 0, search_body: null, page_token: null });

    // The retry starts from the same session, so it runs the same first search.
    const retry = await dealBatch({ store, places: g }, input(db));

    expect(retry).toMatchObject({ ok: true, batch: 1, adds: ["a1", "b1"] });
    expect(g.searchText.mock.calls[1][0]).not.toHaveProperty("pageToken");
    expect(db.commits).toBe(1);
    expect(db.session).toMatchObject({ status: "swiping", batch: 1, page_token: "page2" });
    expect(db.restaurants.filter((r) => r.batch === 1)).toHaveLength(20);
    expect(db.yes).toHaveLength(2);
  });

  it("writes nothing when Google fails", async () => {
    const { db, store } = memory(seed());
    const g = google();
    g.searchText.mockRejectedValueOnce(new Error("Places timed out"));
    const before = written(db);

    await expect(dealBatch({ store, places: g }, input(db))).rejects.toThrow("Places timed out");

    expect(written(db)).toEqual(before);
    expect(db.claims).toHaveLength(0);
  });

  it("deals one batch when two deals run at once", async () => {
    const { db, store } = memory(seed());
    const g = google([{ places: places("s", 20) }, { places: places("t", 20) }]);

    const results = await Promise.all([
      dealBatch({ store, places: g }, input(db)),
      dealBatch({ store, places: g }, input(db)),
    ]);

    const won = results.filter((r) => r.ok);
    expect(won).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, code: "conflict" }]);
    expect(db.claims).toHaveLength(2);
    expect(db.commits).toBe(1);
    expect(db.session.batch).toBe(1);
    const winner = won[0];
    if (!winner.ok) throw new Error("failed");
    // Only the winner's cards are in the session; the loser's search left no rows at all.
    expect(db.restaurants.filter((r) => r.batch === 1).map((r) => r.place_id).sort()).toEqual(
      [...winner.adds, ...winner.suggestions].sort(),
    );
    expect(db.restaurants.filter((r) => r.source === "suggested")).toHaveLength(20);
  });

  it("resets the done flags and drops the finalists with the new batch", async () => {
    const { db, store } = memory({
      session: { status: "deciding", batch: 1, deck_mix: "adds_only" },
      adds: [add(A, "a1", 1), add(B, "b1", 2)],
      done: [A, B],
      hasResult: true,
    });

    expect(await dealBatch({ store, places: google() }, input(db, "deciding"))).toMatchObject({ ok: true, batch: 2 });

    expect(db.done).toEqual([]);
    expect(db.hasResult).toBe(false);
  });

  it("keeps the finalists and the done flags when the commit fails", async () => {
    const { db, store } = memory({
      session: { status: "deciding", batch: 1, deck_mix: "adds_only" },
      adds: [add(A, "a1", 1), add(B, "b1", 2)],
      done: [A, B],
      hasResult: true,
    });
    db.failCommits = 1;

    await expect(dealBatch({ store, places: google() }, input(db, "deciding"))).rejects.toThrow();

    expect(db).toMatchObject({ done: [A, B], hasResult: true, session: { status: "deciding", batch: 1 } });
    expect(db.restaurants.every((r) => r.batch === null)).toBe(true);
  });
});

describe("dealBatch: later batches", () => {
  it("splits each batch by the mix, deals the pool before calling Google again", async () => {
    const adds = [
      ...Array.from({ length: 6 }, (_, i) => add(A, `a${i + 1}`, i)),
      ...Array.from({ length: 6 }, (_, i) => add(B, `b${i + 1}`, 20 + i)),
    ];
    const { db, store } = memory({ session: { batch_size: 10, deck_mix: "mostly_adds" }, adds });
    const g = google([{ places: places("s", 20), nextPageToken: "page2" }]);

    // 75% of 10, rounded, is 8 adds; 2 suggestions fill the rest.
    const first = await dealBatch({ store, places: g }, input(db));
    decide(db);
    expect(first).toMatchObject({
      ok: true,
      batch: 1,
      adds: ["a1", "b1", "a2", "b2", "a3", "b3", "a4", "b4"],
      suggestions: ["s1", "s2"],
    });
    expect(g.searchText).toHaveBeenCalledTimes(1);
    expect(g.photoUri).toHaveBeenCalledTimes(2);
    expect(db.restaurants.filter((r) => r.source === "suggested" && r.batch === null)).toHaveLength(18);

    // Only 4 adds are left, so suggestions fill the other 6, straight from the pool.
    const second = await dealBatch({ store, places: g }, input(db, "deciding"));
    expect(second).toMatchObject({
      ok: true,
      batch: 2,
      adds: ["a5", "b5", "a6", "b6"],
      suggestions: ["s3", "s4", "s5", "s6", "s7", "s8"],
    });
    expect(g.searchText).toHaveBeenCalledTimes(1);
    expect(g.photoUri).toHaveBeenCalledTimes(8);
    const s3 = db.restaurants.find((r) => r.place_id === "s3");
    expect(s3).toMatchObject({ batch: 2, data: { photoUri: "https://lh3.googleusercontent.com/places/s3/photos/p" } });
    expect(db.restaurants.filter((r) => r.batch === 2)).toHaveLength(10);
    expect(db.session.page_token).toBe("page2");
  });

  it("fills with adds when the suggestions run out", async () => {
    const adds = Array.from({ length: 10 }, (_, i) => add(i % 2 ? B : A, `m${i + 1}`, i));
    const { db, store } = memory({ session: { batch_size: 10, deck_mix: "mostly_new" }, adds });
    const g = google([{ places: [place("only")] }]);

    const result = await dealBatch({ store, places: g }, input(db));

    // 25% of 10 rounds to 3 adds, but one suggestion is all the area has.
    expect(result).toMatchObject({ ok: true, suggestions: ["only"] });
    if (!result.ok) throw new Error("failed");
    expect(result.adds).toHaveLength(9);
  });

  it("gives every mix its share of adds", async () => {
    const shares = { adds_only: 10, mostly_adds: 8, half: 5, mostly_new: 3 } as const;
    for (const [mix, expected] of Object.entries(shares)) {
      const adds = Array.from({ length: 12 }, (_, i) => add(i % 2 ? B : A, `m${i + 1}`, i));
      const { db, store } = memory({ session: { batch_size: 10, deck_mix: mix as keyof typeof shares }, adds });
      const result = await dealBatch({ store, places: google([{ places: places("s", 20) }]) }, input(db));
      if (!result.ok) throw new Error("failed");
      expect([mix, result.adds.length, result.suggestions.length]).toEqual([mix, expected, 10 - expected]);
    }
  });

  it("marks a member done when the batch is only their own adds, but never the whole group", async () => {
    const adds = [add(A, "a1", 1), add(A, "a2", 2)];
    const two = memory({ session: { batch_size: 5, deck_mix: "adds_only" }, adds });
    await dealBatch({ store: two.store, places: google() }, input(two.db));
    expect(two.db.done).toEqual([A]);

    // Alone, someone still has to finish the batch for the tally to run.
    const solo = memory({ session: { batch_size: 5, deck_mix: "adds_only" }, adds, members: [A] });
    await dealBatch({ store: solo.store, places: google() }, input(solo.db));
    expect(solo.db.done).toEqual([]);

    // A suggestion in the batch gives everyone something to swipe.
    const mixed = memory({ session: { batch_size: 5, deck_mix: "half" }, adds });
    await dealBatch({ store: mixed.store, places: google([{ places: places("s", 5) }]) }, input(mixed.db));
    expect(mixed.db.done).toEqual([]);
  });

  it("pages the same Text Search with the stored body and token", async () => {
    const { db, store } = memory();
    const g = google([
      { places: places("p", 20), nextPageToken: "page2" },
      { places: places("q", 20), nextPageToken: "page3" },
    ]);

    await dealBatch({ store, places: g }, input(db));
    decide(db);
    const second = await dealBatch({ store, places: g }, input(db, "deciding"));

    expect(second).toMatchObject({ ok: true, batch: 2 });
    expect(g.searchText).toHaveBeenCalledTimes(2);
    const [firstBody, secondBody] = g.searchText.mock.calls.map((c) => c[0]);
    expect(secondBody).toEqual({ ...firstBody, pageToken: "page2" });
    expect(db.session.page_token).toBe("page3");
  });

  it("fetches one extra page when the filters leave the batch short, never a third", async () => {
    const { db, store } = memory({ session: { filters: { ...DEFAULT_FILTERS, drinks: ["wine"] } } });
    const noWine = places("x", 12).map((p) => ({ ...p, servesWine: false }));
    const g = google([
      { places: [...places("p", 8), ...noWine], nextPageToken: "page2" },
      { places: [...places("q", 6), ...noWine], nextPageToken: "page3" },
      { places: places("r", 20), nextPageToken: "page4" },
    ]);

    const result = await dealBatch({ store, places: g }, input(db));

    expect(result).toMatchObject({ ok: true, batch: 1, exhausted: false });
    if (!result.ok) throw new Error("failed");
    expect(g.searchText).toHaveBeenCalledTimes(2);
    expect(g.searchText.mock.calls[1][0]).toMatchObject({ pageToken: "page2" });
    expect(result.suggestions).toEqual([...places("p", 8), ...places("q", 6)].map((p) => p.id));
    expect(db.session.page_token).toBe("page3");
    expect(g.searchNearby).not.toHaveBeenCalled();
  });

  it("deals confirmed matches before unknown ones", async () => {
    const { db, store } = memory({ session: { filters: { ...DEFAULT_FILTERS, openNow: false, prices: [], amenities: ["outdoor"] } } });
    const g = google([{ places: [place("maybe"), place("patio", 0.5, { outdoorSeating: true }), place("inside", 0.5, { outdoorSeating: false })] }]);

    const result = await dealBatch({ store, places: g }, input(db));

    if (!result.ok) throw new Error("failed");
    expect(result.suggestions).toEqual(["patio", "maybe"]);
  });

  it("switches to Nearby Search over smaller circles once the pages run out, filtering price and open-now", async () => {
    const { db, store } = memory();
    const nearby1 = [...places("n", 10), place("pricey", 0.3, { priceLevel: "PRICE_LEVEL_VERY_EXPENSIVE" }), place("closed", 0.3, { currentOpeningHours: { openNow: false } })];
    const nearby2 = [...places("n", 5), ...places("m", 10)];
    const g = google([{ places: places("p", 20) }], [nearby1, nearby2]);

    await dealBatch({ store, places: g }, input(db));
    expect(db.session.page_token).toBeNull();
    decide(db);

    const second = await dealBatch({ store, places: g }, input(db, "deciding"));

    expect(second).toMatchObject({ ok: true, batch: 2, exhausted: false });
    if (!second.ok) throw new Error("failed");
    expect(g.searchText).toHaveBeenCalledTimes(1);
    expect(g.searchNearby).toHaveBeenCalledTimes(2);
    expect(g.searchNearby.mock.calls[0][0]).toMatchObject({ includedTypes: ["restaurant"], maxResultCount: 20 });
    expect(second.suggestions).toEqual([...places("n", 10).map((p) => p.id), ...places("m", 10).map((p) => p.id)]);
    expect(db.session.search_body).toMatchObject({ nearbyNext: 2 });
  });

  it("reports an exhausted area once every circle is used and nothing new turns up", async () => {
    const { db, store } = memory({ session: { status: "deciding", batch: 3, search_body: { body: { textQuery: "restaurants" }, nearbyNext: 7 }, page_token: null } });
    const g = google();

    expect(await dealBatch({ store, places: g }, input(db, "deciding"))).toEqual({ ok: false, code: "nothing_to_deal" });
    expect(g.searchText).not.toHaveBeenCalled();
    expect(g.searchNearby).not.toHaveBeenCalled();
  });

  it("refuses to deal a later batch unless the session is deciding", async () => {
    const { db, store } = memory({ session: { status: "swiping", batch: 1 } });
    expect(await dealBatch({ store, places: google() }, input(db, "deciding"))).toEqual({ ok: false, code: "not_swiping" });
  });

  it("deals the automatic next batch straight from swiping", async () => {
    const { db, store } = memory({
      session: { status: "swiping", batch: 1, deck_mix: "adds_only" },
      adds: [add(A, "a1", 1), add(B, "b1", 2)],
      done: [A, B],
    });

    const result = await dealBatch({ store, places: google() }, input(db, "swiping"));

    expect(result).toMatchObject({ ok: true, batch: 2, adds: ["a1", "b1"] });
    expect(db.claims).toEqual([{ status: "swiping", batch: 1 }]);
    expect(db.session).toMatchObject({ status: "swiping", batch: 2 });
    expect(db.done).toEqual([]);
  });

  it("refuses the automatic next batch once the session has left swiping", async () => {
    const { db, store } = memory({ session: { status: "deciding", batch: 1 } });
    expect(await dealBatch({ store, places: google() }, input(db, "swiping"))).toEqual({ ok: false, code: "not_swiping" });
    expect(db.claims).toHaveLength(0);
  });
});

describe("dealBatch: widen", () => {
  const wider = { ...DEFAULT_FILTERS, distanceMi: 5 };
  const exhausted = (): Seed => ({
    session: {
      status: "deciding",
      batch: 2,
      search_body: { body: { textQuery: "restaurants" }, nearbyNext: 7 },
      page_token: null,
    },
    hasResult: true,
  });
  /** What the widen route passes: the wider filters, the search started over, nothing saved yet. */
  const widen = (db: Memory) => ({
    session: { ...db.session, filters: wider, search_body: null, page_token: null },
    hostLocation: null,
    from: "deciding" as const,
    saveFilters: true,
  });

  it("saves the wider filters in the same commit as the batch", async () => {
    const { db, store } = memory(exhausted());
    const g = google([{ places: places("w", 20, 4), nextPageToken: "wide2" }]);

    const result = await dealBatch({ store, places: g }, widen(db));

    expect(result).toMatchObject({ ok: true, batch: 3 });
    expect(db.session).toMatchObject({ status: "swiping", batch: 3, filters: wider, page_token: "wide2" });
    expect(db.commits).toBe(1);
    expect(db.filterSaves).toBe(0);
  });

  it("leaves the filters and the search as they were when the deal fails", async () => {
    const seeded = exhausted();
    const { db, store } = memory(seeded);
    const g = google([{ places: places("w", 20, 4) }, { places: places("w", 20, 4) }]);
    const before = written(db);
    db.failCommits = 1;

    await expect(dealBatch({ store, places: g }, widen(db))).rejects.toThrow("commit_deal failed partway");

    expect(written(db)).toEqual(before);
    expect(db.session).toMatchObject({ status: "deciding", batch: 2, filters: DEFAULT_FILTERS });
    expect(db.session.search_body).toMatchObject({ nearbyNext: 7 });

    // A Google failure is the same: nothing was widened.
    g.searchText.mockRejectedValueOnce(new Error("Places timed out"));
    await expect(dealBatch({ store, places: g }, widen(db))).rejects.toThrow("Places timed out");
    expect(written(db)).toEqual(before);
  });

  it("saves only the wider filters when the wider search finds nothing, so the next widen goes further", async () => {
    const { db, store } = memory(exhausted());
    const g = google();

    expect(await dealBatch({ store, places: g }, widen(db))).toEqual({ ok: false, code: "nothing_to_deal" });

    expect(db.session).toMatchObject({ status: "deciding", batch: 2, filters: wider, search_body: null, page_token: null });
    expect(db.filterSaves).toBe(1);
    expect(db.commits).toBe(0);
    // Still the "Nothing matches" state: the finalists row is untouched.
    expect(db.hasResult).toBe(true);
  });

  it("doesn't save filters on an ordinary deal that finds nothing", async () => {
    const { db, store } = memory(exhausted());

    expect(await dealBatch({ store, places: google() }, input(db, "deciding"))).toEqual({ ok: false, code: "nothing_to_deal" });
    expect(db.filterSaves).toBe(0);
    expect(db.session.filters).toEqual(DEFAULT_FILTERS);
  });
});
