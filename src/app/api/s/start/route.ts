// Start or resume an activity. Ordered checks (SRS 7): session -> window -> location -> attempts left.
// The first failure stops the request. On success the activity is sent WITHOUT its answer key.
import type { NextRequest } from "next/server";
import { json, readBody, SESSION_ENDED } from "@/lib/server/http";
import { startBody } from "@/lib/server/schemas";
import { db, must } from "@/lib/supabase/service";
import { ACTIVITY_PUBLIC_COLS, activeOverrides, denial, geoCheck, logEvent, requestMeta, sessionValidUntil, verifyStudentCookie, weekById, type ActivityPublicRow } from "@/lib/server/student";
import { finalizeExpiredDrafts, isMissingDraftsTableError, loadStudentDrafts, type AttemptDraftRow } from "@/lib/server/drafts";
import { attemptDeadlineMs, canStart, effectiveWeekCloseMs, windowState } from "@/lib/window";
import { nextAttemptNo } from "@/lib/attempts";
import { publicView } from "@/lib/activities/registry";
import { SESSION_COOKIE, signTicket } from "@/lib/tokens";

export async function POST(req: NextRequest) {
  const body = await readBody(req, startBody);
  if (!body.ok) return body.res;
  const meta = requestMeta(req);

  // AR-1 session (verify signed cookie first, then fetch core read dependencies in one parallel round-trip)
  const s = verifyStudentCookie(req.cookies.get(SESSION_COOKIE)?.value);
  if (!s) return json(SESSION_ENDED, 401);
  const now = Date.now();

  const [week, studentRes, overrides, actRes] = await Promise.all([
    weekById(s.w),
    db().from("students").select("index_number, name").eq("class_id", s.c).eq("index_number", s.i).maybeSingle(),
    activeOverrides(s.w, s.i, now),
    db().from("activities").select(ACTIVITY_PUBLIC_COLS).eq("id", body.data.activityId).eq("week_id", s.w).maybeSingle(),
  ]);

  const student = must(studentRes, "load student") as { index_number: string; name: string } | null;
  if (!week || week.class_id !== s.c || !student || now >= sessionValidUntil(s, week, overrides)) {
    return json(SESSION_ENDED, 401);
  }

  const act = must(actRes, "load activity") as ActivityPublicRow | null;
  if (!act) return json({ error: "not_found", message: "This activity is not part of your week. Go back and pick one from the list." }, 404);

  const base = { class_id: week.class_id, week_id: week.id, activity_id: act.id, index_number: student.index_number, event: "start" as const, ...meta };

  // AR-2 window (FR-08: no content outside the window)
  if (!canStart(week, now, !!overrides.time)) {
    const state = windowState(week, now);
    await logEvent({ ...base, allowed: false, reason: `window_${state}` });
    return json({ error: "window", state, message: state === "before" ? "This week has not opened yet." : "This week is closed. You can still see your scores." }, 403);
  }

  // AR-3 location
  const geo = geoCheck(week, overrides, body.data);
  if (!geo.allowed) {
    await logEvent({ ...base, allowed: false, reason: geo.reasonCode, position: body.data.position, geo });
    return json(denial(geo), 403);
  }

  // Finalize any expired server-side draft for this student + activity before counting attempts.
  // If Attempt 1 expired while the student was away, it is graded and saved automatically so Attempt 2 unlocks cleanly.
  await finalizeExpiredDrafts({
    weekId: week.id,
    indexNumber: student.index_number,
    activityId: act.id,
    graceMs: 0,
    now,
  });

  const [countRes, draftState] = await Promise.all([
    db().from("attempts").select("attempt_no, submitted_at").eq("activity_id", act.id).eq("index_number", s.i).eq("class_id", s.c),
    loadStudentDrafts(week.id, student.index_number, act.id),
  ]);

  const prevAttempts = must(countRes, "count attempts") as { attempt_no: number; submitted_at: string }[];
  const savedNos = new Set(prevAttempts.map((r) => r.attempt_no));
  const effectiveWeekClose = effectiveWeekCloseMs(week.closes_at, overrides.time?.expires_at);

  // Resume an active in-progress draft if one exists and still has time left.
  const activeDraft: AttemptDraftRow | undefined = draftState.drafts.find((d) => {
    if (savedNos.has(d.attempt_no)) return false;
    const dl = attemptDeadlineMs(Date.parse(d.started_at), act.time_limit_minutes, effectiveWeekClose);
    return now < dl;
  });

  if (activeDraft) {
    const startedAt = Date.parse(activeDraft.started_at);
    const expiresAt = attemptDeadlineMs(startedAt, act.time_limit_minutes, effectiveWeekClose);
    await logEvent({ ...base, allowed: true, reason: geo.reasonCode, position: body.data.position, geo });
    return json({
      activity: {
        id: act.id,
        type: act.type,
        title: act.title,
        instructions: act.instructions,
        maxScore: Number(act.max_score),
        view: publicView(act.type, act.config, student.index_number),
      },
      attemptNo: activeDraft.attempt_no,
      maxAttempts: act.max_attempts,
      timeLimitMinutes: act.time_limit_minutes,
      expiresAt: new Date(expiresAt).toISOString(),
      answers: activeDraft.answers ?? {},
      resumed: true,
      ticket: signTicket({ a: act.id, i: student.index_number, n: activeDraft.attempt_no, s: startedAt }),
      serverNow: now,
    });
  }

  // AR-4 attempts left for a brand-new attempt
  const attemptNo = nextAttemptNo(prevAttempts.length, act.max_attempts);
  if (attemptNo == null) {
    await logEvent({ ...base, allowed: false, reason: "no_attempts_left", position: body.data.position, geo });
    return json({ error: "attempts", message: "You have used all your attempts for this activity. Your best score counts." }, 409);
  }

  let startedAt = now;
  let expiresAt = attemptDeadlineMs(startedAt, act.time_limit_minutes, effectiveWeekClose);
  let savedAnswers: unknown = {};
  let resumed = false;

  if (!draftState.tableMissing) {
    const ins = await db().from("attempt_drafts").insert({
      activity_id: act.id,
      week_id: week.id,
      class_id: week.class_id,
      index_number: student.index_number,
      attempt_no: attemptNo,
      started_at: new Date(startedAt).toISOString(),
      expires_at: new Date(expiresAt).toISOString(),
      answers: {},
      updated_at: new Date(now).toISOString(),
    });
    if (ins.error && ins.error.code === "23505") {
      // Concurrent double-tap on Start: load the winning draft row and resume it.
      const raced = await db()
        .from("attempt_drafts")
        .select("started_at, answers")
        .eq("activity_id", act.id)
        .eq("index_number", student.index_number)
        .eq("attempt_no", attemptNo)
        .maybeSingle();
      if (raced.data) {
        startedAt = Date.parse(raced.data.started_at);
        expiresAt = attemptDeadlineMs(startedAt, act.time_limit_minutes, effectiveWeekClose);
        savedAnswers = raced.data.answers ?? {};
        resumed = true;
      }
    } else if (ins.error && !isMissingDraftsTableError(ins.error)) {
      throw new Error(`create draft: ${ins.error.message}`);
    }
  }

  await logEvent({ ...base, allowed: true, reason: geo.reasonCode, position: body.data.position, geo });

  return json({
    activity: {
      id: act.id,
      type: act.type,
      title: act.title,
      instructions: act.instructions,
      maxScore: Number(act.max_score),
      view: publicView(act.type, act.config, student.index_number),
    },
    attemptNo,
    maxAttempts: act.max_attempts,
    timeLimitMinutes: act.time_limit_minutes,
    expiresAt: new Date(expiresAt).toISOString(),
    answers: savedAnswers,
    resumed,
    ticket: signTicket({ a: act.id, i: student.index_number, n: attemptNo, s: startedAt }),
    serverNow: now,
  });
}
