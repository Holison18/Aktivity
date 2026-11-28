// CSV download of registered students (index/reference number, full name, status) to share with the class.
import type { NextRequest } from "next/server";
import { z } from "zod";
import { json } from "@/lib/server/http";
import { checkAdmin, selectAll } from "@/lib/server/admin";
import { db, must } from "@/lib/supabase/service";

function csvCell(raw: string): string {
  // Prevent spreadsheet formula injection if a name starts with =, +, -, or @.
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function slug(s: string): string {
  return s.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "class";
}

export async function GET(req: NextRequest) {
  const c = await checkAdmin();
  if (!c.ok) return json({ error: c.reason }, 401);

  const rawClass = req.nextUrl.searchParams.get("class");
  const classId = rawClass ? z.uuid().safeParse(rawClass) : null;
  if (classId && !classId.success) return json({ error: "bad_request" }, 400);

  if (classId) {
    const [clsRes, students] = await Promise.all([
      db().from("classes").select("id, name").eq("id", classId.data).maybeSingle(),
      selectAll<{ index_number: string; name: string }>((f, t) =>
        db()
          .from("students")
          .select("index_number, name")
          .eq("class_id", classId.data)
          .order("name")
          .range(f, t),
      ),
    ]);
    const cls = must(clsRes, "load class") as { id: string; name: string } | null;
    if (!cls) return json({ error: "not_found" }, 404);

    students.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.index_number.localeCompare(b.index_number));

    const lines = [
      ["Index / Reference Number", "Full Name", "Status"].map(csvCell).join(","),
      ...students.map((s) => [s.index_number, s.name, "Registered"].map(csvCell).join(",")),
    ];
    const filename = `${slug(cls.name)}-registered-students.csv`;
    return new Response(`\uFEFF${lines.join("\r\n")}\r\n`, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
      },
    });
  }

  const [classesRes, students] = await Promise.all([
    db().from("classes").select("id, name").order("name"),
    selectAll<{ class_id: string; index_number: string; name: string }>((f, t) =>
      db().from("students").select("class_id, index_number, name").order("name").range(f, t),
    ),
  ]);
  const classes = must(classesRes, "load classes") as { id: string; name: string }[];
  const classNameById = new Map(classes.map((x) => [x.id, x.name]));

  students.sort(
    (a, b) =>
      (classNameById.get(a.class_id) ?? "").localeCompare(classNameById.get(b.class_id) ?? "", undefined, { sensitivity: "base" }) ||
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
      a.index_number.localeCompare(b.index_number),
  );

  const lines = [
    ["Class", "Index / Reference Number", "Full Name", "Status"].map(csvCell).join(","),
    ...students.map((s) => [classNameById.get(s.class_id) ?? "Unknown", s.index_number, s.name, "Registered"].map(csvCell).join(",")),
  ];
  return new Response(`\uFEFF${lines.join("\r\n")}\r\n`, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="registered-students.csv"',
      "Cache-Control": "no-store",
    },
  });
}
