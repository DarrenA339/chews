import { NextResponse } from "next/server";
import { bad, readBatch, UUID } from "@/lib/api";
import { endSwiping } from "@/lib/finish-batch";
import { CallLog } from "@/lib/places/calls";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { finishDeps } from "@/lib/supabase/finish-store";
import { viewerLocation, visitorUser } from "@/lib/supabase/visitor";

/**
 * POST /api/sessions/[id]/end-swiping with `{ batch }`: the host ends the
 * batch their phone is showing for everyone, while someone stalls. If the
 * session is not swiping on that batch any more, nothing happens and the
 * response says `stale`. Otherwise the batch is tallied as it stands
 * (lib/finish-batch.ts); the cards members never swiped count as no because
 * the tally treats missing swipes as no, so nothing is written for them.
 * Everyone is marked done in the same commit as the result, never before
 * it, so a tally that fails leaves the batch open and the host can end it
 * again.
 */
export async function POST(request: Request, ctx: RouteContext<"/api/sessions/[id]/end-swiping">) {
  const calls = new CallLog();
  const { id } = await ctx.params;
  try {
    if (!UUID.test(id)) return bad("No such session.", 404);
    const batch = await readBatch(request);
    if (batch === null) return bad("Send the batch you’re on.");
    const user = await visitorUser();
    if (!user) return bad("Sign in first.", 401);

    const admin = supabaseAdmin();
    const { data: session } = await admin.from("sessions").select("*").eq("id", id).maybeSingle();
    if (!session) return bad("No such session.", 404);
    if (session.host_id !== user.id) return bad("Only the host can end picking.", 403);

    const hostLocation = await viewerLocation(admin, id, user.id);
    const result = await endSwiping(finishDeps(admin, calls, hostLocation), { session, batch });
    if (result.stale) return NextResponse.json({ stale: true });
    return NextResponse.json({
      batch,
      everyoneDone: true,
      step: result.finished.step,
      status: result.finished.status,
    });
  } catch (error) {
    console.error("end-swiping failed", error);
    return bad("Couldn’t end picking. Try again.", 500);
  } finally {
    calls.log(`POST /api/sessions/${id}/end-swiping`);
  }
}
