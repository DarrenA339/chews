import { describe, expect, it, vi } from "vitest";
import type { DealResult, DealSession } from "./deal";
import {
  doneSwiping,
  endSwiping,
  finishBatch,
  type FinishStore,
  type ResultRow,
  type SessionStatus,
} from "./finish-batch";
import { DEFAULT_FILTERS } from "./session-filters";
import type { Swipe } from "./voting";

const SESSION = "11111111-1111-4111-8111-111111111111";
const A = "user-a";
const B = "user-b";
const STRANGER = "user-z";

function session(overrides: Partial<DealSession> = {}): DealSession {
  return {
    id: SESSION,
    status: "swiping",
    batch: 1,
    filters: DEFAULT_FILTERS,
    center_lat: 42.37,
    center_lng: -71.12,
    batch_size: 10,
    deck_mix: "mostly_adds",
    search_body: null,
    page_token: null,
    ...overrides,
  };
}

type Memory = {
  status: SessionStatus;
  batch: number;
  /** The results row: null until a batch result is committed, and again after a deal. */
  result: ResultRow | null;
  /** Members whose done_swiping flag is set. */
  done: string[];
  /** Every result commit attempted, won or lost, by the batch it was for. */
  claims: number[];
  /** Commits that won and were written: results and deals. */
  commits: number;
  /** Make the next N result commits throw partway, the way a failed statement aborts the SQL function. */
  failCommits: number;
};

function memory(seed: { members?: string[]; places?: string[]; swipes?: Swipe[]; status?: SessionStatus } = {}) {
  const members = seed.members ?? [A, B];
  const db: Memory = {
    status: seed.status ?? "swiping",
    batch: 1,
    result: null,
    done: [],
    claims: [],
    commits: 0,
    failCommits: 0,
  };
  const store: FinishStore = {
    // The mark_done_swiping SQL function: the batch check, the flip and the
    // count under one lock on the session row, so nothing interleaves.
    async markDone(_id, userId, batch) {
      if (!members.includes(userId)) return { member: false, current: false, remaining: 0 };
      if (db.status !== "swiping" || db.batch !== batch) return { member: true, current: false, remaining: 0 };
      if (!db.done.includes(userId)) db.done.push(userId);
      return { member: true, current: true, remaining: members.filter((id) => !db.done.includes(id)).length };
    },
    async listMemberIds() {
      return members;
    },
    async listDealtPlaceIds() {
      return seed.places ?? ["p1", "p2", "p3"];
    },
    async listSwipes() {
      return seed.swipes ?? [];
    },
    // The commit_batch_result SQL function: the claim, the result row and the
    // done flags in one transaction. Nothing is assigned until every check has
    // passed, so a failure partway leaves the batch open with no result.
    async commitResult(_id, batch, commit) {
      db.claims.push(batch);
      if (db.status !== "swiping" || db.batch !== batch) return false;
      if (db.failCommits > 0) {
        db.failCommits -= 1;
        throw new Error("commit_batch_result failed partway");
      }
      db.status = commit.status;
      db.result = commit.result;
      if (commit.endForAll) db.done = [...members];
      db.commits += 1;
      return true;
    },
    async goWithIt() {
      return false;
    },
  };
  return { db, store };
}

type Deal = (s: DealSession) => Promise<DealResult>;

/** A deal that behaves like dealBatch's commit: only from the status and batch it was given, then batch + 1. */
function dealer(db: Memory) {
  return vi.fn<Deal>(async (s) => {
    if (db.status !== s.status || db.batch !== s.batch) return { ok: false, code: "conflict" };
    db.batch += 1;
    db.result = null;
    db.done = [];
    db.commits += 1;
    return { ok: true, batch: db.batch, adds: [], suggestions: ["s1"], exhausted: false };
  });
}

const nothingLeft = () => vi.fn<Deal>(async () => ({ ok: false, code: "nothing_to_deal" }));

const yes = (userId: string, placeId: string): Swipe => ({ userId, placeId, value: "yes" });
const no = (userId: string, placeId: string): Swipe => ({ userId, placeId, value: "no" });

