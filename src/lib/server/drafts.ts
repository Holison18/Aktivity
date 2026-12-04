// Server-side in-progress attempts (attempt_drafts) and browser-independent auto-submission.
import "server-only";
import { db, must } from "../supabase/service";
import { scoreSubmission } from "../activities/registry";
import { submissionDecision } from "../attempts";
import { attemptDeadlineMs, effectiveWeekCloseMs, SUBMIT_GRACE_MS } from "../window";
import { logEvent } from "./student";

export type AttemptDraftRow = {
  id: string;
  activity_id: string;
  week_id: string;
  class_id: string;
  index_number: string;
  attempt_no: number;
  started_at: string;
  expires_at: string;
  answers: unknown;
  updated_at: string;
};

type DraftWithContext = AttemptDraftRow & {
  activities: {
    id: string;
    type: string;
    config: unknown;
    answer_key: unknown;
    max_attempts: number;
    max_score: number;
    time_limit_minutes: number | null;
  };
  weeks: {
    id: string;
    closes_at: string;
    published: boolean;
  };
};

export function isMissingDraftsTableError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  return (
    err.code === "PGRST205" ||
    err.code === "42P01" ||
    /attempt_drafts/i.test(err.message ?? "") && /not found|does not exist|schema cache/i.test(err.message ?? "")
  );
}

/** Loads active drafts for one student in a week. Returns [] if the migration has not been applied yet. */
export async function loadStudentDrafts(
  weekId: string,
  indexNumber: string,
  activityId?: string,
): Promise<{ drafts: AttemptDraftRow[]; tableMissing: boolean }> {
  let q = db()
    .from("attempt_drafts")
    .select("id, activity_id, week_id, class_id, index_number, attempt_no, started_at, expires_at, answers, updated_at")
    .eq("week_id", weekId)
    .eq("index_number", indexNumber)
    .order("attempt_no", { ascending: true });
  if (activityId) q = q.eq("activity_id", activityId);
  const res = await q;
  if (res.error) {
    if (isMissingDraftsTableError(res.error)) return { drafts: [], tableMissing: true };
    throw new Error(`load drafts: ${res.error.message}`);
  }
  return { drafts: (res.data ?? []) as AttemptDraftRow[], tableMissing: false };
}

/** Deletes a draft row after a manual or automatic submission succeeds (best-effort). */
export async function deleteDraft(activityId: string, indexNumber: string, attemptNo: number): Promise<void> {
  const res = await db()
    .from("attempt_drafts")
    .delete()
    .eq("activity_id", activityId)
    .eq("index_number", indexNumber)
    .eq("attempt_no", attemptNo);
  if (res.error && !isMissingDraftsTableError(res.error)) {
    console.error("attempt_drafts delete failed:", res.error.message);
  }
}

export type FinalizeOptions = {
  weekId?: string;
  classId?: string;
  indexNumber?: string;
  activityId?: string;
  /** Buffer after deadline before the server auto-submits (default SUBMIT_GRACE_MS). */
  graceMs?: number;
  now?: number;
};

/**
 * Automatically scores and submits any in-progress drafts whose timer has elapsed,
 * regardless of whether the student's browser is open or closed.
 */
