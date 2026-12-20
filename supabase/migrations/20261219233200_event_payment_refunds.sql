BEGIN;

CREATE UNIQUE INDEX event_refunds_provider_refund_id_uidx
  ON public.event_refunds (environment, provider_refund_id)
  WHERE provider_refund_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.request_event_refund(
  p_payment_id uuid,
  p_amount bigint,
  p_reason text,
  p_reference text,
  p_actor_auth_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  payment public.event_payments%rowtype;
  existing public.event_refunds%rowtype;
  actor_id uuid;
  refunded bigint;
  remaining bigint;
  refund_id uuid;
  kind text;
BEGIN
  SELECT id INTO actor_id FROM public.users
  WHERE authentication_id = p_actor_auth_id AND active AND role = 'super_admin';
  IF actor_id IS NULL THEN RAISE EXCEPTION 'Only an active Super Admin can initiate refunds.'; END IF;
  IF p_amount IS NULL OR p_amount <= 0
     OR length(trim(COALESCE(p_reason, ''))) NOT BETWEEN 1 AND 1000
     OR COALESCE(p_reference, '') !~ '^[A-Za-z0-9_-]{8,64}$' THEN
    RAISE EXCEPTION 'Invalid refund request.';
  END IF;

  SELECT * INTO payment FROM public.event_payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payment not found.'; END IF;
  SELECT * INTO existing FROM public.event_refunds WHERE provider_reference = p_reference;
  IF FOUND THEN
    IF existing.payment_id <> p_payment_id OR existing.amount <> p_amount
       OR existing.initiator_auth_id <> p_actor_auth_id
       OR existing.reason <> trim(p_reason) THEN
      RAISE EXCEPTION 'Refund reference is already used by another request.';
    END IF;
    RETURN jsonb_build_object(
      'refund_id', existing.id, 'reference', existing.provider_reference,
      'amount', existing.amount, 'refund_type', existing.refund_type,
      'status', existing.status, 'existing', true
    );
  END IF;
  IF payment.status NOT IN ('successful', 'partially_refunded', 'review_required') OR payment.verified_at IS NULL THEN
    RAISE EXCEPTION 'This payment is not available for a refund.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.event_refunds
    WHERE payment_id = p_payment_id
      AND status IN ('requested', 'pending', 'processing', 'needs_attention')
  ) THEN
    RAISE EXCEPTION 'Another refund is still unresolved; reconcile it before requesting another.';
  END IF;
  SELECT COALESCE(sum(amount), 0) INTO refunded FROM public.event_refunds
  WHERE payment_id = p_payment_id AND status = 'processed';
  remaining := payment.amount - refunded;
  IF p_amount > remaining THEN RAISE EXCEPTION 'Refund exceeds the remaining refundable balance.'; END IF;
  kind := CASE WHEN p_amount = remaining THEN 'full' ELSE 'partial' END;

  INSERT INTO public.event_refunds (
    payment_id, environment, provider_reference, amount, refund_type, reason, status,
    initiated_by, initiator_auth_id
  ) VALUES (
    p_payment_id, payment.environment, p_reference, p_amount, kind, trim(p_reason), 'requested',
    actor_id, p_actor_auth_id
  ) RETURNING id INTO refund_id;

  INSERT INTO public.event_payment_audit (payment_id, registration_id, refund_id, actor_auth_id, action, details)
  VALUES (
    payment.id, payment.registration_id, refund_id, p_actor_auth_id, 'refund_requested',
    jsonb_build_object('amount', p_amount, 'refund_type', kind, 'provider_reference', p_reference)
  );
  RETURN jsonb_build_object(
    'refund_id', refund_id, 'reference', p_reference, 'amount', p_amount,
    'refund_type', kind, 'status', 'requested', 'existing', false
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.record_event_refund_status(
  p_reference text,
  p_provider_refund_id text,
  p_amount bigint,
  p_currency text,
  p_transaction_reference text,
  p_status text,
  p_source text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  refund public.event_refunds%rowtype;
  payment public.event_payments%rowtype;
  refunded bigint;
  affected_tickets jsonb := '[]'::jsonb;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('pending', 'processing', 'needs_attention', 'processed', 'failed') THEN
    RAISE EXCEPTION 'Invalid provider refund status.';
  END IF;
  IF p_source IS NULL OR p_source NOT IN ('webhook', 'reconciliation') THEN
    RAISE EXCEPTION 'Invalid refund status source.';
  END IF;
  SELECT * INTO refund FROM public.event_refunds WHERE provider_reference = p_reference;
  IF NOT FOUND THEN RAISE EXCEPTION 'Refund not found.'; END IF;
  PERFORM 1 FROM public.registrations
  WHERE id = (SELECT registration_id FROM public.event_payments WHERE id = refund.payment_id)
  FOR UPDATE;
  SELECT * INTO payment FROM public.event_payments WHERE id = refund.payment_id FOR UPDATE;
  SELECT * INTO refund FROM public.event_refunds WHERE id = refund.id FOR UPDATE;

  IF payment.provider_reference IS DISTINCT FROM p_transaction_reference
     OR refund.amount IS DISTINCT FROM p_amount
     OR payment.currency IS DISTINCT FROM p_currency OR COALESCE(p_provider_refund_id, '') = ''
     OR (refund.provider_refund_id IS NOT NULL AND refund.provider_refund_id <> p_provider_refund_id) THEN
    RAISE EXCEPTION 'Provider refund details do not match the recorded request.';
  END IF;
  IF refund.status = 'processed' THEN
    RETURN jsonb_build_object('status', refund.status, 'refund_type', refund.refund_type, 'existing', true);
  END IF;
  IF refund.status = 'failed' AND p_status <> 'failed' THEN
    RAISE EXCEPTION 'A failed refund requires reconciliation before its status can change.';
  END IF;
  IF refund.status = 'processing' AND p_status = 'pending' THEN
    RAISE EXCEPTION 'Refund status cannot move backwards.';
  END IF;
  IF refund.status = p_status AND refund.provider_refund_id = p_provider_refund_id THEN
    RETURN jsonb_build_object('status', refund.status, 'refund_type', refund.refund_type, 'existing', true);
  END IF;

  UPDATE public.event_refunds
  SET status = p_status, provider_refund_id = p_provider_refund_id, updated_at = now()
  WHERE id = refund.id;

  IF p_status = 'processed' THEN
    SELECT COALESCE(sum(amount), 0) INTO refunded FROM public.event_refunds
    WHERE payment_id = payment.id AND status = 'processed';
    IF refunded > payment.amount OR (refund.refund_type = 'full' AND refunded <> payment.amount)
       OR (refund.refund_type = 'partial' AND refunded >= payment.amount) THEN
      RAISE EXCEPTION 'Refund totals require manual reconciliation.';
    END IF;
    UPDATE public.event_payments
    SET status = CASE WHEN refund.refund_type = 'full' THEN 'refunded'
                      WHEN payment.status = 'review_required' THEN 'review_required'
                      ELSE 'partially_refunded' END,
        updated_at = now()
    WHERE id = payment.id;
    IF refund.refund_type = 'full' THEN
      WITH changed AS (
        UPDATE public.event_tickets SET status = 'refunded'
        WHERE payment_id = payment.id
          AND status <> 'refunded'
        RETURNING id
      )
      SELECT COALESCE(jsonb_agg(id), '[]'::jsonb) INTO affected_tickets FROM changed;
      UPDATE public.registrations SET payment_status = 'refunded'
      WHERE id = payment.registration_id;
    ELSE
      UPDATE public.registrations SET payment_status = 'partially_refunded'
      WHERE id = payment.registration_id;
    END IF;
  END IF;

  INSERT INTO public.event_payment_audit (
    payment_id, registration_id, refund_id, actor_auth_id, action, details
  ) VALUES (
    payment.id, payment.registration_id, refund.id, NULL, 'refund_status_changed',
    jsonb_build_object(
      'amount', refund.amount, 'refund_type', refund.refund_type,
      'provider_reference', refund.provider_reference, 'provider_refund_id', p_provider_refund_id,
      'status', p_status, 'source', p_source, 'affected_ticket_ids', affected_tickets
    )
  );
  RETURN jsonb_build_object('status', p_status, 'refund_type', refund.refund_type, 'existing', false);
END;
$$;

REVOKE ALL ON FUNCTION public.request_event_refund(uuid, bigint, text, text, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_event_refund_status(text, text, bigint, text, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_event_refund(uuid, bigint, text, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_event_refund_status(text, text, bigint, text, text, text, text) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