describe("finishBatch", () => {
  it("gives way with a conflict when someone else finished the batch first, writing nothing", async () => {
    // The caller read the session while it was swiping; by the commit it has moved on.
    const { db, store } = memory({ status: "deciding", swipes: [yes(A, "p1"), no(B, "p1")] });
    const deal = vi.fn<Deal>();

    expect(await finishBatch({ store, deal }, session())).toEqual({ ok: false, code: "conflict" });
    expect(db.result).toBeNull();
    expect(db.status).toBe("deciding");
    expect(deal).not.toHaveBeenCalled();
  });

  it("refuses unless the session is swiping", async () => {
    const { db, store } = memory();
    const deal = vi.fn<Deal>();
    expect(await finishBatch({ store, deal }, session({ status: "deciding" }))).toEqual({ ok: false, code: "not_swiping" });
    expect(db.claims).toHaveLength(0);
  });

  it("writes the result and ends the session on one unanimous yes", async () => {
    const { db, store } = memory({ swipes: [yes(A, "p1"), yes(B, "p1"), yes(A, "p2"), no(B, "p2")] });
    const deal = vi.fn<Deal>();

    const result = await finishBatch({ store, deal }, session());

    expect(result).toEqual({ ok: true, step: "winner", finalists: ["p1"], status: "done", exhausted: false });
    expect(db.status).toBe("done");
    expect(db.result).toMatchObject({ finalists: ["p1"], winner_place_id: "p1", runner_up_place_id: "p2" });
    // The status and the result went in as one commit.
    expect(db.commits).toBe(1);
  });

  it("sends several unanimous yeses straight to ranking", async () => {
    const { db, store } = memory({ swipes: [yes(A, "p1"), yes(B, "p1"), yes(A, "p3"), yes(B, "p3")] });

    const result = await finishBatch({ store, deal: vi.fn() }, session());

    expect(result).toMatchObject({ ok: true, step: "final-round", finalists: ["p1", "p3"], status: "ranking" });
    expect(db.status).toBe("ranking");
    expect(db.result).toMatchObject({ finalists: ["p1", "p3"], winner_place_id: null });
  });

  it("stores the finalists and waits for the host with two or more", async () => {
    const { db, store } = memory({ swipes: [yes(A, "p1"), no(B, "p1"), yes(B, "p2"), no(A, "p2")] });

    const result = await finishBatch({ store, deal: vi.fn() }, session());

    expect(result).toMatchObject({ ok: true, step: "host-choice", finalists: ["p1", "p2"], status: "deciding" });
    expect(db.status).toBe("deciding");
    expect(db.result).toMatchObject({ finalists: ["p1", "p2"], winner_place_id: null });
  });

  it("asks the host to confirm a single finalist", async () => {
    const { db, store } = memory({ swipes: [yes(A, "p2"), no(B, "p2"), no(A, "p1"), no(B, "p1")] });

    const result = await finishBatch({ store, deal: vi.fn() }, session());

    expect(result).toMatchObject({ ok: true, step: "confirm-one", finalists: ["p2"], status: "deciding" });
    expect(db.result).toMatchObject({ finalists: ["p2"] });
  });

  it("deals the next batch straight from swiping when nothing qualifies", async () => {
    const { db, store } = memory({ swipes: [no(A, "p1"), no(B, "p1")] });
    const deal = dealer(db);

    const result = await finishBatch({ store, deal }, session());

    expect(result).toMatchObject({ ok: true, step: "deal-more", status: "swiping", exhausted: false });
    expect(deal).toHaveBeenCalledTimes(1);
    expect(deal.mock.calls[0][0]).toMatchObject({ status: "swiping", batch: 1 });
    // The session never passed through deciding, and no result was written on the way.
    expect(db).toMatchObject({ status: "swiping", batch: 2, result: null });
    expect(db.claims).toHaveLength(0);
  });

  it("goes to deciding with no finalists when the area is out of places", async () => {
    const { db, store } = memory({ swipes: [] });

    const result = await finishBatch({ store, deal: nothingLeft() }, session());

    expect(result).toEqual({ ok: true, step: "deal-more", finalists: [], status: "deciding", exhausted: true });
    expect(db.status).toBe("deciding");
    expect(db.result).toMatchObject({ finalists: [], winner_place_id: null });
  });

  it("marks everyone done in the same commit when the host ended picking, and not otherwise", async () => {
    const swipes = [yes(A, "p1"), no(B, "p1"), yes(B, "p2"), no(A, "p2")];
    const ended = memory({ swipes });
    await finishBatch({ store: ended.store, deal: vi.fn() }, session(), { endForAll: true });
    expect(ended.db).toMatchObject({ status: "deciding", done: [A, B] });

    const finished = memory({ swipes });
    await finishBatch({ store: finished.store, deal: vi.fn() }, session());
    expect(finished.db.done).toEqual([]);
  });
});

