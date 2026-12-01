import type { Json, Tables } from "@/lib/database.types";
import type { DealResult, DealSession } from "@/lib/deal";
import { nextStep, tally, type NextStep, type Swipe } from "@/lib/voting";

export type SessionStatus = Tables<"sessions">["status"];

export type ResultRow = {
  session_id: string;
  finalists: string[];
  scores: Json;
  winner_place_id: string | null;
  runner_up_place_id: string | null;
};

/** What a finished batch commits: where the session goes and the result row that goes with it. */
export type BatchCommit = {
  status: Extract<SessionStatus, "deciding" | "ranking" | "done">;
  result: ResultRow;
  /** The host ended picking: everyone is marked done with the batch. */
  endForAll: boolean;
};

/** What marking a member done found. */
export type DoneMark = {
  /** False: not in this session. Nothing was written. */
  member: boolean;
  /** False: the session is not swiping on the batch the caller named. Nothing was written. */
  current: boolean;
  /** Members still picking after this call. */
  remaining: number;
};

/** The database side of finishing a batch, small enough to fake in memory (lib/supabase/finish-store.ts is real). */
export type FinishStore = {
  /**
   * Marks a member done with `batch`, only while the session is swiping on
   * exactly that batch (the mark_done_swiping SQL function, which holds the
   * session row so a deal can't slip between the check and the flip, and so
   * two members finishing together are counted one after the other).
   */
  markDone(sessionId: string, userId: string, batch: number): Promise<DoneMark>;
  listMemberIds(sessionId: string): Promise<string[]>;
  /** Every dealt place so far, in dealt order. */
  listDealtPlaceIds(sessionId: string): Promise<string[]>;
  listSwipes(sessionId: string): Promise<Swipe[]>;
  /**
   * swiping → deciding, ranking or done with the result row, in one
   * transaction (the commit_batch_result SQL function), only while the
   * session is still swiping on this batch. False when someone else got
   * there first; a throw means nothing was written.
   */
  commitResult(sessionId: string, batch: number, commit: BatchCommit): Promise<boolean>;
  /**
   * deciding → done with the single finalist as the winner, in one
   * transaction (the commit_go_with_it SQL function). False when the session
   * had moved on; throws, changing nothing, if `winner` is not the only finalist.
   */
  goWithIt(sessionId: string, batch: number, winner: string): Promise<boolean>;
};

export type FinishDeps = {
  store: FinishStore;
  /** Deals the next batch straight from swiping (lib/deal.ts dealBatch, or a fake). */
  deal: (session: DealSession) => Promise<DealResult>;
};

export type FinishOptions = {
  /** The host's "End picking for everyone": members who hadn't finished are marked done with the result. */
  endForAll?: boolean;
};

export type FinishResult =
  | { ok: true; step: NextStep["kind"]; finalists: string[]; status: SessionStatus; exhausted: boolean }
  | { ok: false; code: "not_swiping" | "conflict" };

/** Batches under this many cards keep dealing until there are at least SMALL_BATCH_MIN_FINALISTS finalists. */
export const SMALL_BATCH = 5;
export const SMALL_BATCH_MIN_FINALISTS = 3;

/**
 * Everyone finished a batch (docs/SPEC.md "Voting design" and "Session
 * lifecycle"). Tallies every dealt card so far first, writing nothing, then
 * makes exactly one commit for the next step:
 *
 *   - winner: one unanimous yes; the result is written and the session is done;
 *   - final-round: several unanimous yeses; they are the finalists, and ranking starts;
 *   - host-choice / confirm-one: the finalists are stored and the host decides in deciding;
 *   - deal-more: nothing qualified; the next batch is dealt straight from
 *     swiping (the session never passes through deciding). If the area is
 *     out of places the session goes to deciding with no finalists, which
 *     the screen shows as the "Nothing matches" edge state.
 *
 * Either commit (the result, or the deal) is conditional on the session
 * still swiping on this batch, so the last member to finish and the host
 * ending picking can't both land: the loser gets a conflict and has written
 * nothing. And because nothing is written before that commit, a failed
 * Google call, a failed write or a crash leaves the session swiping on the
 * same batch, where the retry starts clean.
 *
 * Small batches (docs/SPEC.md "Small batches"): with fewer than 5 cards a
 * batch, one or two finalists is too thin a choice to put to the host, so
 * the next batch is dealt instead, as long as there is one to deal. A
 * unanimous yes still wins at once. This is a rule about dealing, so it
 * lives here with the done-swiping and end-swiping routes' orchestration,
 * not in lib/voting.ts.
 */

