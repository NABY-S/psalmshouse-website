
-- ============================================================
-- PSALMSHOUSE CONSULTANCY
-- COMPLETE CONSULTATION BOOKING SYSTEM
-- PostgreSQL / Supabase
-- ============================================================

create extension if not exists pgcrypto;
create extension if not exists btree_gist;

-- ============================================================
-- 1. CONSULTATION TYPES
-- ============================================================

create table if not exists public.consultation_types (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  description text not null default '',
  duration_minutes integer not null check (duration_minutes between 15 and 240),
  active boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ============================================================
-- 2. CONSULTATION SETTINGS
-- ============================================================

create table if not exists public.consultation_settings (
  singleton boolean primary key default true check (singleton),
  timezone text not null default 'Africa/Accra',
  approval_mode text not null default 'manual' check (approval_mode = 'manual'),
  booking_notice_hours integer not null default 24
    check (booking_notice_hours between 0 and 720),
  booking_window_days integer not null default 60
    check (booking_window_days between 1 and 365),
  buffer_minutes integer not null default 15
    check (buffer_minutes between 0 and 240),
  administrator_email text not null default 'info@psalmshouse.com',
  updated_at timestamptz not null default now()
);

insert into public.consultation_settings (singleton)
values (true)
on conflict (singleton) do nothing;

-- ============================================================
-- 3. CONSULTATION AVAILABILITY
-- ============================================================

create table if not exists public.consultation_availability (
  id uuid primary key default gen_random_uuid(),
  day_of_week smallint,
  specific_date date,
  start_time time,
  end_time time,
  is_available boolean not null default true,
  created_at timestamptz not null default now(),

  check ((day_of_week is not null) <> (specific_date is not null)),

  check (
    (is_available and start_time is not null
      and end_time is not null and end_time > start_time)
    or
    (not is_available and start_time is null and end_time is null)
  ),

  check (day_of_week is null or day_of_week between 0 and 6)
);

create unique index if not exists consultation_weekly_hours_unique
on public.consultation_availability (day_of_week, start_time, end_time)
where specific_date is null and is_available;

create index if not exists consultation_availability_date_idx
on public.consultation_availability (specific_date)
where specific_date is not null;

create index if not exists consultation_availability_weekday_idx
on public.consultation_availability (day_of_week)
where day_of_week is not null;

-- ============================================================
-- 4. CONSULTATION BOOKINGS
-- ============================================================

create table if not exists public.consultation_bookings (
  id uuid primary key default gen_random_uuid(),

  consultation_type_id uuid not null
    references public.consultation_types(id) on delete restrict,

  full_name text not null
    check (length(full_name) between 2 and 160),

  email text not null
    check (length(email) <= 254),

  phone text not null
    check (length(phone) between 3 and 40),

  organization text not null default ''
    check (length(organization) <= 160),

  topic text not null
    check (length(topic) between 2 and 160),

  description text not null
    check (length(description) between 10 and 3000),

  starts_at timestamptz not null,
  ends_at timestamptz not null,

  duration_minutes integer not null
    check (duration_minutes between 15 and 240),

  buffer_minutes integer not null default 15
    check (buffer_minutes between 0 and 240),

  -- Regular column, NOT a generated column.
  -- A trigger calculates this value automatically.
  blocked_range tstzrange,

  status text not null default 'pending'
    check (
      status in (
        'pending',
        'confirmed',
        'rescheduled',
        'cancelled',
        'completed',
        'rejected'
      )
    ),

  admin_notes text not null default '',
  meeting_url text not null default '',
  google_calendar_event_id text,

  created_by uuid references public.users(id) on delete set null,

  notification_error text not null default '',

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  check (ends_at > starts_at),
  check (length(trim(email)) > 0)
);

-- ============================================================
-- 5. FIX EXISTING GENERATED COLUMN IF PRESENT
-- ============================================================

-- Remove the old exclusion constraint before changing the column.
alter table public.consultation_bookings
drop constraint if exists consultation_bookings_blocked_range_excl;

-- If the old blocked_range is still a generated column,
-- replace it with a normal column.

do $$
begin
  if exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'consultation_bookings'
      and column_name = 'blocked_range'
      and is_generated = 'ALWAYS'
  ) then

    alter table public.consultation_bookings
    drop column blocked_range;

    alter table public.consultation_bookings
    add column blocked_range tstzrange;

  end if;
