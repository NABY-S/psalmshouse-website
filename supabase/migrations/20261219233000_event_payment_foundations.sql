BEGIN;

LOCK TABLE public.registrations IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.registrations AS r
    LEFT JOIN public.events AS e ON e.id = r.event_id
    WHERE (r.payment_status IN ('paid', 'partially_refunded', 'refunded')
           AND r.payment_reference IS NULL)
      OR (r.payment_reference IS NOT NULL
      AND (trim(r.payment_reference) = '' OR r.payment_amount IS NULL OR r.payment_amount <= 0
           OR NULLIF(trim(r.payment_currency), '') IS NULL
           OR NULLIF(trim(r.email), '') IS NULL OR NULLIF(trim(r.participant_name), '') IS NULL
           OR e.id IS NULL OR e.title IS NULL))
  ) THEN
    RAISE EXCEPTION 'Existing payment records have incomplete financial or event details; review before migration.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.registrations WHERE payment_reference IS NOT NULL
    GROUP BY payment_reference HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Duplicate existing payment references require review before migration.';
  END IF;
END;
$$;

-- Keep the original event identity and title when an event is removed.
ALTER TABLE public.registrations
  ADD COLUMN IF NOT EXISTS event_id_snapshot uuid,
  ADD COLUMN IF NOT EXISTS event_title_snapshot text,
  ADD COLUMN IF NOT EXISTS attendee_count integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS reservation_expires_at timestamptz;

UPDATE public.registrations AS r
SET event_id_snapshot = COALESCE(r.event_id_snapshot, e.id),
    event_title_snapshot = COALESCE(r.event_title_snapshot, e.title)
FROM public.events AS e
WHERE e.id = r.event_id
  AND (r.event_id_snapshot IS NULL OR r.event_title_snapshot IS NULL);

-- Preserve the existing 30-minute reservation deadline for older records.
UPDATE public.registrations
SET reservation_expires_at = created_at + interval '30 minutes'
WHERE reservation_expires_at IS NULL
  AND registration_status = 'pending'
  AND payment_status = 'pending';

DO $$
DECLARE
  fk record;
BEGIN
  FOR fk IN
    SELECT c.conname
    FROM pg_constraint AS c
    WHERE c.conrelid = 'public.registrations'::regclass
      AND c.confrelid = 'public.events'::regclass
      AND c.contype = 'f'
      AND c.conkey = ARRAY[(
        SELECT attnum FROM pg_attribute
        WHERE attrelid = 'public.registrations'::regclass AND attname = 'event_id'
      )]::smallint[]
  LOOP
    EXECUTE format('ALTER TABLE public.registrations DROP CONSTRAINT %I', fk.conname);
  END LOOP;
END;
$$;

ALTER TABLE public.registrations
  ALTER COLUMN event_id DROP NOT NULL,
  ADD CONSTRAINT registrations_event_id_retained_fkey
    FOREIGN KEY (event_id) REFERENCES public.events(id) ON DELETE SET NULL,
  ADD CONSTRAINT registrations_attendee_count_positive
    CHECK (attendee_count > 0);

CREATE OR REPLACE FUNCTION public.snapshot_registration_event()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.event_id IS NOT NULL AND NEW.event_id_snapshot IS NULL THEN
    SELECT id, title INTO NEW.event_id_snapshot, NEW.event_title_snapshot
    FROM public.events WHERE id = NEW.event_id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER registrations_snapshot_event
BEFORE INSERT ON public.registrations
FOR EACH ROW EXECUTE FUNCTION public.snapshot_registration_event();

CREATE TABLE public.event_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  registration_id uuid NOT NULL REFERENCES public.registrations(id) ON DELETE RESTRICT,
  event_id_snapshot uuid NOT NULL,
  event_title_snapshot text NOT NULL,
  provider text NOT NULL DEFAULT 'paystack',
  provider_reference text NOT NULL UNIQUE,
  provider_transaction_id text,
  payer_email text NOT NULL,
  payer_name text NOT NULL,
  environment text NOT NULL CHECK (environment IN ('test', 'live', 'unknown')),
  amount bigint NOT NULL CHECK (amount > 0),
  currency text NOT NULL,
  status text NOT NULL CHECK (status IN (
    'pending', 'processing', 'successful', 'failed', 'abandoned',
    'partially_refunded', 'refunded', 'review_required'
  )),
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, registration_id),
  UNIQUE (id, environment),
  CHECK ((verified_at IS NULL) = (provider_transaction_id IS NULL))
);

