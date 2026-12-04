-- Server-side in-progress attempts (drafts) so students can leave and resume seamlessly,
-- and the server can auto-submit expired attempts independently of the student's browser.
-- Run in the Supabase SQL editor, or with `supabase db push`.

create table if not exists public.attempt_drafts (
  id             uuid primary key default gen_random_uuid(),
  activity_id    uuid not null references public.activities(id) on delete cascade,
  week_id        uuid not null references public.weeks(id) on delete cascade,
  class_id       uuid not null,
  index_number   text not null,
  attempt_no     integer not null check (attempt_no >= 1),
  started_at     timestamptz not null default now(),
  expires_at     timestamptz not null,
  answers        jsonb not null default '{}'::jsonb,
  updated_at     timestamptz not null default now(),
  unique (activity_id, index_number, attempt_no),
  foreign key (class_id, index_number)
    references public.students(class_id, index_number) on update cascade on delete cascade
);

create index if not exists attempt_drafts_expires_idx
  on public.attempt_drafts (expires_at);

create index if not exists attempt_drafts_week_student_idx
  on public.attempt_drafts (week_id, index_number);

alter table public.attempt_drafts enable row level security;

revoke all on table public.attempt_drafts from anon, authenticated;
grant select, insert, update, delete on table public.attempt_drafts to service_role;

-- Optional: schedule a 1-minute server-side sweep via pg_cron + pg_net (replace URL and secret):
-- select cron.schedule(
--   'finalize-expired-drafts',
--   '* * * * *',
--   $$select net.http_post(
--     url := 'https://YOUR-SITE.vercel.app/api/cron/finalize',
--     headers := jsonb_build_object('Authorization', 'Bearer YOUR_CRON_SECRET')
--   );$$
-- );

notify pgrst, 'reload schema';
