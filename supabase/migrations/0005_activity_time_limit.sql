-- Allow an optional per-activity time limit (in minutes) that starts counting down when a student clicks Start.
-- Run in the Supabase SQL editor, or with `supabase db push`.

alter table public.activities
  add column if not exists time_limit_minutes integer
  check (time_limit_minutes is null or time_limit_minutes between 1 and 480);

-- Speed up looking up a student's first start timestamp for a timed activity.
create index if not exists access_events_activity_start_idx
  on public.access_events (activity_id, index_number, created_at asc)
  where event = 'start' and allowed = true;

notify pgrst, 'reload schema';