CREATE OR REPLACE FUNCTION public.protect_event_payment_identity()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.registration_id IS DISTINCT FROM OLD.registration_id
     OR NEW.event_id_snapshot IS DISTINCT FROM OLD.event_id_snapshot
     OR NEW.event_title_snapshot IS DISTINCT FROM OLD.event_title_snapshot
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.provider_reference IS DISTINCT FROM OLD.provider_reference
     OR NEW.payer_email IS DISTINCT FROM OLD.payer_email
     OR NEW.payer_name IS DISTINCT FROM OLD.payer_name
     OR NEW.amount IS DISTINCT FROM OLD.amount OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR (OLD.verified_at IS NOT NULL AND NEW.verified_at IS DISTINCT FROM OLD.verified_at)
     OR (OLD.provider_transaction_id IS NOT NULL
         AND NEW.provider_transaction_id IS DISTINCT FROM OLD.provider_transaction_id)
     OR (OLD.environment <> 'unknown' AND NEW.environment IS DISTINCT FROM OLD.environment) THEN
    RAISE EXCEPTION 'Payment identity and financial details are immutable.';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER event_payments_immutable
BEFORE UPDATE ON public.event_payments
FOR EACH ROW EXECUTE FUNCTION public.protect_event_payment_identity();

CREATE TABLE public.event_attendees (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  registration_id uuid NOT NULL REFERENCES public.registrations(id) ON DELETE RESTRICT,
  full_name text NOT NULL CHECK (length(trim(full_name)) BETWEEN 1 AND 160),
  email text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, registration_id)
);

CREATE TABLE public.event_tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  registration_id uuid NOT NULL REFERENCES public.registrations(id) ON DELETE RESTRICT,
  payment_id uuid,
  attendee_id uuid NOT NULL UNIQUE REFERENCES public.event_attendees(id) ON DELETE RESTRICT,
  ticket_reference uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  status text NOT NULL DEFAULT 'valid'
    CHECK (status IN ('valid', 'checked_in', 'cancelled', 'refunded', 'invalid')),
  checked_in_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (payment_id, registration_id)
    REFERENCES public.event_payments(id, registration_id) ON DELETE RESTRICT,
  FOREIGN KEY (attendee_id, registration_id)
    REFERENCES public.event_attendees(id, registration_id) ON DELETE RESTRICT
);

CREATE TABLE public.event_refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL REFERENCES public.event_payments(id) ON DELETE RESTRICT,
  environment text NOT NULL,
  provider_reference text NOT NULL UNIQUE,
  provider_refund_id text,
  amount bigint NOT NULL CHECK (amount > 0),
  refund_type text NOT NULL CHECK (refund_type IN ('partial', 'full')),
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 1000),
  status text NOT NULL CHECK (status IN (
    'requested', 'pending', 'processing', 'needs_attention', 'processed', 'failed'
  )),
  initiated_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  initiator_auth_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (payment_id, environment)
    REFERENCES public.event_payments(id, environment) ON DELETE RESTRICT
);

CREATE TABLE public.event_payment_webhooks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_fingerprint text NOT NULL UNIQUE,
  event_type text NOT NULL,
  provider_reference text,
  status text NOT NULL CHECK (status IN ('received', 'processing', 'processed', 'failed')),
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.event_payment_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payment_id uuid REFERENCES public.event_payments(id) ON DELETE RESTRICT,
  registration_id uuid REFERENCES public.registrations(id) ON DELETE RESTRICT,
  refund_id uuid REFERENCES public.event_refunds(id) ON DELETE RESTRICT,
  actor_auth_id uuid,
  action text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX event_payments_registration_idx ON public.event_payments (registration_id);
