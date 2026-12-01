import { NextResponse } from "next/server";
import { bad, readBatch, UUID } from "@/lib/api";
import { doneSwiping } from "@/lib/finish-batch";
import { CallLog } from "@/lib/places/calls";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { adminFinishStore, finishWithGoogle } from "@/lib/supabase/finish-store";
import { visitorUser } from "@/lib/supabase/visitor";

/**
 * POST /api/sessions/[id]/done-swiping with `{ batch }`: the member finished
 * the batch their phone was showing. If the session is not swiping on that
 * batch (the next one was dealt, or picking ended), nothing happens and the
 * response says `stale`. Otherwise the member is marked done (a repeat
 * changes nothing), and when nobody is left the tally runs
 * (lib/finish-batch.ts) and commits its outcome behind a conditional check
 * on swiping and the batch, so two members finishing at once can't both
 * land. Nothing is written before that commit, so if the tally fails the
 * session is still swiping and a repeat of this call runs it again. A
 * deal-more outcome may call Google.
 */
export async function POST(request: Request, ctx: RouteContext<"/api/sessions/[id]/done-swiping">) {
  const calls = new CallLog();
  const { id } = await ctx.params;
  try {
    if (!UUID.test(id)) return bad("No such session.", 404);
    const batch = await readBatch(request);
    if (batch === null) return bad("Send the batch you’re on.");
    const user = await visitorUser();
    if (!user) return bad("Sign in first.", 401);

    const admin = supabaseAdmin();
    const result = await doneSwiping(
      {
        store: adminFinishStore(admin),
        loadSession: async () => {
          const { data, error } = await admin.from("sessions").select("*").eq("id", id).maybeSingle();
          if (error) throw error;
          return data;
        },
        finish: (session) => finishWithGoogle(admin, calls, session),
      },
      { sessionId: id, userId: user.id, batch },
    );
    if (!result.ok) return bad("No such session.", 404);
    if (result.stale) return NextResponse.json({ done: false, stale: true });
    if (!result.everyoneDone) return NextResponse.json({ done: true, batch, everyoneDone: false });
    const { finished } = result;
    return NextResponse.json({
      done: true,
      batch,
      everyoneDone: true,
      ...(finished.ok ? { step: finished.step, status: finished.status } : {}),
    });
  } catch (error) {
    console.error("done-swiping failed", error);
    return bad("Couldn’t finish the batch. Try again.", 500);
  } finally {
    calls.log(`POST /api/sessions/${id}/done-swiping`);
  }
}
