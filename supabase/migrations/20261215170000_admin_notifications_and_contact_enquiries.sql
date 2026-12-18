
BEGIN;

-- =========================================================
-- 1. VERIFY REQUIRED EXISTING FUNCTIONS AND TABLES
-- =========================================================

DO $$
BEGIN
  IF to_regclass('public.users') IS NULL
     OR to_regclass('public.consultation_bookings') IS NULL
     OR to_regclass('public.consultation_types') IS NULL
     OR to_regclass('public.consultation_settings') IS NULL THEN
    RAISE EXCEPTION 'A required existing PsalmsHouse table is missing. Migration stopped.';
  END IF;

  IF to_regprocedure('public.can_manage()') IS NULL
     OR to_regprocedure('public.current_role_name()') IS NULL THEN
    RAISE EXCEPTION 'Existing role functions are missing. Migration stopped.';
  END IF;
END;
$$;


-- =========================================================
-- 2. CREATE OR UPGRADE CONTACT ENQUIRIES
-- Keep legacy columns for compatibility.
-- =========================================================

CREATE TABLE IF NOT EXISTS public.contact_enquiries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text,
  email text,
  phone text,
  subject text,
  message text,
  status text,
  is_read boolean,
  created_at timestamptz,

  submission_key uuid DEFAULT gen_random_uuid(),
  first_name text DEFAULT '',
  last_name text DEFAULT '',
  sender_name text DEFAULT '',
  organization text DEFAULT '',
  service text DEFAULT 'General enquiry',
  delivery_status text DEFAULT 'pending',
  submitted_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

ALTER TABLE public.contact_enquiries
  ADD COLUMN IF NOT EXISTS submission_key uuid DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS first_name text DEFAULT '',
  ADD COLUMN IF NOT EXISTS last_name text DEFAULT '',
  ADD COLUMN IF NOT EXISTS sender_name text DEFAULT '',
  ADD COLUMN IF NOT EXISTS organization text DEFAULT '',
  ADD COLUMN IF NOT EXISTS service text DEFAULT 'General enquiry',
  ADD COLUMN IF NOT EXISTS delivery_status text DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS submitted_at timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT now();

-- Backfill new fields from legacy columns.
UPDATE public.contact_enquiries
SET
  submission_key = COALESCE(submission_key, gen_random_uuid()),
  sender_name = COALESCE(NULLIF(sender_name, ''), NULLIF(name, ''), 'Website visitor'),
  first_name = COALESCE(
    NULLIF(first_name, ''),
    NULLIF(split_part(trim(COALESCE(name, '')), ' ', 1), ''),
    'Website'
  ),
  last_name = COALESCE(
    NULLIF(last_name, ''),
    NULLIF(regexp_replace(trim(COALESCE(name, '')), '^\S+\s*', ''), ''),
    'visitor'
  ),
  email = COALESCE(email, ''),
  phone = COALESCE(phone, ''),
  organization = COALESCE(organization, ''),
  service = COALESCE(NULLIF(service, ''), 'General enquiry'),
  subject = COALESCE(subject, 'Website enquiry'),
  message = COALESCE(message, ''),
  delivery_status = CASE
    WHEN lower(COALESCE(status, '')) IN ('sent', 'failed', 'pending')
      THEN lower(status)
    ELSE COALESCE(NULLIF(delivery_status, ''), 'pending')
  END,
  submitted_at = COALESCE(created_at, submitted_at, now()),
  updated_at = COALESCE(created_at, updated_at, now());

