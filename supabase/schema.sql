-- TabNote AI Supabase Schema
-- Run this in your Supabase SQL Editor if the tables do not exist yet.

create extension if not exists "pgcrypto";

create table if not exists public.tab_sessions (
  id uuid primary key default gen_random_uuid(),
  title text not null default 'Untitled Session',
  session_type text not null default 'meeting' check (session_type in ('meeting', 'chat')),
  target_chat_filter text,
  status text not null default 'recording',
  final_note jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.tab_logs (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.tab_sessions(id) on delete cascade,
  timestamp_label text not null default '',
  visual_content text,
  audio_transcript text,
  combined_summary text,
  is_pinned boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists idx_tab_logs_session_created
  on public.tab_logs(session_id, created_at asc);

-- Enable permissive RLS policies for anon key usage (adjust for production auth as needed)
alter table public.tab_sessions enable row level security;
alter table public.tab_logs enable row level security;

drop policy if exists "Allow all on tab_sessions" on public.tab_sessions;
create policy "Allow all on tab_sessions"
  on public.tab_sessions for all
  using (true)
  with check (true);

drop policy if exists "Allow all on tab_logs" on public.tab_logs;
create policy "Allow all on tab_logs"
  on public.tab_logs for all
  using (true)
  with check (true);
