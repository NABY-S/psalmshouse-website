BEGIN;

CREATE OR REPLACE FUNCTION public.record_verified_event_payment(
  p_reference text,
  p_transaction_id text,
  p_amount bigint,
  p_currency text,
  p_email text,
  p_environment text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  initial_registration public.registrations%rowtype;
  registration public.registrations%rowtype;
  payment public.event_payments%rowtype;
  ev public.events%rowtype;
  occupied bigint;
  needs_review boolean := false;
  legacy_confirmed boolean;
BEGIN
  IF COALESCE(trim(p_transaction_id), '') = '' OR p_environment IS NULL
     OR p_environment NOT IN ('test', 'live') THEN
    RAISE EXCEPTION 'Invalid verified transaction details.';
  END IF;
  SELECT * INTO initial_registration FROM public.registrations WHERE payment_reference = p_reference;
  IF NOT FOUND THEN RAISE EXCEPTION 'No registration was found for this payment.'; END IF;

  IF initial_registration.event_id IS NOT NULL THEN
    SELECT * INTO ev FROM public.events WHERE id = initial_registration.event_id FOR UPDATE;
  END IF;
  SELECT * INTO registration FROM public.registrations WHERE id = initial_registration.id FOR UPDATE;
  SELECT * INTO payment FROM public.event_payments WHERE provider_reference = p_reference FOR UPDATE;
  IF NOT FOUND OR payment.registration_id <> registration.id THEN
    RAISE EXCEPTION 'Payment ledger does not match the registration.';
  END IF;
  IF payment.amount IS DISTINCT FROM p_amount OR payment.currency IS DISTINCT FROM p_currency
     OR payment.payer_email IS DISTINCT FROM lower(trim(p_email))
     OR (payment.environment <> 'unknown' AND payment.environment IS DISTINCT FROM p_environment)
     OR (payment.provider_transaction_id IS NOT NULL AND payment.provider_transaction_id <> p_transaction_id) THEN
    RAISE EXCEPTION 'Verified payment details do not match the registration.';
  END IF;
  IF payment.status IN ('successful', 'partially_refunded', 'refunded', 'review_required')
     AND payment.verified_at IS NOT NULL THEN
    RETURN jsonb_build_object(
      'registration_id', registration.id, 'status', payment.status,
      'confirmed', registration.registration_status = 'confirmed'
        AND payment.status IN ('successful', 'partially_refunded'), 'existing', true
    );
  END IF;

  legacy_confirmed := payment.status IN ('successful', 'review_required') AND payment.verified_at IS NULL
    AND registration.registration_status = 'confirmed' AND registration.payment_status = 'paid';
  IF legacy_confirmed THEN
    needs_review := false;
  ELSIF ev.id IS NULL OR registration.event_id IS DISTINCT FROM ev.id
     OR ev.status = 'cancelled' OR ev.end_datetime < now()
     OR registration.registration_status <> 'pending'
     OR registration.payment_status <> 'pending'
     OR EXISTS (
       SELECT 1 FROM public.registrations AS r
       WHERE r.event_id = registration.event_id AND r.id <> registration.id
         AND lower(r.email) = lower(registration.email)
         AND r.registration_status = 'confirmed'
     ) THEN
    needs_review := true;
  ELSE
    SELECT COALESCE(sum(r.attendee_count), 0) INTO occupied
    FROM public.registrations AS r
    WHERE r.event_id = ev.id AND r.id <> registration.id
      AND (r.registration_status = 'confirmed'
        OR (r.registration_status = 'pending' AND r.payment_status = 'pending'
          AND COALESCE(r.reservation_expires_at, r.created_at + interval '30 minutes') > now()));
    needs_review := ev.max_participants IS NOT NULL
      AND occupied + registration.attendee_count > ev.max_participants;
  END IF;

  UPDATE public.event_payments
  SET status = CASE WHEN needs_review THEN 'review_required' ELSE 'successful' END,
      provider_transaction_id = p_transaction_id,
      environment = CASE WHEN environment = 'unknown' THEN p_environment ELSE environment END,
      verified_at = now(), updated_at = now()
  WHERE id = payment.id;
  IF NOT needs_review THEN
    UPDATE public.registrations SET payment_status = 'paid', registration_status = 'confirmed'
    WHERE id = registration.id;
  END IF;
  INSERT INTO public.event_payment_audit (payment_id, registration_id, action, details)
  VALUES (
    payment.id, registration.id, 'payment_verified',
    jsonb_build_object('provider_transaction_id', p_transaction_id,
                       'status', CASE WHEN needs_review THEN 'review_required' ELSE 'successful' END)
  );
  RETURN jsonb_build_object(
    'registration_id', registration.id,
    'status', CASE WHEN needs_review THEN 'review_required' ELSE 'successful' END,
    'confirmed', NOT needs_review, 'existing', false
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.record_event_payment_initialization_failure(p_reference text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  registration public.registrations%rowtype;
  payment public.event_payments%rowtype;
BEGIN
  SELECT * INTO registration FROM public.registrations
  WHERE payment_reference = p_reference FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Registration not found.'; END IF;
  SELECT * INTO payment FROM public.event_payments
  WHERE provider_reference = p_reference AND registration_id = registration.id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payment ledger does not match the registration.'; END IF;
  IF payment.status <> 'pending' OR registration.payment_status <> 'pending'
     OR registration.registration_status <> 'pending' THEN
    RAISE EXCEPTION 'Payment initialization status requires reconciliation.';
  END IF;
  UPDATE public.event_payments SET status = 'failed', updated_at = now() WHERE id = payment.id;
  UPDATE public.registrations SET payment_status = 'failed', registration_status = 'cancelled'
  WHERE id = registration.id;
  INSERT INTO public.event_payment_audit (payment_id, registration_id, action)
  VALUES (payment.id, registration.id, 'payment_initialization_failed');
END;
$$;

REVOKE ALL ON FUNCTION public.record_verified_event_payment(text, text, bigint, text, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_event_payment_initialization_failure(text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_verified_event_payment(text, text, bigint, text, text, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.record_event_payment_initialization_failure(text) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