ALTER TABLE public.contact_enquiries
  ALTER COLUMN submission_key SET DEFAULT gen_random_uuid(),
  ALTER COLUMN submission_key SET NOT NULL,
  ALTER COLUMN first_name SET DEFAULT '',
  ALTER COLUMN first_name SET NOT NULL,
  ALTER COLUMN last_name SET DEFAULT '',
  ALTER COLUMN last_name SET NOT NULL,
  ALTER COLUMN sender_name SET DEFAULT '',
  ALTER COLUMN sender_name SET NOT NULL,
  ALTER COLUMN email SET DEFAULT '',
  ALTER COLUMN email SET NOT NULL,
  ALTER COLUMN phone SET DEFAULT '',
  ALTER COLUMN phone SET NOT NULL,
  ALTER COLUMN organization SET DEFAULT '',
  ALTER COLUMN organization SET NOT NULL,
  ALTER COLUMN service SET DEFAULT 'General enquiry',
  ALTER COLUMN service SET NOT NULL,
  ALTER COLUMN subject SET DEFAULT 'Website enquiry',
  ALTER COLUMN subject SET NOT NULL,
  ALTER COLUMN message SET DEFAULT '',
  ALTER COLUMN message SET NOT NULL,
  ALTER COLUMN delivery_status SET DEFAULT 'pending',
  ALTER COLUMN delivery_status SET NOT NULL,
  ALTER COLUMN submitted_at SET DEFAULT now(),
  ALTER COLUMN submitted_at SET NOT NULL,
  ALTER COLUMN updated_at SET DEFAULT now(),
  ALTER COLUMN updated_at SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_enquiries'::regclass
      AND conname = 'contact_enquiries_delivery_status_check'
  ) THEN
    ALTER TABLE public.contact_enquiries
      ADD CONSTRAINT contact_enquiries_delivery_status_check
      CHECK (delivery_status IN ('pending', 'sent', 'failed'));
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS contact_enquiries_submission_key_uidx
  ON public.contact_enquiries (submission_key);

CREATE INDEX IF NOT EXISTS contact_enquiries_submitted_at_idx
  ON public.contact_enquiries (submitted_at DESC)
  WHERE delivery_status = 'sent';


-- =========================================================
-- 3. CREATE OR UPGRADE NOTIFICATIONS
-- Keep legacy columns for compatibility.
-- =========================================================

CREATE TABLE IF NOT EXISTS public.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid,
  title text NOT NULL,
  message text,
  type text,
  link text,
  is_read boolean,
  created_at timestamptz DEFAULT now(),

  recipient_user_id uuid,
  notification_type text,
  source_type text,
  source_id uuid,
  event_key text,
  description text DEFAULT '',
  target_path text DEFAULT '#/notifications',
  read_at timestamptz
);

ALTER TABLE public.notifications
  ADD COLUMN IF NOT EXISTS recipient_user_id uuid,
  ADD COLUMN IF NOT EXISTS notification_type text,
  ADD COLUMN IF NOT EXISTS source_type text,
  ADD COLUMN IF NOT EXISTS source_id uuid,
  ADD COLUMN IF NOT EXISTS event_key text,
  ADD COLUMN IF NOT EXISTS description text DEFAULT '',
  ADD COLUMN IF NOT EXISTS target_path text DEFAULT '#/notifications',
  ADD COLUMN IF NOT EXISTS read_at timestamptz;

-- Map legacy auth user IDs to public.users IDs.
UPDATE public.notifications AS n
SET recipient_user_id = u.id
FROM public.users AS u
WHERE n.recipient_user_id IS NULL
  AND n.user_id = u.authentication_id;

-- Normalize old notification types.
UPDATE public.notifications
SET notification_type = CASE
  WHEN lower(COALESCE(NULLIF(notification_type, ''), NULLIF(type, '')))
       IN ('consultation_booking', 'contact_enquiry', 'system')
    THEN lower(COALESCE(NULLIF(notification_type, ''), NULLIF(type, '')))
  WHEN lower(COALESCE(notification_type, '') || ' ' || COALESCE(type, ''))
       LIKE '%consult%'
    OR lower(COALESCE(notification_type, '') || ' ' || COALESCE(type, ''))
       LIKE '%booking%'
    THEN 'consultation_booking'
  WHEN lower(COALESCE(notification_type, '') || ' ' || COALESCE(type, ''))
       LIKE '%contact%'
    OR lower(COALESCE(notification_type, '') || ' ' || COALESCE(type, ''))
       LIKE '%enquir%'
    THEN 'contact_enquiry'
  ELSE 'system'
END;

