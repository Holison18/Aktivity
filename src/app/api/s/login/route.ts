// Student sign-in and registration (FR-01 to FR-05). Location is checked when starting an activity, not at login.
import type { NextRequest } from "next/server";
import { json, readBody } from "@/lib/server/http";
import { loginBody } from "@/lib/server/schemas";
import { db, must } from "@/lib/supabase/service";
import { cleanName, isValidIndex, nameKey, normalizeIndex, sameClassCode } from "@/lib/identity";
import { windowState } from "@/lib/window";
import {
  activeOverrides, attemptsRemainingNote, logEvent, loginRateLimit, requestMeta, sessionCookie, sessionExpiryFor, weekByToken,
} from "@/lib/server/student";

export async function POST(req: NextRequest) {
  const body = await readBody(req, loginBody);
  if (!body.ok) return body.res;
  const { token, register } = body.data;
  const meta = requestMeta(req);
  const now = Date.now();

  const index = normalizeIndex(body.data.index);
  const [week, rl] = await Promise.all([
    weekByToken(token),
    loginRateLimit(index.slice(0, 32), meta.ipHash),
  ]);
  if (!week) return json({ error: "link", message: "This week link is not valid. Ask your lecturer for the current link." }, 404);

  const base = { class_id: week.class_id, week_id: week.id, index_number: index.slice(0, 32), event: "login" as const, ...meta };

  if (rl.limited) {
    return json(
      {
        error: "rate",
        attemptsRemaining: 0,
        message: "Too many failed sign-in attempts. Wait 10 minutes, then try again.",
      },
      429,
    );
  }

  const fail = (error: string, message: string, status: number) => {
    const { remaining, note } = attemptsRemainingNote(rl.byIndex, rl.limit);
    return json({ error, attemptsRemaining: remaining, message: `${message} ${note}` }, status);
  };

  if (!isValidIndex(index)) {
    await logEvent({ ...base, allowed: false, reason: "bad_index_format" });
    const shown = index || body.data.index.trim();
    return fail(
      "format",
      `"${shown}" is not a valid index or reference number. Enter 7 to 10 digits with no letters or symbols.`,
      400,
    );
  }

  const [studentRes, overrides] = await Promise.all([
    db().from("students").select("index_number, name, name_key").eq("class_id", week.class_id).eq("index_number", index).maybeSingle(),
    activeOverrides(week.id, index, now),
  ]);
  let student = must(studentRes, "load student") as { index_number: string; name: string; name_key: string } | null;

  if (!student && !register) {
    // Unknown index: open the registration form (FR-02). Does not consume a failed-attempt strike.
    await logEvent({ ...base, allowed: false, reason: "not_registered" });
    return json({ status: "register" });
  }

  if (register) {
    const confirmed = normalizeIndex(register.indexConfirm);
    if (confirmed !== index) {
      await logEvent({ ...base, allowed: false, reason: "index_mismatch" });
      return fail(
        "confirm",
        `The two numbers (${index} and ${confirmed || "blank"}) do not match. Type your index or reference number again in both fields.`,
        400,
      );
    }
    if (!sameClassCode(register.classCode, week.join_code)) {
      await logEvent({ ...base, allowed: false, reason: "bad_class_code" });
      return fail(
        "class_code",
        `The class code "${register.classCode.trim()}" is not right. Check the class code from your lecturer and try again.`,
        400,
      );
    }
    const name = cleanName(register.name);
    const key = nameKey(name);
    if (name.length < 3 || !/\s/.test(name)) {
      return json({ error: "name", message: "Type your full name: first name and surname." }, 400);
    }
    // FR-03: an index number belongs to one person. The same number with a different name is blocked and flagged.
    const others = must(await db().from("students").select("name_key").eq("index_number", index), "check index") as { name_key: string }[];
    if (others.some((o) => o.name_key !== key)) {
      await logEvent({ ...base, allowed: false, reason: "name_mismatch" });
      return fail(
        "taken",
        `The number ${index} is already registered under a different name. If it is yours, ask your lecturer to check it.`,
        409,
      );
    }
    if (!student) {
      const ins = await db().from("students").insert({ class_id: week.class_id, index_number: index, name, name_key: key }).select("index_number, name, name_key").single();
      if (ins.error && ins.error.code !== "23505") throw new Error(ins.error.message);
      student = ins.data ?? (must(await db().from("students").select("index_number, name, name_key").eq("class_id", week.class_id).eq("index_number", index).single(), "reload student") as typeof student);
      if (student && student.name_key !== key) {
        await logEvent({ ...base, allowed: false, reason: "name_mismatch" });
        return fail(
          "taken",
          `The number ${index} is already registered under a different name. If it is yours, ask your lecturer to check it.`,
          409,
        );
      }
    }
  }
  if (!student) {
    return json({ error: "generic", message: "We could not sign you in. Check your index or reference number and try again." }, 400);
  }

  const state = windowState(week, now);
  await logEvent({ ...base, allowed: true, reason: state === "open" ? "ok" : `window_${state}` });

  const c = sessionCookie({ c: week.class_id, w: week.id, i: index, exp: sessionExpiryFor(week, overrides, now) });
  const res = json({ status: "ok", name: student.name });
  res.cookies.set(c.name, c.value, c.options);
  return res;
}