CREATE INDEX event_payments_created_idx ON public.event_payments (created_at DESC);
CREATE INDEX event_tickets_registration_idx ON public.event_tickets (registration_id);
CREATE INDEX event_refunds_payment_idx ON public.event_refunds (payment_id);
CREATE INDEX event_payment_audit_payment_idx ON public.event_payment_audit (payment_id, created_at DESC);

ALTER TABLE public.event_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_attendees ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_payment_webhooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_payment_audit ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.event_payments, public.event_attendees, public.event_tickets,
  public.event_refunds, public.event_payment_webhooks, public.event_payment_audit
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE INSERT ON public.registrations FROM service_role;
GRANT SELECT ON public.event_payments, public.event_attendees, public.event_tickets,
  public.event_refunds, public.event_payment_audit TO authenticated;
GRANT SELECT ON public.event_payments, public.event_attendees, public.event_tickets,
  public.event_refunds, public.event_payment_audit TO service_role;
GRANT ALL ON public.event_payment_webhooks TO service_role;

CREATE POLICY event_payments_manager_read ON public.event_payments
  FOR SELECT TO authenticated USING (public.can_manage());
CREATE POLICY event_attendees_manager_read ON public.event_attendees
  FOR SELECT TO authenticated USING (public.can_manage());
CREATE POLICY event_tickets_manager_read ON public.event_tickets
  FOR SELECT TO authenticated USING (public.can_manage());
CREATE POLICY event_refunds_manager_read ON public.event_refunds
  FOR SELECT TO authenticated USING (public.can_manage());
CREATE POLICY event_payment_audit_manager_read ON public.event_payment_audit
  FOR SELECT TO authenticated USING (public.can_manage());

CREATE OR REPLACE FUNCTION public.enforce_event_pricing_permissions()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_user = 'authenticated' AND NOT COALESCE(public.can_manage(), false) THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.is_paid OR NEW.registration_fee <> 0 OR NEW.currency <> 'GHS' THEN
        RAISE EXCEPTION 'Only event administrators can configure event pricing.';
      END IF;
    ELSIF NEW.is_paid IS DISTINCT FROM OLD.is_paid
       OR NEW.registration_fee IS DISTINCT FROM OLD.registration_fee
       OR NEW.currency IS DISTINCT FROM OLD.currency THEN
      RAISE EXCEPTION 'Only event administrators can configure event pricing.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER events_pricing_permissions
BEFORE INSERT OR UPDATE ON public.events
FOR EACH ROW EXECUTE FUNCTION public.enforce_event_pricing_permissions();