UPDATE public.notifications
SET
  source_type = notification_type,
  event_key = COALESCE(NULLIF(event_key, ''), 'legacy:' || id::text),
  description = COALESCE(description, message, ''),
  target_path = COALESCE(NULLIF(target_path, ''), NULLIF(link, ''), '#/notifications'),
  read_at = CASE
    WHEN is_read IS TRUE THEN COALESCE(created_at, now())
    ELSE read_at
  END;

-- Do not silently assign notifications to the wrong administrator.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.notifications
    WHERE recipient_user_id IS NULL
  ) THEN
    RAISE EXCEPTION
      'Some existing notifications cannot be mapped to public.users. Migration stopped.';
  END IF;
END;
$$;

ALTER TABLE public.notifications
  ALTER COLUMN recipient_user_id SET NOT NULL,
  ALTER COLUMN notification_type SET NOT NULL,
  ALTER COLUMN source_type SET NOT NULL,
  ALTER COLUMN event_key SET NOT NULL,
  ALTER COLUMN description SET DEFAULT '',
  ALTER COLUMN description SET NOT NULL,
  ALTER COLUMN target_path SET DEFAULT '#/notifications',
  ALTER COLUMN target_path SET NOT NULL,
  ALTER COLUMN created_at SET DEFAULT now();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.notifications'::regclass
      AND conname = 'notifications_recipient_user_id_fkey'
  ) THEN
    ALTER TABLE public.notifications
      ADD CONSTRAINT notifications_recipient_user_id_fkey
      FOREIGN KEY (recipient_user_id)
      REFERENCES public.users(id)
      ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.notifications'::regclass
      AND conname = 'notifications_notification_type_check'
  ) THEN
    ALTER TABLE public.notifications
      ADD CONSTRAINT notifications_notification_type_check
      CHECK (notification_type IN (
        'consultation_booking', 'contact_enquiry', 'system'
      ));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.notifications'::regclass
      AND conname = 'notifications_source_type_check'
  ) THEN
    ALTER TABLE public.notifications
      ADD CONSTRAINT notifications_source_type_check
      CHECK (source_type IN (
        'consultation_booking', 'contact_enquiry', 'system'
      ));
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS notifications_recipient_event_key_uidx
  ON public.notifications (recipient_user_id, event_key);

CREATE INDEX IF NOT EXISTS notifications_recipient_created_at_idx
  ON public.notifications (recipient_user_id, created_at DESC);


-- =========================================================
-- 4. VERIFY POLICIES BEFORE REPLACING THEM
-- Abort if an unexpected policy has appeared since inspection.
-- =========================================================

DO $$
DECLARE
  unexpected_policy text;
BEGIN
  SELECT policyname
  INTO unexpected_policy
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename IN ('notifications', 'contact_enquiries')
    AND NOT (
      (tablename = 'notifications' AND policyname IN (
        'Authenticated users can insert notifications',
        'Authenticated users can read notifications',
        'Authenticated users can update notifications',
        'notifications_recipient_read',
        'notifications_recipient_update'
      ))
      OR
      (tablename = 'contact_enquiries' AND policyname IN (
        'contact_enquiries_manager_read'
      ))
    )
  LIMIT 1;

  IF unexpected_policy IS NOT NULL THEN
    RAISE EXCEPTION
      'Unexpected RLS policy found: %. Review it before migration.', unexpected_policy;
  END IF;
END;
$$;

-- Remove the three overly broad legacy policies.
DROP POLICY IF EXISTS "Authenticated users can insert notifications"
  ON public.notifications;

DROP POLICY IF EXISTS "Authenticated users can read notifications"
  ON public.notifications;

DROP POLICY IF EXISTS "Authenticated users can update notifications"
  ON public.notifications;

DROP POLICY IF EXISTS contact_enquiries_manager_read
  ON public.contact_enquiries;

DROP POLICY IF EXISTS notifications_recipient_read
  ON public.notifications;

DROP POLICY IF EXISTS notifications_recipient_update
  ON public.notifications;


-- =========================================================
-- 5. APPLY SECURE ACCESS POLICIES AND PERMISSIONS
-- =========================================================

ALTER TABLE public.contact_enquiries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.contact_enquiries, public.notifications
  FROM PUBLIC, anon, authenticated;

