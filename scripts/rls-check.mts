/**
 * Proves the row-level security and grants from docs/SPEC.md ("Tables") with
 * three anonymous users:
 *
 *   - joining goes through join_session: it hands back only the session id
 *     and status, assigns a person color nobody else has, refuses wrong codes,
 *     blank names, and ended sessions, and members can't insert rows directly.
 *   - swipes: each writes their own, and neither can read, write, or change the
 *     other's (tallies stay hidden by the database).
 *   - adds and ballots: each reads only their own rows, and neither can write
 *     them at all (they are server-written).
 *   - vetoes: the trigger on swipes rejects a third veto per member per session,
 *     via insert or update, and refunds a veto that is changed back.
 *   - ready, batch size and mix: a member sets only their own ready flag,
 *     which resets when the session leaves the lobby, and nobody changes
 *     batch_size or deck_mix from a client.
 *   - the `anon` role has no table access, and server-owned columns can't be
 *     written from a client.
 *   - the transition commit functions (commit_deal and the rest) and
 *     mark_done_swiping: no member and no anonymous caller can execute them,
 *     and with the secret key a stale claim writes nothing, a commit that
 *     fails partway rolls back whole, a done call for an old batch does
 *     nothing, and two members finishing at once are counted in turn.
 *
 *   npm run rls:check
 *   (= node --env-file=.env.local scripts/rls-check.mts)
 *
 * Needs "Allow anonymous sign-ins" enabled on the Supabase project. Creates
 * three throwaway auth users and two sessions, and deletes them all at the end.
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/database.types";

type Client = SupabaseClient<Database>;

const url = requireEnv("NEXT_PUBLIC_SUPABASE_URL");
const publishableKey = requireEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY");
const secretKey = requireEnv("SUPABASE_SECRET_KEY");

// Dealt suggestions (batch 1) ...
const PLACE_1 = "rls-check-place-1";
const PLACE_2 = "rls-check-place-2";
const PLACE_3 = "rls-check-place-3";
const PLACE_4 = "rls-check-place-4";
// ... and two member adds still waiting in the lobby (no batch yet).
const ADD_A = "rls-check-add-a";
const ADD_B = "rls-check-add-b";

const PERMISSION_DENIED = "42501";
const CHECK_VIOLATION = "23514"; // what the veto trigger and the ballot shape check raise
const FOREIGN_KEY_VIOLATION = "23503";

/** A null argument for a SQL function: the generated Args types have no nulls, the functions take them. */
const NONE = null as unknown as string;

let failures = 0;

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(
      `Missing ${name}. Run with: node --env-file=.env.local scripts/rls-check.mts`,
    );
    process.exit(1);
  }
  return value;
}

if (/\/rest\/v1\/?$/.test(url)) {
  console.error(
    `NEXT_PUBLIC_SUPABASE_URL must be the project base URL (https://<ref>.supabase.co), not ${url}`,
  );
  process.exit(1);
}

