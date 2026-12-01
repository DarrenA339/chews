import "server-only";
import type { FinishStore } from "@/lib/finish-batch";
import { supabaseAdmin } from "./admin";
import { nullable } from "./rpc";

/** The FinishStore over the secret-key client. */
export function adminFinishStore(admin = supabaseAdmin()): FinishStore {
  return {
    async listMemberIds(sessionId) {
      const { data, error } = await admin.from("members").select("user_id").eq("session_id", sessionId);
      if (error) throw error;
      return data.map((row) => row.user_id);
    },

    async listDealtPlaceIds(sessionId) {
      const { data, error } = await admin
        .from("restaurants")
        .select("place_id")
        .eq("session_id", sessionId)
        .not("batch", "is", null)
        .order("batch", { ascending: true })
        .order("created_at", { ascending: true });
      if (error) throw error;
      return data.map((row) => row.place_id);
    },

    async listSwipes(sessionId) {
      const { data, error } = await admin
        .from("swipes")
        .select("user_id, place_id, value, created_at")
        .eq("session_id", sessionId)
        .order("created_at", { ascending: true });
      if (error) throw error;
      return data.map((row) => ({ userId: row.user_id, placeId: row.place_id, value: row.value }));
    },

    async markDone(sessionId, userId, batch) {
      const { data, error } = await admin
        .rpc("mark_done_swiping", { p_session_id: sessionId, p_user_id: userId, p_batch: batch })
        .single();
      if (error) throw error;
      return { member: data.is_member, current: data.is_current, remaining: data.remaining };
    },

    async commitResult(sessionId, batch, commit) {
      const { data, error } = await admin.rpc("commit_batch_result", {
        p_session_id: sessionId,
        p_batch: batch,
        p_status: commit.status,
        p_finalists: commit.result.finalists,
        p_winner: nullable(commit.result.winner_place_id),
        p_runner_up: nullable(commit.result.runner_up_place_id),
        p_end_for_all: commit.endForAll,
      });
      if (error) throw error;
      return data;
    },

    async goWithIt(sessionId, batch, winner) {
      const { data, error } = await admin.rpc("commit_go_with_it", {
        p_session_id: sessionId,
        p_batch: batch,
        p_winner: winner,
      });
      if (error) throw error;
      return data;
    },
  };
}

// ---------------------------------------------------------------------------
// Wiring for the routes
// ---------------------------------------------------------------------------

import { dealBatch, type DealSession } from "@/lib/deal";
import { finishBatch, type FinishDeps, type FinishResult } from "@/lib/finish-batch";
import type { CallLog } from "@/lib/places/calls";
import { googlePlaces } from "@/lib/places/google";
import type { LatLng } from "@/lib/restaurants";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/database.types";
import { adminDealStore } from "./deal-store";
import { viewerLocation } from "./visitor";

/**
 * What finishing a batch needs, for real: the admin stores, and Google
 * (counted in `calls`) if the next batch has to be dealt, straight from
 * swiping.
 */
export function finishDeps(admin: SupabaseClient<Database>, calls: CallLog, hostLocation: LatLng | null): FinishDeps {
  return {
    store: adminFinishStore(admin),
    deal: (next) =>
      dealBatch({ store: adminDealStore(admin), places: googlePlaces(calls) }, { session: next, hostLocation, from: "swiping" }),
  };
}

/** Finishes a batch for real, looking up the host's location for the deal's fallback center. */
export async function finishWithGoogle(
  admin: SupabaseClient<Database>,
  calls: CallLog,
  session: DealSession & { host_id: string },
): Promise<FinishResult> {
  const hostLocation = await viewerLocation(admin, session.id, session.host_id);
  return finishBatch(finishDeps(admin, calls, hostLocation), session);
}