GRANT SELECT ON public.contact_enquiries TO authenticated;
GRANT SELECT ON public.notifications TO authenticated;
GRANT UPDATE (read_at) ON public.notifications TO authenticated;

GRANT ALL ON public.contact_enquiries, public.notifications
  TO service_role;

CREATE POLICY contact_enquiries_manager_read
  ON public.contact_enquiries
  FOR SELECT
  TO authenticated
  USING (
    public.can_manage()
    AND delivery_status = 'sent'
  );

CREATE POLICY notifications_recipient_read
  ON public.notifications
  FOR SELECT
  TO authenticated
  USING (
    public.can_manage()
    AND recipient_user_id = (
      SELECT u.id
      FROM public.users AS u
      WHERE u.authentication_id = auth.uid()
        AND u.active
      LIMIT 1
    )
  );

CREATE POLICY notifications_recipient_update
  ON public.notifications
  FOR UPDATE
  TO authenticated
  USING (
    public.can_manage()
    AND recipient_user_id = (
      SELECT u.id
      FROM public.users AS u
      WHERE u.authentication_id = auth.uid()
        AND u.active
      LIMIT 1
    )
  )
  WITH CHECK (
    public.can_manage()
    AND recipient_user_id = (
      SELECT u.id
      FROM public.users AS u
      WHERE u.authentication_id = auth.uid()
        AND u.active
      LIMIT 1
    )
  );


-- =========================================================
-- 6. CONTACT SUBMISSION RATE LIMITING
-- =========================================================

CREATE TABLE IF NOT EXISTS public.contact_submission_rate_limits (
  client_hash text NOT NULL,
  window_start timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  PRIMARY KEY (client_hash, window_start)
);

ALTER TABLE public.contact_submission_rate_limits
  ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.contact_submission_rate_limits
  FROM PUBLIC, anon, authenticated;

GRANT ALL ON public.contact_submission_rate_limits TO service_role;

