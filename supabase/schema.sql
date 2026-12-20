-- PsalmsHouse Consultancy: Event Management System (Supabase / PostgreSQL)
-- Run this whole file once in Supabase: SQL Editor > New query > Run.
-- Baseline schema: apply the forward migrations afterwards.
-- Re-running this file does not replace the migrated registration function.

create extension if not exists pgcrypto;

-- ---------- users (administrators) ----------
create table if not exists public.users (
  id uuid primary key default gen_random_uuid(),
  full_name text not null default '',
  email text not null unique,
  role text not null default 'editor' check (role in ('super_admin','event_admin','editor')),
  active boolean not null default true,
  authentication_id uuid unique references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

-- the first person who signs up becomes Super Administrator; everyone after starts as Editor
create or replace function public.handle_new_auth_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.users (full_name, email, role, authentication_id)
  values (coalesce(new.raw_user_meta_data->>'full_name', split_part(new.email,'@',1)), new.email,
          case when (select count(*) from public.users) = 0 then 'super_admin' else 'editor' end, new.id)
  on conflict (email) do update set authentication_id = excluded.authentication_id;
  return new;
end $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_auth_user();

create or replace function public.current_role_name() returns text
language sql stable security definer set search_path = public as $$
  select role from public.users where authentication_id = auth.uid() and active limit 1
$$;
create or replace function public.is_staff() returns boolean
language sql stable security definer set search_path = public as $$ select public.current_role_name() is not null $$;
create or replace function public.can_manage() returns boolean
language sql stable security definer set search_path = public as $$ select public.current_role_name() in ('super_admin','event_admin') $$;
create or replace function public.is_super() returns boolean
language sql stable security definer set search_path = public as $$ select public.current_role_name() = 'super_admin' $$;

-- ---------- categories ----------
create table if not exists public.categories (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  description text not null default ''
);
insert into public.categories (name) values
  ('Workshops'),('Masterclasses'),('Webinars'),('Professional Briefings'),
  ('Training Programmes'),('Conferences'),('Other Events')
on conflict (name) do nothing;

-- ---------- events ----------
create table if not exists public.events (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  slug text not null unique,
  description text not null default '',
  short_description text not null default '',
  category_id uuid references public.categories(id) on delete set null,
  poster_url text,
  organiser text not null default 'PsalmsHouse Consultancy',
  start_datetime timestamptz not null,
  end_datetime timestamptz not null,
  timezone text not null default 'Africa/Accra',
  event_type text not null default 'online' check (event_type in ('online','physical','hybrid')),
  venue text not null default '',
  venue_address text not null default '',
  meeting_platform text not null default '',
  meeting_url text not null default '',
  is_paid boolean not null default false,
  registration_fee numeric(12,2) not null default 0,
  currency text not null default 'GHS',
  registration_url text not null default '',
  registration_deadline timestamptz,
  max_participants integer,
  contact_info text not null default '',
  speaker_name text not null default '',
  speaker_bio text not null default '',
  speaker_photo_url text,
  attachments jsonb not null default '[]'::jsonb,
  -- draft | pending | scheduled | published | cancelled   (past / ongoing / upcoming are computed from the dates)
  status text not null default 'draft' check (status in ('draft','pending','scheduled','published','cancelled')),
  publication_datetime timestamptz,
  source text not null default 'manual' check (source in ('manual','google_calendar')),
  google_calendar_event_id text unique,
  created_by uuid references public.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (end_datetime >= start_datetime)
);
create index if not exists events_status_idx on public.events (status, start_datetime);

create or replace function public.touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;
drop trigger if exists events_touch on public.events;
create trigger events_touch before update on public.events for each row execute function public.touch_updated_at();

-- ---------- event registrations ----------
create table if not exists public.registrations (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  participant_name text not null,
  email text not null,
  phone text not null default '',
  registration_status text not null default 'pending',
  payment_status text not null default 'unpaid',
  payment_reference text unique,
  payment_amount bigint,
  payment_currency text,
  confirmation_sent_at timestamptz,
  confirmation_claimed_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.registrations add column if not exists payment_reference text unique;
alter table public.registrations add column if not exists payment_amount bigint;
alter table public.registrations add column if not exists payment_currency text;
alter table public.registrations add column if not exists confirmation_sent_at timestamptz;
alter table public.registrations add column if not exists confirmation_claimed_at timestamptz;

create table if not exists public.registration_rate_limits (
  client_hash text not null,
  window_start timestamptz not null,
  attempts integer not null default 0,
  primary key (client_hash, window_start)
);
alter table public.registration_rate_limits enable row level security;
revoke all on public.registration_rate_limits from public, anon, authenticated;

create or replace function public.check_event_registration_rate_limit(p_client_hash text)
returns boolean
language plpgsql security definer set search_path = public as $$
declare
  bucket timestamptz := to_timestamp(floor(extract(epoch from now()) / 600) * 600);
  attempt_count integer;
begin
  if p_client_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid rate-limit key.';
  end if;
  delete from public.registration_rate_limits where window_start < now() - interval '1 day';
  insert into public.registration_rate_limits (client_hash, window_start, attempts)
  values (p_client_hash, bucket, 1)
  on conflict (client_hash, window_start)
  do update set attempts = public.registration_rate_limits.attempts + 1
  returning attempts into attempt_count;
  return attempt_count <= 30;
end $$;
revoke all on function public.check_event_registration_rate_limit(text) from public, anon, authenticated;
grant execute on function public.check_event_registration_rate_limit(text) to service_role;

do $install$
begin
if to_regprocedure('public.reserve_event_registration(uuid,text,text,text,jsonb,text,text,uuid)') is null then
execute $definition$
create or replace function public.create_event_registration(
  p_event_id uuid,
  p_participant_name text,
  p_email text,
  p_phone text,
  p_payment_reference text default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  ev public.events%rowtype;
  reg_id uuid;
  amount_subunits bigint;
  normalized_email text := lower(trim(p_email));
  paid boolean;
begin
  if trim(coalesce(p_participant_name, '')) = '' or length(trim(p_participant_name)) > 160 then
    raise exception 'Enter your name.';
  end if;
  if normalized_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]{2,}$' or length(normalized_email) > 254 then
    raise exception 'Enter a valid email address.';
  end if;
  if length(coalesce(p_phone, '')) > 40 then
    raise exception 'Phone number is too long.';
  end if;

  select * into ev from public.events where id = p_event_id for update;
  if not found then
    raise exception 'This event is not open for registration.';
  end if;
  if ev.status = 'cancelled' then
    raise exception 'This event has been cancelled.';
  end if;
  if ev.status not in ('published', 'scheduled') or
     (ev.status = 'scheduled' and ev.publication_datetime > now()) or
     ev.end_datetime < now() then
    raise exception 'This event is not open for registration.';
  end if;
  if ev.registration_deadline is not null and ev.registration_deadline < now() then
    raise exception 'Registration for this event has closed.';
  end if;

  paid := ev.is_paid and ev.registration_fee > 0;
  amount_subunits := case when paid then round(ev.registration_fee * 100)::bigint else null end;
  if paid and coalesce(trim(p_payment_reference), '') = '' then
    raise exception 'A payment reference is required for this event.';
  elsif not paid and p_payment_reference is not null then
    raise exception 'This event does not require payment.';
  end if;

  if exists (
    select 1 from public.registrations
    where event_id = p_event_id and lower(email) = normalized_email
      and (registration_status = 'confirmed' or
           (registration_status = 'pending' and payment_status = 'pending' and created_at > now() - interval '30 minutes'))
  ) then
    raise exception 'This email is already registered for the event.';
  end if;
  if ev.max_participants is not null and (
    select count(*) from public.registrations
    where event_id = p_event_id and
      (registration_status = 'confirmed' or
       (registration_status = 'pending' and payment_status = 'pending' and created_at > now() - interval '30 minutes'))
  ) >= ev.max_participants then
    raise exception 'This event is full.';
  end if;

  insert into public.registrations (
    event_id, participant_name, email, phone, registration_status, payment_status,
    payment_reference, payment_amount, payment_currency
  ) values (
    p_event_id, trim(p_participant_name), normalized_email, trim(coalesce(p_phone, '')),
    case when paid then 'pending' else 'confirmed' end,
    case when paid then 'pending' else 'not_required' end,
    p_payment_reference, amount_subunits, case when paid then ev.currency else null end
  ) returning id into reg_id;

  return jsonb_build_object(
    'registration_id', reg_id,
    'event_id', ev.id,
    'event_title', ev.title,
    'is_paid', paid,
    'amount_subunits', amount_subunits,
    'currency', ev.currency,
    'email', normalized_email
  );
end $$;
$definition$;
end if;
end $install$;
revoke all on function public.create_event_registration(uuid, text, text, text, text) from public, anon, authenticated;
grant execute on function public.create_event_registration(uuid, text, text, text, text) to service_role;

create or replace function public.claim_registration_confirmation(p_registration_id uuid)
returns boolean
language plpgsql security definer set search_path = public as $$
declare
  claimed boolean;
begin
  update public.registrations
  set confirmation_claimed_at = now()
  where id = p_registration_id
    and confirmation_sent_at is null
    and (confirmation_claimed_at is null or confirmation_claimed_at < now() - interval '5 minutes')
  returning true into claimed;
  return coalesce(claimed, false);
end $$;
revoke all on function public.claim_registration_confirmation(uuid) from public, anon, authenticated;
grant execute on function public.claim_registration_confirmation(uuid) to service_role;

-- ---------- Google Calendar connections (Phase 2; server-side only, no public policies) ----------
create table if not exists public.google_calendar_connections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.users(id) on delete cascade,
  google_account_email text,
  calendar_id text,
  encrypted_access_token text,
  encrypted_refresh_token text,
  token_expiry timestamptz,
  sync_token text,
  last_synced_at timestamptz,
  connection_status text not null default 'disconnected'
);

-- ---------- activity logs (written by triggers, so they cannot be skipped from the browser) ----------
create table if not exists public.activity_logs (
  id bigint generated always as identity primary key,
  user_id uuid references public.users(id) on delete set null,
  action text not null,
  entity_type text not null,
  entity_id text,
  details text not null default '',
  "timestamp" timestamptz not null default now()
);

create or replace function public.log_activity() returns trigger
language plpgsql security definer set search_path = public as $$
declare uid uuid; rec record; act text; det text;
begin
  select id into uid from public.users where authentication_id = auth.uid();
  rec := case when tg_op = 'DELETE' then old else new end;
  act := lower(tg_op);
  if tg_table_name = 'events' then
    det := rec.title;
    if tg_op = 'UPDATE' and new.status is distinct from old.status then act := 'status: ' || old.status || ' to ' || new.status; end if;
    insert into public.activity_logs (user_id, action, entity_type, entity_id, details) values (uid, act, 'event', rec.id::text, det);
  elsif tg_table_name = 'categories' then
    insert into public.activity_logs (user_id, action, entity_type, entity_id, details) values (uid, act, 'category', rec.id::text, rec.name);
  elsif tg_table_name = 'users' then
    insert into public.activity_logs (user_id, action, entity_type, entity_id, details) values (uid, act, 'administrator', rec.id::text, rec.email || ' (' || rec.role || ')');
  end if;
  return rec;
end $$;
drop trigger if exists events_log on public.events;
create trigger events_log after insert or update or delete on public.events for each row execute function public.log_activity();
drop trigger if exists categories_log on public.categories;
create trigger categories_log after insert or update or delete on public.categories for each row execute function public.log_activity();
drop trigger if exists users_log on public.users;
create trigger users_log after update or delete on public.users for each row execute function public.log_activity();

-- ---------- row-level security: every permission is enforced here, in the database ----------
alter table public.users enable row level security;
alter table public.categories enable row level security;
alter table public.events enable row level security;
alter table public.registrations enable row level security;
alter table public.google_calendar_connections enable row level security;
alter table public.activity_logs enable row level security;

-- Public pages may read event data and category labels; RLS below limits events
-- to published content. Registration and admin tables remain unavailable to anon.
grant select on public.events, public.categories to anon, authenticated;
grant select on public.events to service_role;

-- users
drop policy if exists users_read on public.users;
create policy users_read on public.users for select using (authentication_id = auth.uid() or public.is_super());
drop policy if exists users_update on public.users;
create policy users_update on public.users for update using (public.is_super()) with check (public.is_super());
drop policy if exists users_delete on public.users;
create policy users_delete on public.users for delete using (public.is_super() and authentication_id <> auth.uid());

-- categories: anyone can read, managers can change
drop policy if exists categories_read on public.categories;
create policy categories_read on public.categories for select using (true);
drop policy if exists categories_write on public.categories;
create policy categories_write on public.categories for all using (public.can_manage()) with check (public.can_manage());

-- events
drop policy if exists events_public_read on public.events;
create policy events_public_read on public.events for select using (
  status in ('published','cancelled') or (status = 'scheduled' and publication_datetime <= now())
);
drop policy if exists events_staff_read on public.events;
create policy events_staff_read on public.events for select using (public.is_staff());
drop policy if exists events_insert on public.events;
create policy events_insert on public.events for insert with check (
  public.can_manage() or (public.current_role_name() = 'editor' and status in ('draft','pending'))
);
drop policy if exists events_update on public.events;
create policy events_update on public.events for update
  using (public.can_manage() or (public.current_role_name() = 'editor' and status in ('draft','pending')))
  with check (public.can_manage() or (public.current_role_name() = 'editor' and status in ('draft','pending')));
drop policy if exists events_delete on public.events;
create policy events_delete on public.events for delete using (public.can_manage());

-- registrations
grant select, update on public.registrations to service_role;
drop policy if exists registrations_read on public.registrations;
create policy registrations_read on public.registrations for select using (public.can_manage());
drop policy if exists registrations_write on public.registrations;
create policy registrations_write on public.registrations for update using (public.can_manage()) with check (public.can_manage());
-- Public registration is written by a Supabase Edge Function using the service role;
-- never grant anonymous inserts or expose the service-role key in the website.

-- activity logs: managers read; nobody writes from the browser (triggers only)
drop policy if exists logs_read on public.activity_logs;
create policy logs_read on public.activity_logs for select using (public.can_manage());

-- google_calendar_connections: no policies on purpose. Only server functions with the service-role key may touch it.

-- ---------- file storage for posters, speaker photos and attachments ----------
insert into storage.buckets (id, name, public) values ('event-media', 'event-media', true)
on conflict (id) do nothing;
drop policy if exists media_read on storage.objects;
create policy media_read on storage.objects for select using (bucket_id = 'event-media');
drop policy if exists media_insert on storage.objects;
create policy media_insert on storage.objects for insert with check (bucket_id = 'event-media' and public.is_staff());
drop policy if exists media_delete on storage.objects;
create policy media_delete on storage.objects for delete using (bucket_id = 'event-media' and public.can_manage());