describe("finishBatch: failures and races", () => {
  it("writes nothing when the commit fails partway, and the retry finishes the batch", async () => {
    const { db, store } = memory({ swipes: [yes(A, "p1"), yes(B, "p1"), yes(A, "p2"), no(B, "p2")] });
    db.failCommits = 1;

    await expect(finishBatch({ store, deal: vi.fn() }, session(), { endForAll: true })).rejects.toThrow(
      "commit_batch_result failed partway",
    );

    // Still swiping on the same batch: no result, nobody marked done, nothing to clean up.
    expect(db).toMatchObject({ status: "swiping", batch: 1, result: null, done: [], commits: 0 });

    const retry = await finishBatch({ store, deal: vi.fn() }, session(), { endForAll: true });

    expect(retry).toMatchObject({ ok: true, step: "winner", status: "done" });
    expect(db).toMatchObject({ status: "done", done: [A, B], commits: 1 });
    expect(db.result).toMatchObject({ winner_place_id: "p1", runner_up_place_id: "p2" });
  });

  it("changes nothing when the next batch's Google call fails, and the retry deals it", async () => {
    const { db, store } = memory({ swipes: [no(A, "p1"), no(B, "p1")] });
    const deal = dealer(db);
    deal.mockRejectedValueOnce(new Error("Places timed out"));

    await expect(finishBatch({ store, deal }, session())).rejects.toThrow("Places timed out");

    expect(db).toMatchObject({ status: "swiping", batch: 1, result: null, commits: 0 });
    expect(db.claims).toHaveLength(0);

    // The retry is the same call on the same session: nothing to undo first.
    const retry = await finishBatch({ store, deal }, session());

    expect(retry).toMatchObject({ ok: true, step: "deal-more", status: "swiping" });
    expect(db).toMatchObject({ status: "swiping", batch: 2, commits: 1 });
  });

  it("treats a deal that lost the claim as a conflict, not as an exhausted area", async () => {
    const { db, store } = memory({ swipes: [] });
    const deal = vi.fn<Deal>(async () => ({ ok: false, code: "conflict" }));

    expect(await finishBatch({ store, deal }, session())).toEqual({ ok: false, code: "conflict" });
    expect(db.result).toBeNull();
    expect(db.claims).toHaveLength(0);
  });

  it("commits one result when two members finish at the same moment", async () => {
    const { db, store } = memory({ swipes: [yes(A, "p1"), no(B, "p1"), yes(B, "p2"), no(A, "p2")] });
    const deal = vi.fn<Deal>();

    const results = await Promise.all([
      finishBatch({ store, deal }, session()),
      finishBatch({ store, deal }, session()),
    ]);

    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, code: "conflict" }]);
    expect(db.claims).toEqual([1, 1]);
    expect(db.commits).toBe(1);
    expect(db).toMatchObject({ status: "deciding", result: { finalists: ["p1", "p2"] } });
  });

  it("deals one batch when two members finish at the same moment and nothing qualified", async () => {
    const { db, store } = memory({ swipes: [no(A, "p1"), no(B, "p1")] });
    const deal = dealer(db);

    const results = await Promise.all([
      finishBatch({ store, deal }, session()),
      finishBatch({ store, deal }, session()),
    ]);

    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, code: "conflict" }]);
    expect(db).toMatchObject({ status: "swiping", batch: 2, result: null, commits: 1 });
  });

  it("lets only one of the last member and the host's End picking land", async () => {
    const { db, store } = memory({ swipes: [yes(A, "p1"), yes(B, "p1")] });

    const results = await Promise.all([
      finishBatch({ store, deal: vi.fn() }, session()),
      finishBatch({ store, deal: vi.fn() }, session(), { endForAll: true }),
    ]);

    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(db).toMatchObject({ status: "done", commits: 1, result: { winner_place_id: "p1" } });
  });
});