CREATE OR REPLACE FUNCTION public.check_contact_submission_rate_limit(
  p_client_hash text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  bucket timestamptz :=
    to_timestamp(floor(extract(epoch FROM now()) / 600) * 600);
  attempt_count integer;
BEGIN
  IF p_client_hash IS NULL
     OR p_client_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid contact rate-limit key.';
  END IF;

  DELETE FROM public.contact_submission_rate_limits
  WHERE window_start < now() - interval '1 day';

  INSERT INTO public.contact_submission_rate_limits (
    client_hash, window_start, attempts
  )
  VALUES (p_client_hash, bucket, 1)
  ON CONFLICT (client_hash, window_start)
  DO UPDATE SET
    attempts = public.contact_submission_rate_limits.attempts + 1
  RETURNING attempts INTO attempt_count;

  RETURN attempt_count <= 5;
END;
$$;

REVOKE ALL ON FUNCTION public.check_contact_submission_rate_limit(text)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.check_contact_submission_rate_limit(text)
  TO service_role;


-- =========================================================
-- 7. CONSULTATION BOOKING NOTIFICATIONS
-- Does not replace the two existing booking triggers.
-- =========================================================

CREATE OR REPLACE FUNCTION public.notify_consultation_booking_created()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  type_name text;
  booking_timezone text;
BEGIN
  SELECT ct.name
  INTO type_name
  FROM public.consultation_types AS ct
  WHERE ct.id = NEW.consultation_type_id;

  SELECT COALESCE(cs.timezone, 'Africa/Accra')
  INTO booking_timezone
  FROM public.consultation_settings AS cs
  WHERE cs.singleton;

  INSERT INTO public.notifications (
    recipient_user_id,
    notification_type,
    source_type,
    source_id,
    event_key,
    title,
    description,
    target_path
  )
  SELECT
    u.id,
    'consultation_booking',
    'consultation_booking',
    NEW.id,
    'consultation:' || NEW.id::text,
    'New consultation booking from ' || NEW.full_name,
    COALESCE(type_name, 'Consultation') || ' · ' ||
      to_char(
        NEW.starts_at AT TIME ZONE
          COALESCE(booking_timezone, 'Africa/Accra'),
        'DD Mon YYYY, HH24:MI'
      ),
    '#/consultations'
  FROM public.users AS u
  WHERE u.active
    AND u.role IN ('super_admin', 'event_admin')
  ON CONFLICT (recipient_user_id, event_key) DO NOTHING;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS consultation_booking_notification
  ON public.consultation_bookings;

CREATE TRIGGER consultation_booking_notification
  AFTER INSERT ON public.consultation_bookings
  FOR EACH ROW
  EXECUTE FUNCTION public.notify_consultation_booking_created();


-- =========================================================
-- 8. CONTACT ENQUIRY DELIVERY NOTIFICATIONS
-- Only notify when delivery succeeds.
-- =========================================================

CREATE OR REPLACE FUNCTION public.notify_contact_enquiry_delivered()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.delivery_status <> 'sent'
     OR (
       TG_OP = 'UPDATE'
       AND OLD.delivery_status = 'sent'
     ) THEN
    RETURN NEW;
  END IF;

  INSERT INTO public.notifications (
    recipient_user_id,
    notification_type,
    source_type,
    source_id,
    event_key,
    title,
    description,
    target_path
  )
  SELECT
    u.id,
    'contact_enquiry',
    'contact_enquiry',
    NEW.id,
    'contact:' || NEW.id::text,
    'New contact enquiry from ' || NEW.sender_name,
    'Subject: ' || NEW.subject || ' · Received ' ||
      to_char(
        NEW.submitted_at AT TIME ZONE 'UTC',
        'DD Mon YYYY, HH24:MI UTC'
      ),
    '#/enquiries/' || NEW.id::text
  FROM public.users AS u
  WHERE u.active
    AND u.role IN ('super_admin', 'event_admin')
  ON CONFLICT (recipient_user_id, event_key) DO NOTHING;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS contact_enquiry_notification
  ON public.contact_enquiries;

CREATE TRIGGER contact_enquiry_notification
  AFTER INSERT OR UPDATE OF delivery_status
  ON public.contact_enquiries
  FOR EACH ROW
  EXECUTE FUNCTION public.notify_contact_enquiry_delivered();


-- =========================================================
-- 9. SYSTEM NOTIFICATIONS FOR SUPER ADMINS
-- =========================================================

CREATE OR REPLACE FUNCTION public.create_admin_system_notification(
  p_event_key text,
  p_title text,
  p_description text,
  p_target_path text DEFAULT '#/notifications'
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_event_key IS NULL
     OR length(p_event_key) NOT BETWEEN 1 AND 160
     OR p_title IS NULL
     OR length(p_title) NOT BETWEEN 1 AND 200
     OR p_description IS NULL
     OR length(p_description) > 1000
     OR p_target_path IS NULL
     OR length(p_target_path) > 300 THEN
    RAISE EXCEPTION 'Invalid system notification.';
  END IF;

  INSERT INTO public.notifications (
    recipient_user_id,
    notification_type,
    source_type,
    event_key,
    title,
    description,
    target_path
  )
  SELECT
    u.id,
    'system',
    'system',
    'system:' || p_event_key,
    p_title,
    p_description,
    p_target_path
  FROM public.users AS u
  WHERE u.active
    AND u.role = 'super_admin'
  ON CONFLICT (recipient_user_id, event_key) DO NOTHING;
END;
$$;

REVOKE ALL ON FUNCTION
  public.create_admin_system_notification(text, text, text, text)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.create_admin_system_notification(text, text, text, text)
  TO service_role;


-- =========================================================
-- 10. ENABLE NOTIFICATIONS REALTIME IF AVAILABLE
-- =========================================================

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_publication
    WHERE pubname = 'supabase_realtime'
  )
  AND NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'notifications'
  ) THEN
    ALTER PUBLICATION supabase_realtime
      ADD TABLE public.notifications;
  END IF;
END;
$$;


-- =========================================================
-- 11. REFRESH POSTGREST SCHEMA CACHE
-- =========================================================

NOTIFY pgrst, 'reload schema';

COMMIT;
