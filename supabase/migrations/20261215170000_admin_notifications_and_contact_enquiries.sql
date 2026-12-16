create table if not exists public.contact_enquiries (
  id uuid primary key default gen_random_uuid(),
  submission_key uuid not null unique,
  first_name text not null,
  last_name text not null,
  sender_name text not null,
  email text not null,
  phone text not null default '',
  organization text not null default '',
  service text not null,
  subject text not null,
  message text not null,
  delivery_status text not null default 'pending'
    check (delivery_status in ('pending', 'sent', 'failed')),
  submitted_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists contact_enquiries_submitted_at_idx
  on public.contact_enquiries (submitted_at desc)
  where delivery_status = 'sent';

create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  recipient_user_id uuid not null references public.users(id) on delete cascade,
  notification_type text not null
    check (notification_type in ('consultation_booking', 'contact_enquiry', 'system')),
  source_type text not null
    check (source_type in ('consultation_booking', 'contact_enquiry', 'system')),
  source_id uuid,
  event_key text not null,
  title text not null,
  description text not null default '',
  target_path text not null default '#/notifications',
  created_at timestamptz not null default now(),
  read_at timestamptz,
  unique (recipient_user_id, event_key)
);

create index if not exists notifications_recipient_created_at_idx
  on public.notifications (recipient_user_id, created_at desc);

alter table public.contact_enquiries enable row level security;
alter table public.notifications enable row level security;

revoke all on public.contact_enquiries, public.notifications
  from public, anon, authenticated;

grant select on public.contact_enquiries to authenticated;
grant select on public.notifications to authenticated;
grant update (read_at) on public.notifications to authenticated;
grant all on public.contact_enquiries, public.notifications to service_role;

drop policy if exists contact_enquiries_manager_read on public.contact_enquiries;
create policy contact_enquiries_manager_read
  on public.contact_enquiries
  for select
  using (public.can_manage() and delivery_status = 'sent');

drop policy if exists notifications_recipient_read on public.notifications;
create policy notifications_recipient_read
  on public.notifications
  for select
  using (
    public.can_manage()
    and recipient_user_id = (
      select u.id
      from public.users as u
      where u.authentication_id = auth.uid()
        and u.active
      limit 1
    )
  );

drop policy if exists notifications_recipient_update on public.notifications;
create policy notifications_recipient_update
  on public.notifications
  for update
  using (
    public.can_manage()
    and recipient_user_id = (
      select u.id
      from public.users as u
      where u.authentication_id = auth.uid()
        and u.active
      limit 1
    )
  )
  with check (
    public.can_manage()
    and recipient_user_id = (
      select u.id
      from public.users as u
      where u.authentication_id = auth.uid()
        and u.active
      limit 1
    )
  );

create table if not exists public.contact_submission_rate_limits (
  client_hash text not null,
  window_start timestamptz not null,
  attempts integer not null default 0,
  primary key (client_hash, window_start)
);

alter table public.contact_submission_rate_limits enable row level security;
revoke all on public.contact_submission_rate_limits
  from public, anon, authenticated;

create or replace function public.check_contact_submission_rate_limit(p_client_hash text)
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
    raise exception 'Invalid contact rate-limit key.';
  end if;

  delete from public.contact_submission_rate_limits
  where window_start < now() - interval '1 day';

  insert into public.contact_submission_rate_limits (client_hash, window_start, attempts)
  values (p_client_hash, bucket, 1)
  on conflict (client_hash, window_start)
  do update set attempts = public.contact_submission_rate_limits.attempts + 1
  returning attempts into attempt_count;

  return attempt_count <= 5;
end;
$$;

revoke all on function public.check_contact_submission_rate_limit(text)
  from public, anon, authenticated;
grant execute on function public.check_contact_submission_rate_limit(text)
  to service_role;

create or replace function public.notify_consultation_booking_created()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  type_name text;
  booking_timezone text;
begin
  select ct.name
  into type_name
  from public.consultation_types as ct
  where ct.id = new.consultation_type_id;

  select coalesce(cs.timezone, 'Africa/Accra')
  into booking_timezone
  from public.consultation_settings as cs
  where cs.singleton;

  insert into public.notifications (
    recipient_user_id, notification_type, source_type, source_id, event_key,
    title, description, target_path
  )
  select
    u.id,
    'consultation_booking',
    'consultation_booking',
    new.id,
    'consultation:' || new.id::text,
    'New consultation booking from ' || new.full_name,
    coalesce(type_name, 'Consultation') || ' · ' ||
      to_char(new.starts_at at time zone coalesce(booking_timezone, 'Africa/Accra'), 'DD Mon YYYY, HH24:MI'),
    '#/consultations'
  from public.users as u
  where u.active and u.role in ('super_admin', 'event_admin')
  on conflict (recipient_user_id, event_key) do nothing;

  return new;
end;
$$;

drop trigger if exists consultation_booking_notification on public.consultation_bookings;
create trigger consultation_booking_notification
  after insert on public.consultation_bookings
  for each row execute function public.notify_consultation_booking_created();

create or replace function public.notify_contact_enquiry_delivered()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.delivery_status <> 'sent'
    or (tg_op = 'UPDATE' and old.delivery_status = 'sent') then
    return new;
  end if;

  insert into public.notifications (
    recipient_user_id, notification_type, source_type, source_id, event_key,
    title, description, target_path
  )
  select
    u.id,
    'contact_enquiry',
    'contact_enquiry',
    new.id,
    'contact:' || new.id::text,
    'New contact enquiry from ' || new.sender_name,
    'Subject: ' || new.subject || ' · Received ' ||
      to_char(new.submitted_at at time zone 'UTC', 'DD Mon YYYY, HH24:MI UTC'),
    '#/enquiries/' || new.id::text
  from public.users as u
  where u.active and u.role in ('super_admin', 'event_admin')
  on conflict (recipient_user_id, event_key) do nothing;

  return new;
end;
$$;

drop trigger if exists contact_enquiry_notification on public.contact_enquiries;
create trigger contact_enquiry_notification
  after insert or update of delivery_status on public.contact_enquiries
  for each row execute function public.notify_contact_enquiry_delivered();

create or replace function public.create_admin_system_notification(
  p_event_key text,
  p_title text,
  p_description text,
  p_target_path text default '#/notifications'
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if p_event_key is null or length(p_event_key) not between 1 and 160
    or p_title is null or length(p_title) not between 1 and 200
    or p_description is null or length(p_description) > 1000
    or p_target_path is null or length(p_target_path) > 300 then
    raise exception 'Invalid system notification.';
  end if;

  insert into public.notifications (
    recipient_user_id, notification_type, source_type, event_key,
    title, description, target_path
  )
  select
    u.id,
    'system',
    'system',
    'system:' || p_event_key,
    p_title,
    p_description,
    p_target_path
  from public.users as u
  where u.active and u.role = 'super_admin'
  on conflict (recipient_user_id, event_key) do nothing;
end;
$$;

revoke all on function public.create_admin_system_notification(text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.create_admin_system_notification(text, text, text, text)
  to service_role;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
    and not exists (
      select 1
      from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = 'notifications'
    ) then
    execute 'alter publication supabase_realtime add table public.notifications';
  end if;
end;
$$;
