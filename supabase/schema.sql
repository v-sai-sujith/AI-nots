-- TabNote AI Supabase Schema
-- Run this in your Supabase SQL Editor to create or migrate tables.

create extension if not exists "pgcrypto";

create table if not exists public.tab_sessions (
  id uuid primary key default gen_random_uuid(),
  title text not null default 'Untitled Session',
  session_type text not null default 'meeting' check (session_type in ('meeting', 'chat', 'document')),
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
  visual_summary text,
  audio_transcript text,
  combined_summary text,
  source_type text not null default 'tab',
  is_pinned boolean not null default false,
  captured_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

-- Ensure columns exist if tables were created from an older schema
alter table public.tab_sessions
  add column if not exists target_chat_filter text,
  add column if not exists updated_at timestamptz not null default now();

alter table public.tab_sessions drop constraint if exists tab_sessions_session_type_check;
alter table public.tab_sessions
  add constraint tab_sessions_session_type_check
  check (session_type in ('meeting', 'chat', 'document'));

alter table public.tab_logs
  add column if not exists timestamp_label text not null default '',
  add column if not exists visual_summary text,
  add column if not exists audio_transcript text,
  add column if not exists combined_summary text,
  add column if not exists source_type text not null default 'tab',
  add column if not exists is_pinned boolean not null default false,
  add column if not exists captured_at timestamptz not null default now(),
  add column if not exists created_at timestamptz not null default now();

create index if not exists idx_tab_logs_session_captured
  on public.tab_logs(session_id, captured_at asc);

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
