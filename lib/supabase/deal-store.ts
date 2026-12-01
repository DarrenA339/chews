import "server-only";
import type { DealStore } from "@/lib/deal";
import { supabaseAdmin } from "./admin";
import { nullable } from "./rpc";

/** The DealStore over the secret-key client. */
export function adminDealStore(admin = supabaseAdmin()): DealStore {
  return {
    async listAdds(sessionId) {
      const { data, error } = await admin
        .from("adds")
        .select("user_id, place_id, created_at")
        .eq("session_id", sessionId)
        .order("created_at", { ascending: true });
      if (error) throw error;
      return data;
    },

    async listRestaurants(sessionId) {
      const { data, error } = await admin
        .from("restaurants")
        .select("place_id, source, batch")
        .eq("session_id", sessionId);
      if (error) throw error;
      return data;
    },

    async listMemberIds(sessionId) {
      const { data, error } = await admin.from("members").select("user_id").eq("session_id", sessionId);
      if (error) throw error;
      return data.map((row) => row.user_id);
    },

    async listPool(sessionId) {
      const { data, error } = await admin
        .from("restaurants")
        .select("place_id, data")
        .eq("session_id", sessionId)
        .eq("source", "suggested")
        .is("batch", null)
        .order("created_at", { ascending: true })
        .order("place_id", { ascending: true });
      if (error) throw error;
      return data;
    },

    async commitDeal(sessionId, expect, commit) {
      const { data, error } = await admin.rpc("commit_deal", {
        p_session_id: sessionId,
        p_from: expect.status,
        p_batch: expect.batch,
        p_search_body: commit.searchBody,
        p_page_token: nullable(commit.pageToken),
        p_filters: commit.filters,
        p_fresh: commit.fresh,
        p_pool: commit.pool,
        p_adds: commit.adds,
        p_yes: commit.yes,
        p_idle: commit.idle,
      });
      if (error) throw error;
      return data;
    },

    async saveFilters(sessionId, expect, filters) {
      const { data, error } = await admin
        .from("sessions")
        .update({ filters, search_body: null, page_token: null })
        .eq("id", sessionId)
        .eq("status", expect.status)
        .eq("batch", expect.batch)
        .select("id");
      if (error) throw error;
      return data.length > 0;
    },
  };
}
