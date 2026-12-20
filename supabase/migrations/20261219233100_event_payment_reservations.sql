BEGIN;

ALTER TABLE public.registrations
  ADD COLUMN IF NOT EXISTS registration_request_id uuid;

CREATE UNIQUE INDEX registrations_request_id_uidx
  ON public.registrations (registration_request_id)
  WHERE registration_request_id IS NOT NULL;

CREATE UNIQUE INDEX event_payments_provider_transaction_uidx
  ON public.event_payments (provider, environment, provider_transaction_id)
  WHERE provider_transaction_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.protect_registration_request_id()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.registration_request_id IS DISTINCT FROM OLD.registration_request_id THEN
    RAISE EXCEPTION 'Registration request IDs can only be changed by the payment service.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER registrations_protect_request_id
BEFORE UPDATE ON public.registrations
FOR EACH ROW EXECUTE FUNCTION public.protect_registration_request_id();

-- Retain historical payment references without claiming a verification date.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.registrations
    WHERE (payment_status IN ('paid', 'partially_refunded', 'refunded') AND payment_reference IS NULL)
      OR (payment_reference IS NOT NULL
      AND (payment_amount IS NULL OR payment_amount <= 0 OR payment_currency IS NULL
           OR NULLIF(trim(payment_reference), '') IS NULL
           OR NULLIF(trim(payment_currency), '') IS NULL
           OR NULLIF(trim(email), '') IS NULL OR NULLIF(trim(participant_name), '') IS NULL
           OR event_id_snapshot IS NULL OR event_title_snapshot IS NULL))
  ) THEN
    RAISE EXCEPTION 'Existing payment records have incomplete amounts, currency, or event identity; review before migration.';
  END IF;
END;
$$;

INSERT INTO public.event_payments (
  registration_id, event_id_snapshot, event_title_snapshot, provider_reference, payer_email, payer_name,
  environment, amount, currency, status, created_at, updated_at
)
SELECT id, event_id_snapshot, event_title_snapshot, payment_reference, lower(trim(email)), trim(participant_name),
       'unknown', payment_amount, payment_currency,
       CASE
         WHEN payment_status = 'paid' AND registration_status = 'confirmed' THEN 'review_required'
         WHEN payment_status = 'pending' THEN 'pending'
         WHEN payment_status = 'failed' THEN 'failed'
         ELSE 'review_required'
       END,
       created_at, created_at
FROM public.registrations
WHERE payment_reference IS NOT NULL;

