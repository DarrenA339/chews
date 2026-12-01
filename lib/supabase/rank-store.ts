import "server-only";
import type { RankStore } from "@/lib/finish-ranking";
import { readRestaurantData } from "@/lib/restaurants";
import { supabaseAdmin } from "./admin";
import { nullable } from "./rpc";

/** The RankStore over the secret-key client. */
export function adminRankStore(admin = supabaseAdmin()): RankStore {
  return {
    async listMemberIds(sessionId) {
      const { data, error } = await admin.from("members").select("user_id").eq("session_id", sessionId);
      if (error) throw error;
      return data.map((row) => row.user_id);
    },

    async listDealtPlaces(sessionId) {
      const { data, error } = await admin
        .from("restaurants")
        .select("place_id, data")
        .eq("session_id", sessionId)
        .not("batch", "is", null)
        .order("batch", { ascending: true })
        .order("created_at", { ascending: true });
      if (error) throw error;
      return data.map((row) => ({ placeId: row.place_id, rating: readRestaurantData(row.data)?.rating ?? null }));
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

    async listBallots(sessionId) {
      const { data, error } = await admin.from("ballots").select("payload").eq("session_id", sessionId);
      if (error) throw error;
      return data.map((row) => row.payload);
    },

    async getFinalists(sessionId) {
      const { data, error } = await admin.from("results").select("finalists").eq("session_id", sessionId).maybeSingle();
      if (error) throw error;
      return data?.finalists ?? null;
    },

    async commitRanking(row) {
      const { data, error } = await admin.rpc("commit_ranking", {
        p_session_id: row.session_id,
        p_finalists: row.finalists,
        p_scores: row.scores,
        p_winner: nullable(row.winner_place_id),
        p_runner_up: nullable(row.runner_up_place_id),
      });
      if (error) throw error;
      return data;
    },
  };
}
