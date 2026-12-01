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

/** The database side of finishing a batch, small enough to fake in memory (lib/supabase/finish-store.ts is real). */
export type FinishStore = {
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