CREATE OR REPLACE FUNCTION public.protect_registration_payment_fields()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (OLD.payment_reference IS NOT NULL OR NEW.payment_reference IS NOT NULL)
     AND (NEW.payment_reference IS DISTINCT FROM OLD.payment_reference
       OR NEW.payment_amount IS DISTINCT FROM OLD.payment_amount
       OR NEW.payment_currency IS DISTINCT FROM OLD.payment_currency
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR NEW.attendee_count IS DISTINCT FROM OLD.attendee_count
       OR NEW.event_id_snapshot IS DISTINCT FROM OLD.event_id_snapshot
       OR NEW.event_title_snapshot IS DISTINCT FROM OLD.event_title_snapshot
       OR (NEW.event_id IS DISTINCT FROM OLD.event_id AND NOT (
         NEW.event_id IS NULL AND OLD.event_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM public.events WHERE id = OLD.event_id)
       ))) THEN
    RAISE EXCEPTION 'Paid registration financial details are immutable.';
  END IF;
  IF OLD.payment_reference IS NOT NULL AND (NEW.email IS DISTINCT FROM OLD.email
     OR NEW.participant_name IS DISTINCT FROM OLD.participant_name) THEN
    RAISE EXCEPTION 'Payer details on a paid registration are immutable.';
  END IF;
  IF TG_OP = 'UPDATE' AND current_user IN ('anon', 'authenticated', 'service_role')
     AND NEW.reservation_expires_at IS DISTINCT FROM OLD.reservation_expires_at THEN
    RAISE EXCEPTION 'Reservation expiry can only be changed by the payment service.';
  END IF;
  IF NEW.payment_status = 'paid' AND NEW.payment_reference IS NULL THEN
    RAISE EXCEPTION 'A paid registration requires a payment reference.';
  END IF;
  IF NEW.payment_reference IS NOT NULL
     AND ((NEW.registration_status = 'confirmed' AND OLD.registration_status IS DISTINCT FROM 'confirmed')
       OR (NEW.payment_status = 'paid' AND OLD.payment_status IS DISTINCT FROM 'paid'))
     AND NOT EXISTS (
       SELECT 1 FROM public.event_payments AS p
       WHERE p.registration_id = NEW.id AND p.provider_reference = NEW.payment_reference
         AND p.amount = NEW.payment_amount AND p.currency = NEW.payment_currency
         AND p.payer_email = lower(trim(NEW.email))
         AND p.status = 'successful' AND p.verified_at IS NOT NULL
     ) THEN
    RAISE EXCEPTION 'A verified payment ledger entry is required to confirm a paid registration.';
  END IF;
  IF current_user IN ('authenticated', 'anon') AND (
       (NEW.event_id IS DISTINCT FROM OLD.event_id AND NOT (
         NEW.event_id IS NULL AND OLD.event_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM public.events WHERE id = OLD.event_id)
       ))
    OR NEW.event_id_snapshot IS DISTINCT FROM OLD.event_id_snapshot
    OR NEW.event_title_snapshot IS DISTINCT FROM OLD.event_title_snapshot
    OR NEW.registration_status IS DISTINCT FROM OLD.registration_status
    OR NEW.payment_status IS DISTINCT FROM OLD.payment_status
    OR NEW.payment_reference IS DISTINCT FROM OLD.payment_reference
    OR NEW.payment_amount IS DISTINCT FROM OLD.payment_amount
    OR NEW.payment_currency IS DISTINCT FROM OLD.payment_currency
    OR NEW.attendee_count IS DISTINCT FROM OLD.attendee_count
    OR NEW.reservation_expires_at IS DISTINCT FROM OLD.reservation_expires_at
  ) THEN
    RAISE EXCEPTION 'Registration payment fields can only be changed by the payment service.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER registrations_protect_payment_fields
BEFORE INSERT OR UPDATE ON public.registrations
FOR EACH ROW EXECUTE FUNCTION public.protect_registration_payment_fields();

CREATE OR REPLACE FUNCTION public.validate_event_ticket()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  registration public.registrations%rowtype;
  payment public.event_payments%rowtype;
BEGIN
  SELECT * INTO registration FROM public.registrations WHERE id = NEW.registration_id FOR UPDATE;
  IF registration.payment_reference IS NOT NULL THEN
    SELECT * INTO payment FROM public.event_payments
    WHERE id = NEW.payment_id AND registration_id = NEW.registration_id FOR UPDATE;
    IF NOT FOUND OR payment.provider_reference <> registration.payment_reference THEN
      RAISE EXCEPTION 'Paid tickets require the matching payment.';
    END IF;
    IF NEW.status IN ('valid', 'checked_in')
       AND (payment.verified_at IS NULL OR payment.status NOT IN ('successful', 'partially_refunded')
         OR registration.registration_status <> 'confirmed'
         OR registration.payment_status NOT IN ('paid', 'partially_refunded')) THEN
      RAISE EXCEPTION 'A confirmed payment is required for a valid ticket.';
    END IF;
  ELSIF NEW.payment_id IS NOT NULL THEN
    RAISE EXCEPTION 'Free registrations cannot have a payment-associated ticket.';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER event_tickets_validate
BEFORE INSERT OR UPDATE ON public.event_tickets
FOR EACH ROW EXECUTE FUNCTION public.validate_event_ticket();

NOTIFY pgrst, 'reload schema';
COMMIT;