export async function finalizeExpiredDrafts(opts: FinalizeOptions = {}): Promise<{ finalized: number; skipped: number }> {
  const now = opts.now ?? Date.now();
  const graceMs = opts.graceMs ?? SUBMIT_GRACE_MS;
  const cutoffIso = new Date(now - graceMs).toISOString();

  let q = db()
    .from("attempt_drafts")
    .select(
      "id, activity_id, week_id, class_id, index_number, attempt_no, started_at, expires_at, answers, updated_at, activities!inner(id, type, config, answer_key, max_attempts, max_score, time_limit_minutes), weeks!inner(id, closes_at, published)",
    );

  if (opts.weekId) q = q.eq("week_id", opts.weekId);
  if (opts.classId) q = q.eq("class_id", opts.classId);
  if (opts.indexNumber) q = q.eq("index_number", opts.indexNumber);
  if (opts.activityId) q = q.eq("activity_id", opts.activityId);
  // For broad sweeps (cron, week/class results), filter by expires_at via the index.
  // For single-student lookups, inspect all of that student's drafts (at most a handful) so
  // even an early week close without synced expires_at is caught immediately.
  if (!opts.indexNumber) {
    q = q.lte("expires_at", cutoffIso);
  }

  const res = await q.order("expires_at", { ascending: true }).limit(500);
  if (res.error) {
    if (isMissingDraftsTableError(res.error)) return { finalized: 0, skipped: 0 };
    throw new Error(`load expired drafts: ${res.error.message}`);
  }

  const candidates = (res.data ?? []) as unknown as DraftWithContext[];
  if (candidates.length === 0) return { finalized: 0, skipped: 0 };

  const weekIds = [...new Set(candidates.map((d) => d.week_id))];
  const activityIds = [...new Set(candidates.map((d) => d.activity_id))];
  const indexNumbers = [...new Set(candidates.map((d) => d.index_number))];

  const [ovRes, attRes] = await Promise.all([
    db()
      .from("overrides")
      .select("week_id, index_number, expires_at")
      .eq("kind", "time")
      .in("week_id", weekIds)
      .in("index_number", indexNumbers)
      .gt("expires_at", new Date(now).toISOString()),
    db()
      .from("attempts")
      .select("activity_id, index_number, attempt_no")
      .in("activity_id", activityIds)
      .in("index_number", indexNumbers),
  ]);

  const overrides = must(ovRes, "load draft overrides") as { week_id: string; index_number: string; expires_at: string }[];
  const existingAttempts = must(attRes, "load draft attempts") as { activity_id: string; index_number: string; attempt_no: number }[];

  const overrideByKey = new Map<string, string>();
  for (const o of overrides) {
    const k = `${o.week_id}:${o.index_number}`;
    const prev = overrideByKey.get(k);
    if (!prev || o.expires_at > prev) overrideByKey.set(k, o.expires_at);
  }

  const attemptNosByKey = new Map<string, number[]>();
  for (const a of existingAttempts) {
    const k = `${a.activity_id}:${a.index_number}`;
    const list = attemptNosByKey.get(k);
    if (list) list.push(a.attempt_no);
    else attemptNosByKey.set(k, [a.attempt_no]);
  }

  let finalized = 0;
  let skipped = 0;

  for (const draft of candidates) {
    const act = draft.activities;
    const week = draft.weeks;
    const ovExp = overrideByKey.get(`${draft.week_id}:${draft.index_number}`) ?? null;
    const effectiveClose = effectiveWeekCloseMs(week.closes_at, ovExp);
    const deadline = attemptDeadlineMs(Date.parse(draft.started_at), act.time_limit_minutes, effectiveClose);

    // Still within the active window (or grace buffer): sync expires_at if extended and skip.
    if (now < deadline + graceMs) {
      const nextExpIso = new Date(deadline).toISOString();
      if (Date.parse(draft.expires_at) !== deadline) {
        await db().from("attempt_drafts").update({ expires_at: nextExpIso }).eq("id", draft.id);
      }
      skipped++;
      continue;
    }

    const attKey = `${draft.activity_id}:${draft.index_number}`;
    const savedNos = attemptNosByKey.get(attKey) ?? [];
    const decision = submissionDecision(draft.attempt_no, savedNos, act.max_attempts);

    if (decision === "duplicate" || decision === "reject") {
      await db().from("attempt_drafts").delete().eq("id", draft.id);
      skipped++;
      continue;
    }

    const { answers, result } = scoreSubmission(act.type, act.config, act.answer_key, draft.answers ?? {}, {
      index: draft.index_number,
      reveal: draft.attempt_no >= act.max_attempts,
    });

    const submittedAtIso = new Date(Math.min(now, Math.max(deadline, Date.parse(draft.started_at)))).toISOString();

    const ins = await db().from("attempts").insert({
      activity_id: draft.activity_id,
      class_id: draft.class_id,
      index_number: draft.index_number,
      attempt_no: draft.attempt_no,
      started_at: draft.started_at,
      submitted_at: submittedAtIso,
      auto_submitted: true,
      answers,
      score: result.score,
      max_score: result.max,
      feedback: result,
      flagged: false,
      flag_reason: null,
    });

    if (ins.error && ins.error.code !== "23505") {
      console.error("server auto-submit insert failed:", ins.error.message);
      continue;
    }

    if (!ins.error) {
      finalized++;
      savedNos.push(draft.attempt_no);
      attemptNosByKey.set(attKey, savedNos);
      await logEvent({
        class_id: draft.class_id,
        week_id: draft.week_id,
        activity_id: draft.activity_id,
        index_number: draft.index_number,
        event: "submit",
        allowed: true,
        reason: "server_auto_submit",
        ipHash: null,
        userAgent: "server-auto-submit",
      });
    }

    await db().from("attempt_drafts").delete().eq("id", draft.id);
  }

  return { finalized, skipped };
}

/**
 * Recomputes expires_at for active drafts in a week after the lecturer extends, closes,
 * or reschedules the week (or grants a per-student time exception).
 */
export async function syncDraftDeadlines(
  weekId: string,
  effectiveCloseMs: number,
  indexNumber?: string,
): Promise<void> {
  let q = db()
    .from("attempt_drafts")
    .select("id, started_at, expires_at, activities!inner(time_limit_minutes)")
    .eq("week_id", weekId);
  if (indexNumber) q = q.eq("index_number", indexNumber);
  const res = await q;
  if (res.error) {
    if (isMissingDraftsTableError(res.error)) return;
    console.error("syncDraftDeadlines load failed:", res.error.message);
    return;
  }
  const rows = (res.data ?? []) as unknown as {
    id: string;
    started_at: string;
    expires_at: string;
    activities: { time_limit_minutes: number | null };
  }[];
  await Promise.all(
    rows.map((r) => {
      const nextMs = attemptDeadlineMs(Date.parse(r.started_at), r.activities.time_limit_minutes, effectiveCloseMs);
      if (Date.parse(r.expires_at) === nextMs) return Promise.resolve();
      return db().from("attempt_drafts").update({ expires_at: new Date(nextMs).toISOString() }).eq("id", r.id);
    }),
  );
}
