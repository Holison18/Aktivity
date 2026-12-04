// General server-side auto-submit sweep for expired in-progress attempts.
// Triggered by Vercel Cron, Supabase pg_cron + pg_net, or any external scheduler
// with `Authorization: Bearer <CRON_SECRET>`.
import { timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";
import { json } from "@/lib/server/http";
import { checkAdmin } from "@/lib/server/admin";
import { finalizeExpiredDrafts } from "@/lib/server/drafts";
import { SUBMIT_GRACE_MS } from "@/lib/window";

export const maxDuration = 60;

function hasValidSecret(req: NextRequest): boolean {
  const expected = process.env.CRON_SECRET?.trim();
  if (!expected) return false;
  const auth = req.headers.get("authorization") ?? "";
  const prefix = "Bearer ";
  if (!auth.startsWith(prefix)) return false;
  const actual = auth.slice(prefix.length).trim();
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function handle(req: NextRequest) {
  let authorized = hasValidSecret(req);
  if (!authorized && process.env.NODE_ENV !== "production" && !process.env.CRON_SECRET?.trim()) {
    authorized = true;
  }
  if (!authorized) {
    const admin = await checkAdmin();
    authorized = admin.ok;
  }
  if (!authorized) {
    return json({ error: "unauthorized" }, 401);
  }

  const result = await finalizeExpiredDrafts({ graceMs: SUBMIT_GRACE_MS });
  return json({ ok: true, ...result, serverNow: Date.now() });
}

export async function GET(req: NextRequest) {
  return handle(req);
}

export async function POST(req: NextRequest) {
  return handle(req);
}