function makeClient(key: string): Client {
  return createClient<Database>(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}`);
  if (!ok) {
    failures += 1;
    if (detail !== undefined) console.log("        ", detail);
  }
}

function fatal(step: string, error: unknown): never {
  console.error(`Setup failed at "${step}":`, error);
  process.exit(1);
}

async function signInAnonymously(label: string) {
  const client = makeClient(publishableKey);
  const { data, error } = await client.auth.signInAnonymously();
  if (error || !data.user || !data.session) {
    console.error(
      `Anonymous sign-in failed for user ${label}: ${error?.message ?? "no user returned"}.`,
      'Is "Allow anonymous sign-ins" on under Authentication > Sign In / Providers?',
    );
    process.exit(1);
  }
  return { client, id: data.user.id, accessToken: data.session.access_token };
}

function randomCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i += 1) {
    code += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return code;
}

async function vetoesLeft(client: Client, sessionId: string, userId: string) {
  const { data, error } = await client
    .from("members")
    .select("vetoes_left")
    .eq("session_id", sessionId)
    .eq("user_id", userId)
    .single();
  return error ? error : data.vetoes_left;
}

async function main() {
  const admin = makeClient(secretKey);
  const anonRole = makeClient(publishableKey); // never signs in: Postgres role `anon`

  console.log("Supabase RLS check");
  console.log(`  project: ${url}\n`);

  console.log("anon role (publishable key, no sign-in)");
  for (const table of ["sessions", "swipes", "adds", "ballots"] as const) {
    const { error } = await anonRole.from(table).select("*").limit(1);
    check(
      `cannot read ${table} at all (permission denied)`,
      error?.code === PERMISSION_DENIED,
      error ?? "no error",
    );
  }

  console.log("\nanonymous sign-in");
  const a = await signInAnonymously("A");
  const b = await signInAnonymously("B");
  const c = await signInAnonymously("C");
  check(
    "three distinct anonymous users signed in",
    new Set([a.id, b.id, c.id]).size === 3,
  );

  let sessionId: string | undefined;
  let scratchId: string | undefined;

  try {
    // --- Setup with the secret key (what the server routes do) ---------------
    const { data: session, error: sessionError } = await admin
      .from("sessions")
      .insert({
        code: randomCode(),
        host_id: a.id,
        name: "RLS check dinner",
        status: "swiping",
        batch: 1,
      })
      .select("id, code, deck_mix, batch_size, voting_method")
      .single();
    if (sessionError) fatal("create session", sessionError);
    sessionId = session.id;
    const code = session.code;
    check(
      "a new session defaults to mostly adds, batches of 10 and Borda",
      session.deck_mix === "mostly_adds" && session.batch_size === 10 && session.voting_method === "borda",
      session,
    );

    const { error: restaurantsError } = await admin.from("restaurants").insert([
      { session_id: sessionId, place_id: PLACE_1, source: "suggested", batch: 1, data: { name: "Place One" } },
      { session_id: sessionId, place_id: PLACE_2, source: "suggested", batch: 1, data: { name: "Place Two" } },
      { session_id: sessionId, place_id: PLACE_3, source: "suggested", batch: 1, data: { name: "Place Three" } },
      { session_id: sessionId, place_id: PLACE_4, source: "suggested", batch: 1, data: { name: "Place Four" } },
      { session_id: sessionId, place_id: ADD_A, source: "member", batch: null, data: { name: "A's add" } },
      { session_id: sessionId, place_id: ADD_B, source: "member", batch: null, data: { name: "B's add" } },
    ]);
    if (restaurantsError) fatal("create restaurants", restaurantsError);

    // --- sessions ------------------------------------------------------------
    console.log("\nsessions");
    {
      const { data } = await a.client.from("sessions").select("id").eq("id", sessionId);
      check("host A can read the session before joining", data?.length === 1, data);
    }
    {
      const { data } = await b.client.from("sessions").select("id").eq("id", sessionId);
      check("non-member B cannot see the session", data?.length === 0, data);
    }
    {
      const { error } = await a.client
        .from("sessions")
        .update({ status: "done" })
        .eq("id", sessionId);
      check(
        "host A cannot update the session (no grant)",
        error?.code === PERMISSION_DENIED,
        error ?? "no error",
      );
    }
    {
      const { error } = await a.client
        .from("sessions")
        .update({ voting_method: "plurality" })
        .eq("id", sessionId);
      check(
        "host A cannot change voting_method directly (goes through PATCH)",
        error?.code === PERMISSION_DENIED,
        error ?? "no error",
      );
    }
    {
      const { error } = await a.client.from("sessions").update({ batch_size: 20 }).eq("id", sessionId);
      check(
        "host A cannot change batch_size directly (goes through PATCH)",
        error?.code === PERMISSION_DENIED,
        error ?? "no error",
      );
    }
    {
      const { error } = await a.client.from("sessions").update({ deck_mix: "adds_only" }).eq("id", sessionId);
      check(
        "host A cannot change deck_mix directly (goes through PATCH)",
        error?.code === PERMISSION_DENIED,
        error ?? "no error",
      );
    }
    {
      const { error } = await admin.from("sessions").update({ batch_size: 21 }).eq("id", sessionId);
      check(
        "batch_size above 20 is rejected even for the server (check constraint)",
        error?.code === CHECK_VIOLATION,
        error ?? "no error",
      );
    }

    // --- joining -------------------------------------------------------------
    console.log("\njoining (through join_session)");
    {
      const { error } = await anonRole.rpc("join_session", {
        p_code: code,
        p_display_name: "Anon",
      });
      check(
        "anon role cannot call join_session (permission denied)",
        error?.code === PERMISSION_DENIED,
        error ?? "no error",
      );
    }
    {
      const { error } = await b.client
        .from("members")
        .insert({ session_id: sessionId, user_id: b.id, display_name: "B", color: 2 });
      check(
        "B cannot insert a member row directly (no grant)",
        error?.code === PERMISSION_DENIED,
        error ?? "no error",
      );
    }
    {
      const { data, error } = await a.client
        .rpc("join_session", {
          p_code: code,
          p_display_name: "A",
          p_lat: 42.3736123,
          p_lng: -71.1097456,
        })
        .single();
      check(
        "host A joins and gets back only the session id and status",
        !error &&
          data?.id === sessionId &&
          data.status === "swiping" &&
          Object.keys(data).length === 2,
        error ?? data,
      );
      const { data: me } = await a.client
        .from("members")
        .select("color, lat, vetoes_left")
        .eq("session_id", sessionId)
        .eq("user_id", a.id)
        .single();
      check(
        "A got color 1 (lowest free), a rounded location, and 2 vetoes",
        me?.color === 1 && me.lat === 42.374 && me.vetoes_left === 2,
        me,
      );
    }
    {
      const { data, error } = await b.client
        .rpc("join_session", {
          p_code: code.toLowerCase(),
          p_display_name: "B",
          p_color: 1,
        })
        .single();
      check(
        "B joins with a lowercase code while asking for A's color",
        !error && data?.id === sessionId,
        error ?? data,
      );
      const { data: me } = await b.client
        .from("members")
        .select("color")
        .eq("session_id", sessionId)
        .eq("user_id", b.id)
        .single();
      check("B got color 2 instead (colors are unique per session)", me?.color === 2, me);
    }
    {
      const { data, error } = await b.client
        .rpc("join_session", { p_code: code, p_display_name: "B again", p_color: 5 })
        .single();
      const { data: rows } = await admin
        .from("members")
        .select("user_id")
        .eq("session_id", sessionId);
      check(
        "joining twice is harmless (same session, still 2 members)",
        !error && data?.id === sessionId && rows?.length === 2,
        error ?? rows,
      );
    }
    {
      const { error } = await c.client
        .rpc("join_session", { p_code: "ZZZZZZ", p_display_name: "C" })
        .single();
      check(
        "a wrong code is refused with session_not_found",
        error?.message === "session_not_found",
        error ?? "no error",
      );
    }
    {
      const { error } = await c.client
        .rpc("join_session", { p_code: code, p_display_name: "   " })
        .single();
      check(
        "a blank name is refused with display_name_invalid",
        error?.message === "display_name_invalid",
        error ?? "no error",
      );
    }

    // --- members -------------------------------------------------------------
    console.log("\nmembers");
    {
      const { data } = await b.client.from("sessions").select("id").eq("id", sessionId);
      check("B can read the session once a member", data?.length === 1, data);
    }
    {
      const { data } = await a.client
        .from("members")
        .select("user_id")
        .eq("session_id", sessionId);
      check("A sees both members of the session", data?.length === 2, data);
    }
    {
      const { data, error } = await b.client
        .from("members")
        .update({ display_name: "B (renamed)" })
        .eq("session_id", sessionId)
        .eq("user_id", b.id)
        .select("display_name");
      check(
        "B can update their own display_name",
        !error && data?.[0]?.display_name === "B (renamed)",
        error ?? data,
      );
    }
    {
      const { error } = await b.client
        .from("members")
        .update({ vetoes_left: 99 })
        .eq("session_id", sessionId)
        .eq("user_id", b.id);
      check(
        "B cannot update their own vetoes_left (column privilege)",
        error?.code === PERMISSION_DENIED,
        error ?? "no error",
      );
    }
    {
      const { error } = await b.client
        .from("members")
        .update({ color: 1 })
        .eq("session_id", sessionId)
        .eq("user_id", b.id);
      check(
        "B cannot change their color directly (column privilege)",
        error?.code === PERMISSION_DENIED,
        error ?? "no error",
      );
    }
    {
      const { error } = await b.client
        .from("members")
        .update({ done_swiping: true })
        .eq("session_id", sessionId)
        .eq("user_id", b.id);
      check(
        "B cannot mark themselves done_swiping (column privilege)",
        error?.code === PERMISSION_DENIED,
        error ?? "no error",
      );
    }
    {
      const { data, error } = await b.client
        .from("members")
        .update({ display_name: "Hijacked" })
        .eq("session_id", sessionId)
        .eq("user_id", a.id)
        .select("display_name");
      check("B updating A's row changes nothing", !error && data?.length === 0, error ?? data);
    }

    // --- ready ---------------------------------------------------------------
    console.log("\nready (the lobby's \"I'm done adding\")");
    {
      // Back to the lobby for a moment: ready is a lobby flag, reset at Start.
      const { error: lobbyError } = await admin.from("sessions").update({ status: "lobby" }).eq("id", sessionId);
      if (lobbyError) fatal("back to lobby", lobbyError);

      const { data, error } = await b.client
        .from("members")
        .update({ ready: true })
        .eq("session_id", sessionId)
        .eq("user_id", b.id)
        .select("ready");
      check("B can set their own ready flag", !error && data?.[0]?.ready === true, error ?? data);

      const { data: other, error: otherError } = await b.client
        .from("members")
        .update({ ready: true })
        .eq("session_id", sessionId)
        .eq("user_id", a.id)
        .select("ready");
      check("B cannot set A's ready flag", !otherError && other?.length === 0, otherError ?? other);

      const { data: seen } = await a.client
        .from("members")
        .select("user_id, ready")
        .eq("session_id", sessionId)
        .order("joined_at", { ascending: true });
      check(
        "A sees B ready and themselves not",
        seen?.length === 2 &&
          seen.find((m) => m.user_id === b.id)?.ready === true &&
          seen.find((m) => m.user_id === a.id)?.ready === false,
        seen,
      );

      const { error: batchError } = await b.client.from("sessions").update({ batch_size: 5 }).eq("id", sessionId);
      const { error: mixError } = await b.client.from("sessions").update({ deck_mix: "half" }).eq("id", sessionId);
      check(
        "member B cannot change batch_size or deck_mix",
        batchError?.code === PERMISSION_DENIED && mixError?.code === PERMISSION_DENIED,
        batchError ?? mixError ?? "no error",
      );

      const { error: startError } = await admin.from("sessions").update({ status: "swiping" }).eq("id", sessionId);
      if (startError) fatal("start again", startError);
      const { data: after } = await a.client.from("members").select("ready").eq("session_id", sessionId);
      check(
        "leaving the lobby resets everyone's ready flag",
        after?.length === 2 && after.every((m) => m.ready === false),
        after,
      );
    }

    // --- swipes --------------------------------------------------------------
    console.log("\nswipes");
    {
      const { error } = await a.client
        .from("swipes")
        .insert({ session_id: sessionId, user_id: a.id, place_id: PLACE_1, value: "yes" });
      check("A can insert their own swipe", !error, error);
    }
    {
      const { error } = await b.client
        .from("swipes")
        .insert({ session_id: sessionId, user_id: b.id, place_id: PLACE_1, value: "no" });
      check("B can insert their own swipe", !error, error);
    }
    {
      const { data } = await a.client
        .from("swipes")
        .select("user_id, value")
        .eq("session_id", sessionId);
      check(
        "A reads exactly one swipe, and it is their own",
        data?.length === 1 && data[0]?.user_id === a.id,
        data,
      );
    }
    {
      const { data } = await b.client
        .from("swipes")
        .select("user_id, value")
        .eq("session_id", sessionId);
      check(
        "B reads exactly one swipe, and it is their own",
        data?.length === 1 && data[0]?.user_id === b.id,
        data,
      );
    }
    {
      const { data } = await a.client
        .from("swipes")
        .select("value")
        .eq("session_id", sessionId)
        .eq("user_id", b.id);
      check("A asking for B's swipes by user_id gets nothing", data?.length === 0, data);
    }
    {
      const { error } = await a.client
        .from("swipes")
        .insert({ session_id: sessionId, user_id: b.id, place_id: PLACE_2, value: "veto" });
      check(
        "A cannot insert a swipe as B (RLS violation)",
        error?.code === PERMISSION_DENIED,
        error ?? "no error",
      );
    }
    {
      const { data, error } = await a.client
        .from("swipes")
        .update({ value: "veto" })
        .eq("session_id", sessionId)
        .eq("user_id", b.id)
        .select("value");
      check("A updating B's swipe changes nothing", !error && data?.length === 0, error ?? data);
      const { data: truth } = await admin
        .from("swipes")
        .select("value")
        .eq("session_id", sessionId)
        .eq("user_id", b.id)
        .single();
      check("B's swipe is still 'no' (checked with the secret key)", truth?.value === "no", truth);
    }
    {
      const { data, error } = await a.client
        .from("swipes")
        .update({ value: "no" })
        .eq("session_id", sessionId)
        .eq("user_id", a.id)
        .eq("place_id", PLACE_1)
        .select("value");
      check(
        "A can change their own swipe",
        !error && data?.[0]?.value === "no",
        error ?? data,
      );
    }
    {
      const { data } = await admin
        .from("swipes")
        .select("user_id")
        .eq("session_id", sessionId);
      check("the secret key sees both swipes (server tally path)", data?.length === 2, data);
    }

    // --- vetoes: the trigger on swipes --------------------------------------
    console.log("\nvetoes (trigger on swipes)");
    {
      check("B starts with 2 vetoes", (await vetoesLeft(b.client, sessionId, b.id)) === 2);
    }
    {
      const { error } = await b.client
        .from("swipes")
        .insert({ session_id: sessionId, user_id: b.id, place_id: PLACE_2, value: "veto" });
      check("B's first veto is accepted", !error, error);
      const { error: error2 } = await b.client
        .from("swipes")
        .insert({ session_id: sessionId, user_id: b.id, place_id: PLACE_3, value: "veto" });
      check("B's second veto is accepted", !error2, error2);
      const left = await vetoesLeft(b.client, sessionId, b.id);
      check("B now has 0 vetoes left (trigger decremented vetoes_left)", left === 0, left);
    }
    {
      const { error } = await b.client
        .from("swipes")
        .insert({ session_id: sessionId, user_id: b.id, place_id: PLACE_4, value: "veto" });
      check(
        "B's third veto (insert) is rejected by the trigger",
        error?.code === CHECK_VIOLATION && /veto/i.test(error.message),
        error ?? "no error",
      );
    }
    {
      const { error } = await b.client
        .from("swipes")
        .update({ value: "veto" })
        .eq("session_id", sessionId)
        .eq("user_id", b.id)
        .eq("place_id", PLACE_1);
      check(
        "B's third veto (changing a 'no' to veto) is rejected by the trigger",
        error?.code === CHECK_VIOLATION && /veto/i.test(error.message),
        error ?? "no error",
      );
      const { data: truth } = await admin
        .from("swipes")
        .select("value")
        .eq("session_id", sessionId)
        .eq("user_id", b.id)
        .eq("place_id", PLACE_1)
        .single();
      check("that swipe is still 'no' (checked with the secret key)", truth?.value === "no", truth);
    }
    {
      const { data, error } = await b.client
        .from("swipes")
        .update({ value: "veto" })
        .eq("session_id", sessionId)
        .eq("user_id", b.id)
        .eq("place_id", PLACE_2)
        .select("value");
      const left = await vetoesLeft(b.client, sessionId, b.id);
      check(
        "re-saving an existing veto as veto spends nothing",
        !error && data?.[0]?.value === "veto" && left === 0,
        error ?? { data, left },
      );
    }
    {
      const { error } = await b.client
        .from("swipes")
        .update({ value: "no" })
        .eq("session_id", sessionId)
        .eq("user_id", b.id)
        .eq("place_id", PLACE_2);
      const left = await vetoesLeft(b.client, sessionId, b.id);
      check("changing a veto to 'no' refunds it (1 left)", !error && left === 1, error ?? left);
      const { error: error2 } = await b.client
        .from("swipes")
        .insert({ session_id: sessionId, user_id: b.id, place_id: PLACE_4, value: "veto" });
      const left2 = await vetoesLeft(b.client, sessionId, b.id);
      check("the refunded veto can be spent again (0 left)", !error2 && left2 === 0, error2 ?? left2);
    }
    {
      const { data } = await admin
        .from("swipes")
        .select("place_id")
        .eq("session_id", sessionId)
        .eq("user_id", b.id)
        .eq("value", "veto");
      check("the secret key sees exactly 2 vetoes from B", data?.length === 2, data);
      check(
        "A's vetoes are untouched by B's (per member)",
        (await vetoesLeft(a.client, sessionId, a.id)) === 2,
      );
    }

    // --- restaurants ---------------------------------------------------------
    console.log("\nrestaurants");
    {
      const { data } = await a.client
        .from("restaurants")
        .select("place_id, source, batch")
        .eq("session_id", sessionId);
      check("A reads every spot in the session (dealt and not)", data?.length === 6, data);
      const undealt = data?.filter((row) => row.batch === null) ?? [];
      check(
        "the two lobby adds have source 'member' and no batch yet",
        undealt.length === 2 && undealt.every((row) => row.source === "member"),
        undealt,
      );
    }
    {
      const { error } = await a.client
        .from("restaurants")
        .insert({ session_id: sessionId, place_id: "rls-check-place-x", source: "member", data: {} });
      check(
        "A cannot insert a restaurant row (no grant; adds go through the add route)",
        error?.code === PERMISSION_DENIED,
        error ?? "no error",
      );
    }

    // --- adds ----------------------------------------------------------------
    console.log("\nadds");
    {
      const { error } = await admin.from("adds").insert([
        { session_id: sessionId, user_id: a.id, place_id: ADD_A },
        { session_id: sessionId, user_id: b.id, place_id: ADD_B },
      ]);
      if (error) fatal("create adds", error);
    }
    {
      const { data } = await a.client
        .from("adds")
        .select("user_id, place_id")
        .eq("session_id", sessionId);
      check(
        "A reads exactly one add, and it is their own",
        data?.length === 1 && data[0]?.user_id === a.id && data[0]?.place_id === ADD_A,
        data,
      );
    }
    {
      const { data } = await b.client
        .from("adds")
        .select("user_id, place_id")
        .eq("session_id", sessionId);
      check(
        "B reads exactly one add, and it is their own",
        data?.length === 1 && data[0]?.user_id === b.id && data[0]?.place_id === ADD_B,
        data,
      );
    }
    {
      const { data } = await a.client
        .from("adds")
        .select("place_id")
        .eq("session_id", sessionId)
        .eq("place_id", ADD_B);
      check("A asking who added B's spot gets nothing", data?.length === 0, data);
    }
    {
      const { error } = await a.client
        .from("adds")
        .insert({ session_id: sessionId, user_id: a.id, place_id: PLACE_1 });
      check(
        "A cannot insert an add directly (no grant)",
        error?.code === PERMISSION_DENIED,
        error ?? "no error",
      );
    }
    {
      const { error } = await a.client
        .from("adds")
        .delete()
        .eq("session_id", sessionId)
        .eq("user_id", a.id);
      check(
        "A cannot delete their own add directly (no grant; goes through the route)",
        error?.code === PERMISSION_DENIED,
        error ?? "no error",
      );
    }
    {
      const { data } = await admin.from("adds").select("user_id").eq("session_id", sessionId);
      check("the secret key sees both adds (server deal path)", data?.length === 2, data);
    }

    // --- ballots -------------------------------------------------------------
    console.log("\nballots");
    {
      const { error } = await admin
        .from("ballots")
        .insert({ session_id: sessionId, user_id: a.id, payload: { ordering: [PLACE_1, PLACE_2] } });
      if (error) fatal("create ballot", error);
    }
    {
      const { data } = await a.client
        .from("ballots")
        .select("user_id, payload")
        .eq("session_id", sessionId);
      check(
        "A reads exactly one ballot, and it is their own",
        data?.length === 1 && data[0]?.user_id === a.id,
        data,
      );
    }
    {
      const { data } = await b.client
        .from("ballots")
        .select("user_id")
        .eq("session_id", sessionId);
      check("B cannot see A's ballot", data?.length === 0, data);
    }
    {
      const { error } = await b.client
        .from("ballots")
        .insert({ session_id: sessionId, user_id: b.id, payload: { pick: PLACE_1 } });
      check(
        "B cannot insert their own ballot directly (no grant; goes through the ballot route)",
        error?.code === PERMISSION_DENIED,
        error ?? "no error",
      );
    }
    {
      const { error } = await a.client
        .from("ballots")
        .update({ payload: { pick: PLACE_2 } })
        .eq("session_id", sessionId)
        .eq("user_id", a.id);
      check(
        "A cannot update their own ballot directly (no grant)",
        error?.code === PERMISSION_DENIED,
        error ?? "no error",
      );
    }
    {
      const { error } = await admin
        .from("ballots")
        .insert({ session_id: sessionId, user_id: b.id, payload: { pick: PLACE_1, ordering: [] } });
      check(
        "even the secret key cannot store a ballot with two shapes (check constraint)",
        error?.code === CHECK_VIOLATION,
        error ?? "no error",
      );
    }

    // --- results -------------------------------------------------------------
    console.log("\nresults");
    {
      const { error } = await admin.from("results").insert({
        session_id: sessionId,
        finalists: [PLACE_1, PLACE_2],
        scores: { [PLACE_1]: 1, [PLACE_2]: 0 },
        winner_place_id: PLACE_1,
        runner_up_place_id: PLACE_2,
      });
      if (error) fatal("create result", error);
      const { data } = await b.client
        .from("results")
        .select("winner_place_id")
        .eq("session_id", sessionId);
      check("B reads the session's result", data?.[0]?.winner_place_id === PLACE_1, data);
      const { error: writeError } = await b.client
        .from("results")
        .insert({ session_id: sessionId, finalists: [] });
      check(
        "B cannot write results (no grant)",
        writeError?.code === PERMISSION_DENIED,
        writeError ?? "no error",
      );
    }

    // --- the private helpers are not reachable over REST ---------------------
    console.log("\nhelper functions");
    for (const [fn, body] of [
      ["is_session_member", { sid: sessionId }],
      ["enforce_veto_limit", {}],
    ] as const) {
      const response = await fetch(`${url}/rest/v1/rpc/${fn}`, {
        method: "POST",
        headers: {
          apikey: publishableKey,
          Authorization: `Bearer ${a.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      check(
        `${fn} is not callable over REST (got ${response.status})`,
        response.status === 404,
        await response.text(),
      );
    }

    // --- transition commits: one SQL function per status change --------------
    console.log("\ntransition commit functions");
    {
      // A session of its own, so the checks above and below keep theirs as it is.
      const { data: scratch, error: scratchError } = await admin
        .from("sessions")
        .insert({ code: randomCode(), host_id: a.id, name: "RLS check commits" })
        .select("id")
        .single();
      if (scratchError) fatal("create scratch session", scratchError);
      const scratch_id = scratch.id;
      scratchId = scratch_id;
      const { error: scratchMembers } = await admin.from("members").insert([
        { session_id: scratch_id, user_id: a.id, display_name: "A", color: 1 },
        { session_id: scratch_id, user_id: b.id, display_name: "B", color: 2 },
      ]);
      if (scratchMembers) fatal("create scratch members", scratchMembers);
      const { error: scratchSpots } = await admin.from("restaurants").insert([
        { session_id: scratch_id, place_id: ADD_A, source: "member", batch: null, data: { name: "A's add" } },
        { session_id: scratch_id, place_id: PLACE_1, source: "suggested", batch: null, data: { name: "Pooled" } },
      ]);
      if (scratchSpots) fatal("create scratch restaurants", scratchSpots);

      type DealArgs = Database["public"]["Functions"]["commit_deal"]["Args"];
      const dealArgs = (overrides: Partial<DealArgs> = {}): DealArgs => ({
        p_session_id: scratch_id,
        p_from: "lobby",
        p_batch: 0,
        p_search_body: null,
        p_page_token: NONE,
        p_filters: null,
        p_fresh: [],
        p_pool: [],
        p_adds: [ADD_A],
        p_yes: [],
        p_idle: [],
        ...overrides,
      });
      const scratchState = async () => {
        const [{ data: row }, { data: spots }, { data: result }] = await Promise.all([
          admin.from("sessions").select("status, batch, page_token").eq("id", scratch_id).single(),
          admin.from("restaurants").select("place_id, batch").eq("session_id", scratch_id).order("place_id"),
          admin.from("results").select("finalists, winner_place_id, scores").eq("session_id", scratch_id).maybeSingle(),
        ]);
        return { row, spots: spots ?? [], result };
      };
      const untouched = (state: Awaited<ReturnType<typeof scratchState>>) =>
        state.row?.status === "lobby" &&
        state.row.batch === 0 &&
        state.row.page_token === null &&
        state.spots.length === 2 &&
        state.spots.every((spot) => spot.batch === null);

      // Nobody but the secret key may run them.
      for (const [who, client] of [
        ["a member", b.client],
        ["the host", a.client],
        ["the anon role", anonRole],
      ] as const) {
        const attempts = [
          ["commit_deal", await client.rpc("commit_deal", dealArgs())],
          [
            "commit_batch_result",
            await client.rpc("commit_batch_result", {
              p_session_id: scratch_id,
              p_batch: 0,
              p_status: "done",
              p_finalists: [ADD_A],
              p_winner: ADD_A,
              p_runner_up: NONE,
              p_end_for_all: false,
            }),
          ],
          [
            "commit_go_with_it",
            await client.rpc("commit_go_with_it", { p_session_id: scratch_id, p_batch: 0, p_winner: ADD_A }),
          ],
          [
            "commit_ranking",
            await client.rpc("commit_ranking", {
              p_session_id: scratch_id,
              p_finalists: [ADD_A],
              p_scores: { [ADD_A]: 9 },
              p_winner: ADD_A,
              p_runner_up: NONE,
            }),
          ],
          [
            "mark_done_swiping",
            await client.rpc("mark_done_swiping", { p_session_id: scratch_id, p_user_id: b.id, p_batch: 0 }),
          ],
        ] as const;
        for (const [fn, { error }] of attempts) {
          check(
            `${who} cannot execute ${fn} (permission denied)`,
            error?.code === PERMISSION_DENIED,
            error ?? "no error",
          );
        }
      }
      {
        const state = await scratchState();
        check("those calls changed nothing", untouched(state) && state.result === null, state);
      }

      // The claim is conditional: a caller that read an old batch loses and writes nothing.
      {
        const { data, error } = await admin.rpc("commit_deal", dealArgs({ p_batch: 3, p_page_token: "stale" }));
        const state = await scratchState();
        check("a stale commit_deal reports it lost and writes nothing", !error && data === false && untouched(state), error ?? state);
      }

      // One transaction: a statement that fails after the claim undoes the claim and the cards.
      {
        const { error } = await admin.rpc(
          "commit_deal",
          dealArgs({
            p_page_token: "half",
            p_fresh: [{ place_id: PLACE_2, data: { name: "Fresh" }, dealt: true, created_at: new Date().toISOString() }],
            // C is not in this session, so the automatic yes breaks the swipes foreign key.
            p_yes: [{ user_id: c.id, place_id: ADD_A }],
          }),
        );
        const state = await scratchState();
        check(
          "a commit_deal that fails partway is rejected (foreign key)",
          error?.code === FOREIGN_KEY_VIOLATION,
          error ?? "no error",
        );
        check("and leaves the lobby, the batch number and the cards as they were", untouched(state), state);
      }

      // The real deal: the claim, the cards, the yes and the done flags together.
      {
        const now = Date.now();
        const { data, error } = await admin.rpc(
          "commit_deal",
          dealArgs({
            p_search_body: { body: { textQuery: "restaurants" }, nearbyNext: 0 },
            p_page_token: "page2",
            p_fresh: [
              { place_id: PLACE_2, data: { name: "Fresh" }, dealt: true, created_at: new Date(now).toISOString() },
              { place_id: PLACE_3, data: { name: "Spare" }, dealt: false, created_at: new Date(now + 1).toISOString() },
            ],
            p_pool: [{ place_id: PLACE_1, data: { name: "Pooled", photoUri: "https://example.com/p.jpg" } }],
            p_yes: [{ user_id: a.id, place_id: ADD_A }],
            p_idle: [a.id],
          }),
        );
        const state = await scratchState();
        const batches = Object.fromEntries(state.spots.map((spot) => [spot.place_id, spot.batch]));
        check(
          "commit_deal deals the batch: swiping, batch 1, the page token saved",
          !error && data === true && state.row?.status === "swiping" && state.row.batch === 1 && state.row.page_token === "page2",
          error ?? state.row,
        );
        check(
          "the add, the fresh card and the pooled card are in batch 1; the spare waits in the pool",
          batches[ADD_A] === 1 && batches[PLACE_1] === 1 && batches[PLACE_2] === 1 && batches[PLACE_3] === null,
          batches,
        );
        const { data: yes } = await admin
          .from("swipes")
          .select("user_id, place_id, value")
          .eq("session_id", scratch_id);
        check(
          "the adder's automatic yes was recorded",
          yes?.length === 1 && yes[0].user_id === a.id && yes[0].place_id === ADD_A && yes[0].value === "yes",
          yes,
        );
        const { data: flags } = await admin
          .from("members")
          .select("user_id, done_swiping")
          .eq("session_id", scratch_id);
        const done = Object.fromEntries((flags ?? []).map((m) => [m.user_id, m.done_swiping]));
        check("the member with nothing to swipe is done; the other is not", done[a.id] === true && done[b.id] === false, done);

        const { data: again, error: againError } = await admin.rpc("commit_deal", dealArgs());
        const after = await scratchState();
        check(
          "a second Start loses the claim (still batch 1)",
          !againError && again === false && after.row?.batch === 1,
          againError ?? after.row,
        );
      }

      // Done swiping: only for the batch the session is on, and counted one member at a time.
      {
        const mark = (userId: string, batch: number) =>
          admin.rpc("mark_done_swiping", { p_session_id: scratch_id, p_user_id: userId, p_batch: batch }).single();
        const doneFlags = async () => {
          const { data } = await admin.from("members").select("user_id, done_swiping").eq("session_id", scratch_id);
          return Object.fromEntries((data ?? []).map((m) => [m.user_id, m.done_swiping]));
        };

        const { data: old, error: oldError } = await mark(b.id, 0);
        const afterOld = await doneFlags();
        check(
          "mark_done_swiping for an old batch does nothing",
          !oldError && old?.is_member === true && old.is_current === false && afterOld[b.id] === false,
          oldError ?? { old, afterOld },
        );
        const { data: early } = await mark(b.id, 2);
        check(
          "nor for a batch that hasn't been dealt",
          early?.is_current === false && (await doneFlags())[b.id] === false,
          early,
        );
        const { data: outsider, error: outsiderError } = await mark(c.id, 1);
        check(
          "someone outside the session is not marked",
          !outsiderError && outsider?.is_member === false && outsider.is_current === false,
          outsiderError ?? outsider,
        );

        const { error: resetError } = await admin
          .from("members")
          .update({ done_swiping: false })
          .eq("session_id", scratch_id);
        if (resetError) fatal("reset scratch done flags", resetError);
        // Sent together: without the lock each would count the other as still picking.
        const both = await Promise.all([mark(a.id, 1), mark(b.id, 1)]);
        const left = both.map((r) => r.data?.remaining).sort();
        const afterBoth = await doneFlags();
        check(
          "two members finishing at the same moment: both are marked, and one of them is told nobody is left",
          both.every((r) => !r.error && r.data?.is_current) &&
            left[0] === 0 &&
            left[1] !== undefined &&
            left[1] <= 1 &&
            afterBoth[a.id] === true &&
            afterBoth[b.id] === true,
          { left, afterBoth, errors: both.map((r) => r.error) },
        );
        const { data: repeat } = await mark(b.id, 1);
        check(
          "a repeat by a member who is already done still reports nobody left",
          repeat?.is_current === true && repeat.remaining === 0,
          repeat,
        );

        // Back to nobody done, so the next block's "marks everyone done" means something.
        const { error: againError } = await admin
          .from("members")
          .update({ done_swiping: false })
          .eq("session_id", scratch_id);
        if (againError) fatal("reset scratch done flags", againError);
      }

      // Finish the batch: the status, the result row and the done flags together.
      {
        const result = (batch: number) => ({
          p_session_id: scratch_id,
          p_batch: batch,
          p_status: "deciding" as const,
          p_finalists: [ADD_A],
          p_winner: NONE,
          p_runner_up: NONE,
          p_end_for_all: true,
        });
        const { data: stale, error: staleError } = await admin.rpc("commit_batch_result", result(0));
        const before = await scratchState();
        check(
          "a stale commit_batch_result reports it lost and writes no result",
          !staleError && stale === false && before.row?.status === "swiping" && before.result === null,
          staleError ?? before,
        );

        const { data: won, error: wonError } = await admin.rpc("commit_batch_result", result(1));
        const after = await scratchState();
        check(
          "commit_batch_result moves the batch to deciding with its finalists",
          !wonError &&
            won === true &&
            after.row?.status === "deciding" &&
            after.result?.finalists.join() === ADD_A &&
            after.result.winner_place_id === null,
          wonError ?? after,
        );
        const { data: flags } = await admin
          .from("members")
          .select("done_swiping")
          .eq("session_id", scratch_id);
        check(
          "and marks everyone done when the host ended picking",
          flags?.length === 2 && flags.every((m) => m.done_swiping),
          flags,
        );

        const { data: again } = await admin.rpc("commit_batch_result", { ...result(1), p_finalists: [PLACE_2] });
        const kept = await scratchState();
        check(
          "a second finish for the same batch loses and leaves the finalists alone",
          again === false && kept.result?.finalists.join() === ADD_A,
          kept.result,
        );
      }

      // Go with it: the winner and done together, or neither.
      {
        const { error } = await admin.rpc("commit_go_with_it", {
          p_session_id: scratch_id,
          p_batch: 1,
          p_winner: PLACE_2,
        });
        const state = await scratchState();
        check(
          "commit_go_with_it refuses a winner that is not the only finalist",
          error?.code === CHECK_VIOLATION,
          error ?? "no error",
        );
        check(
          "and the session is still deciding with no winner (the claim rolled back)",
          state.row?.status === "deciding" && state.result?.winner_place_id === null,
          state,
        );

        const { data: stale } = await admin.rpc("commit_go_with_it", {
          p_session_id: scratch_id,
          p_batch: 2,
          p_winner: ADD_A,
        });
        const { data: won, error: wonError } = await admin.rpc("commit_go_with_it", {
          p_session_id: scratch_id,
          p_batch: 1,
          p_winner: ADD_A,
        });
        const ended = await scratchState();
        check("a stale commit_go_with_it loses", stale === false, stale);
        check(
          "commit_go_with_it ends the session with its winner",
          !wonError && won === true && ended.row?.status === "done" && ended.result?.winner_place_id === ADD_A,
          wonError ?? ended,
        );
      }

      // Finish ranking: a caller that lost the claim does not overwrite the result.
      {
        const { data, error } = await admin.rpc("commit_ranking", {
          p_session_id: scratch_id,
          p_finalists: [PLACE_2, ADD_A],
          p_scores: { [PLACE_2]: 9 },
          p_winner: PLACE_2,
          p_runner_up: ADD_A,
        });
        const state = await scratchState();
        check(
          "commit_ranking outside ranking loses and leaves the result alone",
          !error && data === false && state.result?.winner_place_id === ADD_A && state.result.finalists.length === 1,
          error ?? state.result,
        );
      }
    }

    // --- an ended session ----------------------------------------------------
    console.log("\nended session");
    {
      const { error } = await admin
        .from("sessions")
        .update({ status: "done" })
        .eq("id", sessionId);
      if (error) fatal("end session", error);
      const { data, error: memberError } = await b.client
        .rpc("join_session", { p_code: code, p_display_name: "B" })
        .single();
      check(
        "a member reopening an ended session still gets it back",
        !memberError && data?.status === "done",
        memberError ?? data,
      );
      const { error: lateError } = await c.client
        .rpc("join_session", { p_code: code, p_display_name: "C" })
        .single();
      check(
        "a newcomer cannot join an ended session (session_ended)",
        lateError?.message === "session_ended",
        lateError ?? "no error",
      );
    }
  } finally {
    console.log("\ncleanup");
    for (const id of [sessionId, scratchId]) {
      if (!id) continue;
      const { error } = await admin.from("sessions").delete().eq("id", id);
      console.log(error ? `  failed to delete session: ${error.message}` : "  session deleted");
    }
    for (const user of [a, b, c]) {
      const { error } = await admin.auth.admin.deleteUser(user.id);
      console.log(
        error ? `  failed to delete user ${user.id}: ${error.message}` : `  user ${user.id} deleted`,
      );
    }
  }

  console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) FAILED.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