end;
$$;

-- ============================================================
-- 6. AUTOMATIC BUFFER RANGE TRIGGER
-- ============================================================

create or replace function public.set_consultation_blocked_range()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin

  new.blocked_range := tstzrange(
    new.starts_at - make_interval(mins => new.buffer_minutes),
    new.ends_at + make_interval(mins => new.buffer_minutes),
    '[)'
  );

  return new;

end;
$$;

drop trigger if exists consultation_bookings_blocked_range_trigger
on public.consultation_bookings;

create trigger consultation_bookings_blocked_range_trigger
before insert or update of starts_at, ends_at, buffer_minutes
on public.consultation_bookings
for each row
execute function public.set_consultation_blocked_range();

-- Populate the range for any existing bookings.
update public.consultation_bookings
set blocked_range = tstzrange(
  starts_at - make_interval(mins => buffer_minutes),
  ends_at + make_interval(mins => buffer_minutes),
  '[)'
);

-- ============================================================
-- 7. PREVENT DOUBLE BOOKINGS
-- ============================================================

alter table public.consultation_bookings
add constraint consultation_bookings_blocked_range_excl
exclude using gist (blocked_range with &&)
where (status in ('pending', 'confirmed', 'rescheduled'));

create index if not exists consultation_bookings_start_idx
on public.consultation_bookings (starts_at);

create index if not exists consultation_bookings_status_start_idx
on public.consultation_bookings (status, starts_at);

create index if not exists consultation_bookings_email_idx
on public.consultation_bookings (lower(email), starts_at desc);

-- ============================================================
-- 8. RATE LIMITING
-- ============================================================

create table if not exists public.consultation_rate_limits (
  client_hash text not null,
  window_start timestamptz not null,
  attempts integer not null default 0,
  primary key (client_hash, window_start)
);

alter table public.consultation_rate_limits enable row level security;

revoke all on public.consultation_rate_limits
from public, anon, authenticated;

-- ============================================================
-- 9. AUTOMATIC UPDATED_AT FUNCTION
-- ============================================================

create or replace function public.touch_consultation_updated_at()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists consultation_types_touch
on public.consultation_types;

create trigger consultation_types_touch
before update on public.consultation_types
for each row
execute function public.touch_consultation_updated_at();

drop trigger if exists consultation_settings_touch
on public.consultation_settings;

create trigger consultation_settings_touch
before update on public.consultation_settings
for each row
execute function public.touch_consultation_updated_at();

drop trigger if exists consultation_bookings_touch
on public.consultation_bookings;

create trigger consultation_bookings_touch
before update on public.consultation_bookings
for each row
execute function public.touch_consultation_updated_at();

-- ============================================================
-- 10. DEFAULT CONSULTATION TYPES
-- ============================================================

insert into public.consultation_types
(name, description, duration_minutes, sort_order)
values

(
  'Initial Discovery Call',
  'A focused conversation to understand your needs and identify next steps.',
  30,
  1
),

(
  'Business Consultation',
  'Practical advice tailored to your organization and its priorities.',
  45,
  2
),

(
  'Strategy Session',
  'An in-depth working session for strategic questions and decisions.',
  60,
  3
),

(
  'Follow-up Consultation',
  'Continue a previous discussion and review progress or next steps.',
  30,
  4
)

on conflict (name) do nothing;

-- ============================================================
-- 11. DEFAULT WEEKDAY AVAILABILITY
-- ============================================================

insert into public.consultation_availability
(day_of_week, start_time, end_time)

select
  d,
  '09:00'::time,
  '17:00'::time

from generate_series(1, 5) d

where not exists (
  select 1
  from public.consultation_availability a
  where a.day_of_week = d
    and a.specific_date is null
);

-- ============================================================
-- 12. BOOKING RATE LIMIT FUNCTION
-- ============================================================