CREATE OR REPLACE FUNCTION public.reserve_event_registration(
  p_event_id uuid,
  p_participant_name text,
  p_email text,
  p_phone text,
  p_attendees jsonb,
  p_payment_reference text,
  p_environment text,
  p_request_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  ev public.events%rowtype;
  existing public.registrations%rowtype;
  attendee jsonb;
  quantity integer;
  occupied bigint;
  reg_id uuid;
  paid boolean;
  amount_subunits bigint;
  normalized_email text := lower(trim(COALESCE(p_email, '')));
BEGIN
  IF trim(COALESCE(p_participant_name, '')) = '' OR length(trim(p_participant_name)) > 160
     OR normalized_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]{2,}$'
     OR length(normalized_email) > 254 OR length(COALESCE(p_phone, '')) > 40 THEN
    RAISE EXCEPTION 'Invalid registration details.';
  END IF;
  IF jsonb_typeof(p_attendees) IS DISTINCT FROM 'array' OR jsonb_array_length(p_attendees) < 1 THEN
    RAISE EXCEPTION 'Provide at least one attendee.';
  END IF;
  quantity := jsonb_array_length(p_attendees);
  FOR attendee IN SELECT value FROM jsonb_array_elements(p_attendees) LOOP
    IF jsonb_typeof(attendee) <> 'object'
       OR length(trim(COALESCE(attendee->>'name', ''))) NOT BETWEEN 1 AND 160
       OR length(trim(COALESCE(attendee->>'email', ''))) > 254
       OR lower(trim(COALESCE(attendee->>'email', ''))) !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]{2,}$' THEN
      RAISE EXCEPTION 'Enter a valid name and email for each attendee.';
    END IF;
  END LOOP;

  SELECT * INTO ev FROM public.events WHERE id = p_event_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'This event is not open for registration.'; END IF;

  IF p_request_id IS NOT NULL THEN
    SELECT * INTO existing FROM public.registrations WHERE registration_request_id = p_request_id;
    IF FOUND THEN
      IF existing.event_id_snapshot IS DISTINCT FROM p_event_id
         OR lower(existing.email) <> normalized_email
         OR existing.participant_name IS DISTINCT FROM trim(p_participant_name)
         OR existing.phone IS DISTINCT FROM trim(COALESCE(p_phone, ''))
         OR existing.attendee_count <> quantity
         OR EXISTS (
           SELECT full_name, email, count(*) FROM public.event_attendees
           WHERE registration_id = existing.id
           GROUP BY full_name, email
           EXCEPT
           SELECT trim(value->>'name'), lower(trim(value->>'email')), count(*)
           FROM jsonb_array_elements(p_attendees)
           GROUP BY trim(value->>'name'), lower(trim(value->>'email'))
         ) THEN
        RAISE EXCEPTION 'This registration request does not match the original request.';
      END IF;
      IF existing.payment_reference IS NOT NULL AND (
        existing.registration_status <> 'pending' OR existing.payment_status <> 'pending'
        OR existing.reservation_expires_at IS NULL OR existing.reservation_expires_at <= now()
        OR ev.status NOT IN ('published', 'scheduled') OR ev.end_datetime < now()
        OR NOT EXISTS (
          SELECT 1 FROM public.event_payments
          WHERE registration_id = existing.id AND provider_reference = existing.payment_reference
            AND status IN ('pending', 'processing') AND environment = p_environment
        )
      ) THEN
        RAISE EXCEPTION 'This reservation cannot be reused; start a new registration.';
      END IF;
      RETURN jsonb_build_object(
        'registration_id', existing.id, 'event_id', existing.event_id_snapshot,
        'event_title', existing.event_title_snapshot, 'is_paid', existing.payment_reference IS NOT NULL,
        'amount_subunits', existing.payment_amount, 'currency', existing.payment_currency,
        'email', existing.email, 'payment_reference', existing.payment_reference,
        'reservation_expires_at', existing.reservation_expires_at, 'existing', true
      );
    END IF;
  END IF;

  IF ev.status = 'cancelled'
     OR ev.status NOT IN ('published', 'scheduled')
     OR (ev.status = 'scheduled' AND ev.publication_datetime > now())
     OR ev.end_datetime < now()
     OR (ev.registration_deadline IS NOT NULL AND ev.registration_deadline < now()) THEN
    RAISE EXCEPTION 'This event is not open for registration.';
  END IF;
  paid := ev.is_paid AND ev.registration_fee > 0;
  IF paid AND (COALESCE(trim(p_payment_reference), '') = ''
               OR p_environment NOT IN ('test', 'live', 'unknown')) THEN
    RAISE EXCEPTION 'A payment reference and environment are required.';
  ELSIF NOT paid AND p_payment_reference IS NOT NULL THEN
    RAISE EXCEPTION 'This event does not require payment.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.registrations
    WHERE event_id = p_event_id AND lower(email) = normalized_email
      AND (registration_status = 'confirmed'
        OR (registration_status = 'pending' AND payment_status = 'pending'
            AND COALESCE(reservation_expires_at, created_at + interval '30 minutes') > now()))
  ) THEN
    RAISE EXCEPTION 'This email is already registered for the event.';
  END IF;

  SELECT COALESCE(sum(attendee_count), 0) INTO occupied
  FROM public.registrations
  WHERE event_id = p_event_id
    AND (registration_status = 'confirmed'
      OR (registration_status = 'pending' AND payment_status = 'pending'
          AND COALESCE(reservation_expires_at, created_at + interval '30 minutes') > now()));
  IF ev.max_participants IS NOT NULL AND occupied + quantity > ev.max_participants THEN
    RAISE EXCEPTION 'This event does not have enough available places.';
  END IF;

  amount_subunits := CASE WHEN paid THEN round(ev.registration_fee * 100)::bigint * quantity ELSE NULL END;
  INSERT INTO public.registrations (
    event_id, participant_name, email, phone, registration_status, payment_status,
    payment_reference, payment_amount, payment_currency, attendee_count,
    reservation_expires_at, registration_request_id
  ) VALUES (
    p_event_id, trim(p_participant_name), normalized_email, trim(COALESCE(p_phone, '')),
    CASE WHEN paid THEN 'pending' ELSE 'confirmed' END,
    CASE WHEN paid THEN 'pending' ELSE 'not_required' END,
    p_payment_reference, amount_subunits, CASE WHEN paid THEN ev.currency ELSE NULL END,
    quantity, CASE WHEN paid THEN now() + interval '15 minutes' ELSE NULL END, p_request_id
  ) RETURNING id INTO reg_id;

  INSERT INTO public.event_attendees (registration_id, full_name, email)
  SELECT reg_id, trim(value->>'name'), lower(trim(value->>'email'))
  FROM jsonb_array_elements(p_attendees);

  IF paid THEN
    INSERT INTO public.event_payments (
      registration_id, event_id_snapshot, event_title_snapshot, provider_reference, payer_email, payer_name,
      environment, amount, currency, status
    ) VALUES (
      reg_id, ev.id, ev.title, p_payment_reference, normalized_email, trim(p_participant_name),
      p_environment, amount_subunits, ev.currency, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'registration_id', reg_id, 'event_id', ev.id, 'event_title', ev.title,
    'is_paid', paid, 'amount_subunits', amount_subunits, 'currency', ev.currency,
    'email', normalized_email, 'payment_reference', p_payment_reference,
    'reservation_expires_at', CASE WHEN paid THEN now() + interval '15 minutes' ELSE NULL END,
    'existing', false
  );
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_event_registration(uuid, text, text, text, jsonb, text, text, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_event_registration(uuid, text, text, text, jsonb, text, text, uuid)
  TO service_role;

-- Keep the existing function signature available for older deployed clients.
CREATE OR REPLACE FUNCTION public.create_event_registration(
  p_event_id uuid,
  p_participant_name text,
  p_email text,
  p_phone text,
  p_payment_reference text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.reserve_event_registration(
    p_event_id, p_participant_name, p_email, p_phone,
    jsonb_build_array(jsonb_build_object('name', p_participant_name, 'email', p_email)),
    p_payment_reference, 'unknown', NULL
  )
$$;

REVOKE ALL ON FUNCTION public.create_event_registration(uuid, text, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_event_registration(uuid, text, text, text, text)
  TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