describe("finishBatch: batches under 5 cards", () => {
  const small = () => session({ batch_size: 4 });

  it("deals the next batch instead of asking the host to confirm one finalist", async () => {
    const { db, store } = memory({ swipes: [yes(A, "p2"), no(B, "p2")] });
    const deal = dealer(db);

    const result = await finishBatch({ store, deal }, small());

    expect(result).toEqual({ ok: true, step: "deal-more", finalists: [], status: "swiping", exhausted: false });
    expect(deal).toHaveBeenCalledTimes(1);
    expect(db.result).toBeNull();
  });

  it("deals the next batch with two finalists, and stops for the host at three", async () => {
    const two = memory({ swipes: [yes(A, "p1"), no(B, "p1"), yes(B, "p2"), no(A, "p2")] });
    expect(await finishBatch({ store: two.store, deal: dealer(two.db) }, small())).toMatchObject({
      step: "deal-more",
      status: "swiping",
    });

    const three = memory({ swipes: [yes(A, "p1"), yes(B, "p2"), yes(A, "p3")] });
    const untouched = dealer(three.db);
    const result = await finishBatch({ store: three.store, deal: untouched }, small());
    expect(result).toMatchObject({ step: "host-choice", finalists: ["p1", "p2", "p3"], status: "deciding" });
    expect(untouched).not.toHaveBeenCalled();
  });

  it("still ends at once on a unanimous yes", async () => {
    const { db, store } = memory({ swipes: [yes(A, "p1"), yes(B, "p1")] });
    const deal = dealer(db);

    expect(await finishBatch({ store, deal }, small())).toMatchObject({ step: "winner", status: "done" });
    expect(deal).not.toHaveBeenCalled();
  });

  it("puts the finalists to the host when there is nothing left to deal", async () => {
    const { db, store } = memory({ swipes: [yes(A, "p2"), no(B, "p2")] });

    const result = await finishBatch({ store, deal: nothingLeft() }, small());

    expect(result).toMatchObject({ step: "confirm-one", finalists: ["p2"], status: "deciding", exhausted: false });
    expect(db.result).toMatchObject({ finalists: ["p2"] });
  });

  it("leaves batches of 5 or more alone", async () => {
    const { db, store } = memory({ swipes: [yes(A, "p2"), no(B, "p2")] });
    const deal = dealer(db);

    expect(await finishBatch({ store, deal }, session({ batch_size: 5 }))).toMatchObject({ step: "confirm-one" });
    expect(deal).not.toHaveBeenCalled();
  });
});

describe("doneSwiping", () => {
  /** The route's wiring: the store, a fresh read of the session, and the real finishBatch. */
  function deps(db: Memory, store: FinishStore, deal: Deal = vi.fn<Deal>()) {
    const finish = vi.fn((s: DealSession) => finishBatch({ store, deal }, s));
    return { store, loadSession: async () => session({ status: db.status, batch: db.batch }), finish };
  }
  const input = (userId: string, batch = 1) => ({ sessionId: SESSION, userId, batch });
  const split = [yes(A, "p1"), no(B, "p1"), yes(B, "p2"), no(A, "p2")];

  it("does nothing for a batch the session has already moved on from", async () => {
    const { db, store } = memory({ swipes: split });
    // Batch 2 was dealt while this member's request for batch 1 was on its way.
    db.batch = 2;
    const d = deps(db, store);

    expect(await doneSwiping(d, input(A, 1))).toEqual({ ok: true, stale: true });

    expect(db.done).toEqual([]);
    expect(d.finish).not.toHaveBeenCalled();
    expect(db).toMatchObject({ status: "swiping", batch: 2, result: null, commits: 0 });
  });

  it("does nothing once picking is over", async () => {
    const { db, store } = memory({ status: "deciding" });
    const d = deps(db, store);

    expect(await doneSwiping(d, input(A))).toEqual({ ok: true, stale: true });
    expect(db.done).toEqual([]);
    expect(d.finish).not.toHaveBeenCalled();
  });

  it("refuses someone who isn't in the session", async () => {
    const { db, store } = memory();
    expect(await doneSwiping(deps(db, store), input(STRANGER))).toEqual({ ok: false, code: "not_member" });
    expect(db.done).toEqual([]);
  });

  it("only marks the member while someone is still picking", async () => {
    const { db, store } = memory({ swipes: split });
    const d = deps(db, store);

    expect(await doneSwiping(d, input(A))).toEqual({ ok: true, stale: false, everyoneDone: false });

    expect(db.done).toEqual([A]);
    expect(d.finish).not.toHaveBeenCalled();
    expect(db.status).toBe("swiping");
  });

  it("tallies the batch when the last member finishes", async () => {
    const { db, store } = memory({ swipes: split });
    const d = deps(db, store);
    await doneSwiping(d, input(A));

    const result = await doneSwiping(d, input(B));

    expect(result).toMatchObject({
      ok: true,
      stale: false,
      everyoneDone: true,
      finished: { ok: true, step: "host-choice", status: "deciding" },
    });
    expect(db).toMatchObject({ status: "deciding", commits: 1, result: { finalists: ["p1", "p2"] } });
  });

  it("runs the tally again when the last member repeats the call after it failed", async () => {
    const { db, store } = memory({ swipes: split });
    const d = deps(db, store);
    await doneSwiping(d, input(A));
    db.failCommits = 1;

    await expect(doneSwiping(d, input(B))).rejects.toThrow("commit_batch_result failed partway");

    // B's flag landed, the tally did not: everyone is done and the batch is still open.
    expect(db).toMatchObject({ status: "swiping", batch: 1, result: null, done: [A, B] });

    // Already marked done, so this call flips nothing, and it still tallies.
    const retry = await doneSwiping(d, input(B));

    expect(retry).toMatchObject({ everyoneDone: true, finished: { ok: true, status: "deciding" } });
    expect(db).toMatchObject({ status: "deciding", commits: 1 });
  });

  it("lets a member who was already done restart a tally that never landed", async () => {
    const { db, store } = memory({ swipes: split });
    db.done = [A, B];
    const d = deps(db, store);

    expect(await doneSwiping(d, input(A))).toMatchObject({ everyoneDone: true, finished: { ok: true } });
    expect(db.status).toBe("deciding");
  });

  it("tallies once when two members finish at the same moment", async () => {
    const { db, store } = memory({ swipes: split });
    const d = deps(db, store);

    const results = await Promise.all([doneSwiping(d, input(A)), doneSwiping(d, input(B))]);

    // One of them was last, whichever order they landed in, so the tally ran.
    expect(results.some((r) => r.ok && !r.stale && r.everyoneDone)).toBe(true);
    expect(db.done.sort()).toEqual([A, B]);
    expect(db).toMatchObject({ status: "deciding", commits: 1, result: { finalists: ["p1", "p2"] } });
  });

  it("deals one batch when the last two finish together and nothing qualified", async () => {
    const { db, store } = memory({ swipes: [no(A, "p1"), no(B, "p1")] });
    const d = deps(db, store, dealer(db));

    await Promise.all([doneSwiping(d, input(A)), doneSwiping(d, input(B)), doneSwiping(d, input(B))]);

    // Batch 2, not 3: the repeat found the session already on the next batch.
    expect(db).toMatchObject({ status: "swiping", batch: 2, done: [], commits: 1 });
  });

  it("never tallies a different batch than the one the member was on", async () => {
    const { db, store } = memory({ swipes: split });
    db.done = [A];
    const d = deps(db, store);
    // The mark sees batch 1; by the time the session is read again batch 2 is out.
    d.loadSession = async () => session({ batch: 2 });

    const result = await doneSwiping(d, input(B));

    expect(result).toMatchObject({ everyoneDone: true, finished: { ok: false, code: "conflict" } });
    expect(d.finish).not.toHaveBeenCalled();
  });
});