export async function finishBatch(
  deps: FinishDeps,
  session: DealSession,
  options: FinishOptions = {},
): Promise<FinishResult> {
  const { store, deal } = deps;
  if (session.status !== "swiping") return { ok: false, code: "not_swiping" };

  const [memberIds, placeIds, swipes] = await Promise.all([
    store.listMemberIds(session.id),
    store.listDealtPlaceIds(session.id),
    store.listSwipes(session.id),
  ]);
  const t = tally(memberIds, placeIds, swipes);
  const step = nextStep(t);

  const thin =
    step.kind === "confirm-one" ||
    (step.kind === "host-choice" && step.finalists.length < SMALL_BATCH_MIN_FINALISTS);
  if (step.kind === "deal-more" || (session.batch_size < SMALL_BATCH && thin)) {
    const dealt = await deal(session);
    if (dealt.ok) return { ok: true, step: "deal-more", finalists: [], status: "swiping", exhausted: false };
    // Someone else finished this batch first. Only "nothing to deal" falls
    // through: out of places, so the host decides with what there is.
    if (dealt.code !== "nothing_to_deal") return { ok: false, code: "conflict" };
  }

  let status: BatchCommit["status"];
  let finalists: string[];
  let winner: string | null = null;
  let runnerUp: string | null = null;
  switch (step.kind) {
    case "winner":
      status = "done";
      finalists = [step.placeId];
      winner = step.placeId;
      // The runner-up is the best of the rest by yeses, if anything else qualified.
      runnerUp = t.finalists.find((p) => p !== step.placeId) ?? null;
      break;
    case "final-round":
      status = "ranking";
      finalists = step.finalists;
      break;
    case "host-choice":
      status = "deciding";
      finalists = step.finalists;
      break;
    case "confirm-one":
      status = "deciding";
      finalists = [step.placeId];
      break;
    case "deal-more":
      // Out of places: deciding with nothing to choose from.
      status = "deciding";
      finalists = [];
      break;
  }

  const won = await store.commitResult(session.id, session.batch, {
    status,
    result: {
      session_id: session.id,
      finalists,
      scores: {},
      winner_place_id: winner,
      runner_up_place_id: runnerUp,
    },
    endForAll: options.endForAll ?? false,
  });
  if (!won) return { ok: false, code: "conflict" };
  return { ok: true, step: step.kind, finalists, status, exhausted: step.kind === "deal-more" };
}

// ---------------------------------------------------------------------------
// The two ways a batch ends: the last member finishes, or the host ends it
// ---------------------------------------------------------------------------

export type DoneDeps<S extends DealSession = DealSession> = {
  store: Pick<FinishStore, "markDone">;
  /** The session as it is now, read after the member was marked; null if it is gone. */
  loadSession: () => Promise<S | null>;
  /** Tallies the batch (finishBatch over the real stores, or a fake). */
  finish: (session: S) => Promise<FinishResult>;
};

export type DoneInput = {
  sessionId: string;
  userId: string;
  /** The batch the member's phone was showing when it finished. */
  batch: number;
};

export type DoneResult =
  | { ok: false; code: "not_member" }
  /** The session is not swiping on that batch (any more): nothing was done. */
  | { ok: true; stale: true }
  | { ok: true; stale: false; everyoneDone: false }
  | { ok: true; stale: false; everyoneDone: true; finished: FinishResult };

/**
 * A member finished their deck (the done-swiping route). The phone says
 * which batch it was on, and a call for any other batch does nothing: a
 * request that arrives after the next batch was dealt must not mark the
 * member done with cards they have not seen.
 *
 * Once nobody is left, the batch is tallied, whether or not this call was
 * the one that flipped the flag. So when a tally fails, the same member
 * repeating the call runs it again instead of finding themselves "already
 * done" with nothing left to trigger it.
 */
export async function doneSwiping<S extends DealSession>(deps: DoneDeps<S>, input: DoneInput): Promise<DoneResult> {
  const mark = await deps.store.markDone(input.sessionId, input.userId, input.batch);
  if (!mark.member) return { ok: false, code: "not_member" };
  if (!mark.current) return { ok: true, stale: true };
  if (mark.remaining > 0) return { ok: true, stale: false, everyoneDone: false };

  const session = await deps.loadSession();
  // Finished by someone else between the mark and this read. Never tally a
  // batch other than the one this member was on.
  if (!session || session.status !== "swiping" || session.batch !== input.batch) {
    return { ok: true, stale: false, everyoneDone: true, finished: { ok: false, code: "conflict" } };
  }
  return { ok: true, stale: false, everyoneDone: true, finished: await deps.finish(session) };
}

export type EndResult = { stale: true } | { stale: false; finished: Extract<FinishResult, { ok: true }> };

/**
 * The host ends picking for everyone (the end-swiping route), for the batch
 * their phone was showing. If the session has moved on from that batch,
 * whether by this tap's twin or by the last member finishing, nothing is
 * done: ending batch N must never cut batch N + 1 short.
 */
export async function endSwiping(deps: FinishDeps, input: { session: DealSession; batch: number }): Promise<EndResult> {
  const { session, batch } = input;
  if (session.status !== "swiping" || session.batch !== batch) return { stale: true };
  const finished = await finishBatch(deps, session, { endForAll: true });
  return finished.ok ? { stale: false, finished } : { stale: true };
}
