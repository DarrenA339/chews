import { NextResponse } from "next/server";
import { bad, UUID } from "@/lib/api";
import { CallLog } from "@/lib/places/calls";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { finishWithGoogle } from "@/lib/supabase/finish-store";
import { visitorUser } from "@/lib/supabase/visitor";

/**
 * POST /api/sessions/[id]/end-swiping: the host ends the batch for everyone
 * while someone stalls. The batch is tallied as it stands
 * (lib/finish-batch.ts); the cards they never swiped count as no because
 * the tally treats missing swipes as no, so nothing is written for them.
 * Everyone is marked done in the same commit as the result, never before
 * it, so a tally that fails leaves the batch open and the host can end it
 * again.
 */
export async function POST(_request: Request, ctx: RouteContext<"/api/sessions/[id]/end-swiping">) {
  const { id } = await ctx.params;
  if (!UUID.test(id)) return bad("No such session.", 404);
  const user = await visitorUser();
  if (!user) return bad("Sign in first.", 401);

  const admin = supabaseAdmin();
  const { data: session } = await admin.from("sessions").select("*").eq("id", id).maybeSingle();
  if (!session) return bad("No such session.", 404);
  if (session.host_id !== user.id) return bad("Only the host can end picking.", 403);
  if (session.status !== "swiping") return bad("Picking isn’t running.", 409);

  const calls = new CallLog();
  try {
    const finished = await finishWithGoogle(admin, calls, session, { endForAll: true });
    return NextResponse.json({
      batch: session.batch,
      everyoneDone: true,
      ...(finished.ok ? { step: finished.step, status: finished.status } : {}),
    });
  } catch (err) {
    console.error("finish batch failed", err);
    return bad("Couldn’t tally the batch. Try again.", 500);
  } finally {
    calls.log(`POST /api/sessions/${id}/end-swiping`);
  }
}