describe("endSwiping", () => {
  const split = [yes(A, "p1"), no(B, "p1"), yes(B, "p2"), no(A, "p2")];

  it("ends the batch the host is on and marks everyone done with the result", async () => {
    const { db, store } = memory({ swipes: split });

    const result = await endSwiping({ store, deal: vi.fn() }, { session: session(), batch: 1 });

    expect(result).toMatchObject({ stale: false, finished: { step: "host-choice", status: "deciding" } });
    expect(db).toMatchObject({ status: "deciding", done: [A, B], commits: 1 });
  });

  it("does nothing for an old batch", async () => {
    const { db, store } = memory({ swipes: split });
    db.batch = 2;
    const deal = vi.fn<Deal>();

    // The host's phone still showed batch 1 when they tapped.
    expect(await endSwiping({ store, deal }, { session: session({ batch: 2 }), batch: 1 })).toEqual({ stale: true });

    expect(db).toMatchObject({ status: "swiping", batch: 2, result: null, done: [], commits: 0 });
    expect(db.claims).toHaveLength(0);
    expect(deal).not.toHaveBeenCalled();
  });

  it("does nothing once picking is over", async () => {
    const { db, store } = memory({ status: "deciding" });
    expect(await endSwiping({ store, deal: vi.fn() }, { session: session({ status: "deciding" }), batch: 1 })).toEqual({
      stale: true,
    });
    expect(db.claims).toHaveLength(0);
  });

  it("gives way when the last member's tally landed first", async () => {
    const { db, store } = memory({ swipes: split });
    // The host's request read the session while it was swiping; the commit finds it deciding.
    db.status = "deciding";

    expect(await endSwiping({ store, deal: vi.fn() }, { session: session(), batch: 1 })).toEqual({ stale: true });
    expect(db.result).toBeNull();
    expect(db.done).toEqual([]);
  });

  it("leaves the batch open when the tally fails, so the host can end it again", async () => {
    const { db, store } = memory({ swipes: split });
    db.failCommits = 1;

    await expect(endSwiping({ store, deal: vi.fn() }, { session: session(), batch: 1 })).rejects.toThrow();
    expect(db).toMatchObject({ status: "swiping", done: [], result: null });

    expect(await endSwiping({ store, deal: vi.fn() }, { session: session(), batch: 1 })).toMatchObject({ stale: false });
    expect(db).toMatchObject({ status: "deciding", done: [A, B] });
  });
});