create or replace function public.check_consultation_rate_limit(
  p_client_hash text
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare

  bucket timestamptz :=
    to_timestamp(floor(extract(epoch from now()) / 600) * 600);

  attempt_count integer;

begin

  if p_client_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid rate-limit key.';
  end if;

  delete from public.consultation_rate_limits
  where window_start < now() - interval '1 day';

  insert into public.consultation_rate_limits
  (client_hash, window_start, attempts)

  values (p_client_hash, bucket, 1)

  on conflict (client_hash, window_start)

  do update set
    attempts = public.consultation_rate_limits.attempts + 1

  returning attempts into attempt_count;

  return attempt_count <= 8;

end;
$$;

revoke all on function
public.check_consultation_rate_limit(text)
from public, anon, authenticated;

grant execute on function
public.check_consultation_rate_limit(text)
to service_role;

-- ============================================================
-- 13. GET AVAILABLE CONSULTATION SLOTS
-- ============================================================

create or replace function public.get_consultation_slots(
  p_type_id uuid,
  p_date date,
  p_ignore_booking uuid default null
)
returns table (
  starts_at timestamptz,
  ends_at timestamptz
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare

  consultation public.consultation_types%rowtype;
  settings public.consultation_settings%rowtype;
  hours record;

  local_start timestamp;
  local_end timestamp;

  slot_start timestamptz;
  slot_end timestamptz;

begin

  select *
  into consultation
  from public.consultation_types
  where id = p_type_id
    and (active or p_ignore_booking is not null);

  if not found then
    return;
  end if;

  select *
  into settings
  from public.consultation_settings
  where singleton;

  if not found then
    raise exception 'Consultation scheduling is not configured.';
  end if;

  if p_date < (now() at time zone settings.timezone)::date
     or p_date >
       (now() at time zone settings.timezone)::date
       + settings.booking_window_days then
    return;
  end if;

  for hours in

    select a.start_time, a.end_time
    from public.consultation_availability a

    where a.is_available

      and (
        a.specific_date = p_date

        or (
          a.specific_date is null
          and a.day_of_week = extract(dow from p_date)::smallint

          and not exists (
            select 1
            from public.consultation_availability override_day
            where override_day.specific_date = p_date
          )
        )
      )

  loop

    local_start := p_date + hours.start_time;

    local_end :=
      p_date + hours.end_time
      - make_interval(mins => consultation.duration_minutes);

    if local_end < local_start then
      continue;
    end if;

    for slot_start in

      select slot.value at time zone settings.timezone

      from generate_series(
        local_start,
        local_end,
        interval '15 minutes'
      ) as slot(value)

    loop

      slot_end :=
        slot_start + make_interval(mins => consultation.duration_minutes);

      if slot_start <= now()
        + make_interval(hours => settings.booking_notice_hours) then
        continue;
      end if;

      if exists (

        select 1
        from public.consultation_bookings b

        where b.id is distinct from p_ignore_booking

          and b.status in (
            'pending',
            'confirmed',
            'rescheduled'
          )

          and tstzrange(
            slot_start - make_interval(mins => settings.buffer_minutes),
            slot_end + make_interval(mins => settings.buffer_minutes),
            '[)'
          ) && b.blocked_range

      ) then
        continue;
      end if;

      starts_at := slot_start;
      ends_at := slot_end;

      return next;

    end loop;

  end loop;

end;
$$;

revoke all on function
public.get_consultation_slots(uuid, date, uuid)
from public, anon, authenticated;

grant execute on function
public.get_consultation_slots(uuid, date, uuid)
to service_role;

-- ============================================================
-- 14. GET MONTHLY CONSULTATION CALENDAR
-- ============================================================

create or replace function public.get_consultation_calendar(
  p_type_id uuid,
  p_month date
)
returns table (
  bookable_date date,
  slots_count integer
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare

  day date;

  final_day date :=
    (date_trunc('month', p_month::timestamp)
      + interval '1 month - 1 day')::date;

  amount integer;

begin

  if p_month <> date_trunc('month', p_month::timestamp)::date then
    raise exception 'Choose the first day of a month.';
  end if;

  for day in

    select generate_series(
      p_month,
      final_day,
      interval '1 day'
    )::date

  loop

    select count(*)
    into amount

    from public.get_consultation_slots(p_type_id, day);

    if amount > 0 then

      bookable_date := day;
      slots_count := amount;

      return next;

    end if;

  end loop;

end;
$$;

revoke all on function
public.get_consultation_calendar(uuid, date)
from public, anon, authenticated;

grant execute on function
public.get_consultation_calendar(uuid, date)
to service_role;

-- ============================================================
-- 15. CREATE CONSULTATION BOOKING
-- ============================================================

create or replace function public.create_consultation_booking(
  p_consultation_type_id uuid,
  p_full_name text,
  p_email text,
  p_phone text,
  p_organization text,
  p_topic text,
  p_description text,
  p_starts_at timestamptz
)
returns public.consultation_bookings
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare

  consultation public.consultation_types%rowtype;
  settings public.consultation_settings%rowtype;
  booking public.consultation_bookings%rowtype;

  normalized_email text :=
    lower(trim(coalesce(p_email, '')));

  local_date date;

begin

  if length(trim(coalesce(p_full_name, ''))) not between 2 and 160 then
    raise exception 'Enter your full name.';
  end if;

  if normalized_email !~
    '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]{2,}$'
    or length(normalized_email) > 254 then
    raise exception 'Enter a valid email address.';
  end if;

  if length(trim(coalesce(p_phone, ''))) not between 3 and 40 then
    raise exception 'Enter a valid phone number.';
  end if;

  if length(trim(coalesce(p_organization, ''))) > 160 then
    raise exception 'Organization must be 160 characters or fewer.';
  end if;

  if length(trim(coalesce(p_topic, ''))) not between 2 and 160 then
    raise exception 'Enter a consultation topic.';
  end if;

  if length(trim(coalesce(p_description, ''))) not between 10 and 3000 then
    raise exception 'Description must be between 10 and 3000 characters.';
  end if;

  if p_starts_at is null then
    raise exception 'Choose an available appointment time.';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(normalized_email, 0)
  );

  select *
  into consultation
  from public.consultation_types
  where id = p_consultation_type_id
    and active;

  if not found then
    raise exception 'Choose an available consultation type.';
  end if;

  select *
  into settings
  from public.consultation_settings
  where singleton;

  if not found then
    raise exception 'Consultation scheduling is not configured.';
  end if;

  local_date :=
    (p_starts_at at time zone settings.timezone)::date;

  if exists (

    select 1
    from public.consultation_bookings b

    where lower(b.email) = normalized_email

      and (b.starts_at at time zone settings.timezone)::date = local_date

      and b.status in (
        'pending',
        'confirmed',
        'rescheduled'
      )

  ) then

    raise exception
      'You already have an active booking for this date. Contact us if you need to change it.';

  end if;

  if not exists (

    select 1
    from public.get_consultation_slots(
      p_consultation_type_id,
      local_date
    ) s

    where s.starts_at = p_starts_at

  ) then

    raise exception
      'That appointment time is no longer available. Please choose another slot.';

  end if;

  insert into public.consultation_bookings (

    consultation_type_id,
    full_name,
    email,
    phone,
    organization,
    topic,
    description,
    starts_at,
    ends_at,
    duration_minutes,
    buffer_minutes,
    status

  )

  values (

    p_consultation_type_id,
    trim(p_full_name),
    normalized_email,
    trim(p_phone),
    trim(coalesce(p_organization, '')),
    trim(p_topic),
    trim(p_description),
    p_starts_at,
    p_starts_at + make_interval(mins => consultation.duration_minutes),
    consultation.duration_minutes,
    settings.buffer_minutes,
    'pending'

  )

  returning * into booking;

  return booking;

end;
$$;

revoke all on function
public.create_consultation_booking(
  uuid, text, text, text, text, text, text, timestamptz
)
from public, anon, authenticated;

grant execute on function
public.create_consultation_booking(
  uuid, text, text, text, text, text, text, timestamptz
)
to service_role;

-- ============================================================
-- 16. RESCHEDULE CONSULTATION BOOKING
-- ============================================================

create or replace function public.reschedule_consultation_booking(
  p_booking_id uuid,
  p_starts_at timestamptz
)
returns public.consultation_bookings
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare

  booking public.consultation_bookings%rowtype;
  consultation public.consultation_types%rowtype;
  settings public.consultation_settings%rowtype;

  local_date date;

begin

  select *
  into booking
  from public.consultation_bookings
  where id = p_booking_id
  for update;

  if not found
    or booking.status not in (
      'pending',
      'confirmed',
      'rescheduled'
    ) then

    raise exception 'This booking cannot be rescheduled.';

  end if;

  select *
  into consultation
  from public.consultation_types
  where id = booking.consultation_type_id
    and active;

  if not found then
    raise exception 'Consultation type is unavailable.';
  end if;

  select *
  into settings
  from public.consultation_settings
  where singleton;

  if not found then
    raise exception 'Consultation scheduling is not configured.';
  end if;

  local_date :=
    (p_starts_at at time zone settings.timezone)::date;

  if not exists (

    select 1
    from public.get_consultation_slots(
      booking.consultation_type_id,
      local_date,
      booking.id
    ) s

    where s.starts_at = p_starts_at

  ) then

    raise exception
      'That appointment time is not available. Choose another slot.';

  end if;

  update public.consultation_bookings

  set
    starts_at = p_starts_at,
    ends_at = p_starts_at
      + make_interval(mins => consultation.duration_minutes),
    duration_minutes = consultation.duration_minutes,
    buffer_minutes = settings.buffer_minutes,
    status = 'rescheduled'

  where id = booking.id

  returning * into booking;

  return booking;

end;
$$;

revoke all on function
public.reschedule_consultation_booking(uuid, timestamptz)
from public, anon, authenticated;

grant execute on function
public.reschedule_consultation_booking(uuid, timestamptz)
to service_role;

-- ============================================================
-- 17. ENABLE ROW LEVEL SECURITY
-- ============================================================

alter table public.consultation_types
enable row level security;

alter table public.consultation_settings
enable row level security;

alter table public.consultation_availability
enable row level security;

alter table public.consultation_bookings
enable row level security;

-- ============================================================
-- 18. TABLE PERMISSIONS
-- ============================================================

grant select on public.consultation_types
to anon, authenticated;

grant select, insert, update, delete
on public.consultation_types
to authenticated;

grant select on public.consultation_settings
to authenticated;

grant update on public.consultation_settings
to authenticated;

grant select, insert, update, delete
on public.consultation_availability
to authenticated;

grant select, update
on public.consultation_bookings
to authenticated;

grant all on
public.consultation_types,
public.consultation_settings,
public.consultation_availability,
public.consultation_bookings
to service_role;

-- ============================================================
-- 19. ROW LEVEL SECURITY POLICIES
-- ============================================================

drop policy if exists consultation_types_public_read
on public.consultation_types;

create policy consultation_types_public_read
on public.consultation_types
for select
using (
  active or public.can_manage()
);

drop policy if exists consultation_types_manager_write
on public.consultation_types;

create policy consultation_types_manager_write
on public.consultation_types
for all
using (public.can_manage())
with check (public.can_manage());

drop policy if exists consultation_settings_public_read
on public.consultation_settings;

create policy consultation_settings_public_read
on public.consultation_settings
for select
using (public.can_manage());

drop policy if exists consultation_settings_manager_write
on public.consultation_settings;

create policy consultation_settings_manager_write
on public.consultation_settings
for update
using (public.can_manage())
with check (public.can_manage());

drop policy if exists consultation_availability_manager
on public.consultation_availability;

create policy consultation_availability_manager
on public.consultation_availability
for all
using (public.can_manage())
with check (public.can_manage());

drop policy if exists consultation_bookings_manager_read
on public.consultation_bookings;

create policy consultation_bookings_manager_read
on public.consultation_bookings
for select
using (public.can_manage());

drop policy if exists consultation_bookings_manager_update
on public.consultation_bookings;

create policy consultation_bookings_manager_update
on public.consultation_bookings
for update
using (public.can_manage())
with check (public.can_manage());

-- ============================================================
-- END OF PSALMSHOUSE CONSULTATION BOOKING SYSTEM
-- ============================================================
