// Autosave an in-progress attempt's answers on the server so students can leave/resume
// across tabs or devices and the server can auto-submit when time runs out.
import type { NextRequest } from "next/server";
import { json, readBody, SESSION_ENDED } from "@/lib/server/http";
import { saveDraftBody } from "@/lib/server/schemas";
import { db, must } from "@/lib/supabase/service";
import { activeOverrides, sessionValidUntil, verifyStudentCookie, weekById } from "@/lib/server/student";
import { isMissingDraftsTableError } from "@/lib/server/drafts";
import { canSubmit, canSubmitAttempt } from "@/lib/window";
import { SESSION_COOKIE, verifyTicket } from "@/lib/tokens";

export async function POST(req: NextRequest) {
  const body = await readBody(req, saveDraftBody);
  if (!body.ok) return body.res;

  const s = verifyStudentCookie(req.cookies.get(SESSION_COOKIE)?.value);
  if (!s) return json(SESSION_ENDED, 401);

  const ticket = verifyTicket(body.data.ticket);
  if (!ticket || ticket.a !== body.data.activityId || ticket.i !== s.i) {
    return json({ error: "ticket", message: "This attempt could not be matched to your sign-in." }, 400);
  }

  const now = Date.now();
  const [week, overrides, actRes, draftRes] = await Promise.all([
    weekById(s.w),
    activeOverrides(s.w, s.i, now),
    db().from("activities").select("id, time_limit_minutes").eq("id", ticket.a).eq("week_id", s.w).maybeSingle(),
    db()
      .from("attempt_drafts")
      .select("id, started_at")
      .eq("activity_id", ticket.a)
      .eq("index_number", s.i)
      .eq("attempt_no", ticket.n)
      .maybeSingle(),
  ]);

  if (!week || week.class_id !== s.c || now >= sessionValidUntil(s, week, overrides)) {
    return json(SESSION_ENDED, 401);
  }

  const act = must(actRes, "load activity") as { id: string; time_limit_minutes: number | null } | null;
  if (!act) return json({ error: "not_found" }, 404);

  if (draftRes.error) {
    if (isMissingDraftsTableError(draftRes.error)) {
      return json({ saved: false, skipped: true, serverNow: now });
    }
    throw new Error(`load draft: ${draftRes.error.message}`);
  }

  const draft = draftRes.data as { id: string; started_at: string } | null;
  if (!draft) {
    // Draft already submitted/finalized.
    return json({ saved: false, alreadySubmitted: true, serverNow: now });
  }

  if (!canSubmit(week, now, !!overrides.time)) {
    return json({ error: "window", message: "The week has closed." }, 403);
  }
  if (!canSubmitAttempt(week, now, Date.parse(draft.started_at), act.time_limit_minutes, !!overrides.time)) {
    return json({ error: "time_up", message: "Your time limit for this activity has ended." }, 403);
  }

  const upd = await db()
    .from("attempt_drafts")
    .update({
      answers: body.data.answers ?? {},
      updated_at: new Date(now).toISOString(),
    })
    .eq("id", draft.id);

  if (upd.error) throw new Error(`save draft: ${upd.error.message}`);
  return json({ saved: true, serverNow: now });
}
