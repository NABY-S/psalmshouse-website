-- Add one-time, client-authorized consultation cancellation.
alter table public.consultation_bookings
  add column if not exists cancellation_token_hash text;

alter table public.consultation_bookings
  add constraint consultation_bookings_cancellation_token_hash_format
  check (
    cancellation_token_hash is null
    or cancellation_token_hash ~ '^[0-9a-f]{64}$'
  );

create unique index if not exists consultation_bookings_cancellation_token_hash_uidx
  on public.consultation_bookings (cancellation_token_hash)
  where cancellation_token_hash is not null;

create or replace function public.create_consultation_booking_with_cancellation(
  p_consultation_type_id uuid,
  p_full_name text,
  p_email text,
  p_phone text,
  p_organization text,
  p_topic text,
  p_description text,
  p_starts_at timestamptz,
  p_cancellation_token_hash text
)
returns public.consultation_bookings
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  booking public.consultation_bookings%rowtype;
begin
  if p_cancellation_token_hash is null
    or p_cancellation_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'A valid cancellation token hash is required.';
  end if;

  booking := public.create_consultation_booking(
    p_consultation_type_id,
    p_full_name,
    p_email,
    p_phone,
    p_organization,
    p_topic,
    p_description,
    p_starts_at
  );

  update public.consultation_bookings as saved
  set cancellation_token_hash = p_cancellation_token_hash
  where saved.id = booking.id
  returning saved.* into booking;

  return booking;
end;
$$;

revoke all on function public.create_consultation_booking_with_cancellation(
  uuid, text, text, text, text, text, text, timestamptz, text
)
  from public, anon, authenticated;

grant execute on function public.create_consultation_booking_with_cancellation(
  uuid, text, text, text, text, text, text, timestamptz, text
)
  to service_role;

create or replace function public.cancel_consultation_booking(p_token_hash text)
returns table (
  booking_id uuid,
  consultation_type_id uuid,
  full_name text,
  email text,
  phone text,
  topic text,
  description text,
  starts_at timestamptz
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    return;
  end if;

  return query
  update public.consultation_bookings as booking
  set
    status = 'cancelled',
    cancellation_token_hash = null
  where booking.cancellation_token_hash = p_token_hash
    and booking.status in ('pending', 'confirmed', 'rescheduled')
    and booking.starts_at > clock_timestamp()
  returning
    booking.id,
    booking.consultation_type_id,
    booking.full_name,
    booking.email,
    booking.phone,
    booking.topic,
    booking.description,
    booking.starts_at;
end;
$$;

revoke all on function public.cancel_consultation_booking(text)
  from public, anon, authenticated;

grant execute on function public.cancel_consultation_booking(text)
  to service_role;
