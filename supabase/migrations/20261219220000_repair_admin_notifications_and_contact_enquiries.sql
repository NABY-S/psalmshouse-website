BEGIN;

-- This repair depends on the original migration's functions and triggers.
DO $$
BEGIN
  IF to_regclass('public.contact_enquiries') IS NULL
     OR to_regclass('public.notifications') IS NULL
     OR to_regclass('public.users') IS NULL
     OR to_regclass('public.consultation_bookings') IS NULL
     OR to_regclass('public.contact_submission_rate_limits') IS NULL
     OR to_regprocedure('public.can_manage()') IS NULL
     OR to_regprocedure('public.check_contact_submission_rate_limit(text)') IS NULL
     OR to_regprocedure('public.create_admin_system_notification(text,text,text,text)') IS NULL
     OR to_regprocedure('public.notify_consultation_booking_created()') IS NULL
     OR to_regprocedure('public.notify_contact_enquiry_delivered()') IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM pg_trigger
       WHERE tgrelid = 'public.consultation_bookings'::regclass
         AND tgname = 'consultation_booking_notification'
         AND NOT tgisinternal
         AND tgenabled IN ('O', 'A')
         AND tgtype = 5
         AND tgfoid = to_regprocedure('public.notify_consultation_booking_created()')
     )
     OR NOT EXISTS (
       SELECT 1 FROM pg_trigger
       WHERE tgrelid = 'public.contact_enquiries'::regclass
         AND tgname = 'contact_enquiry_notification'
         AND NOT tgisinternal
         AND tgenabled IN ('O', 'A')
         AND tgtype = 21
         AND tgfoid = to_regprocedure('public.notify_contact_enquiry_delivered()')
         AND tgattr::text = (
           SELECT attnum::text FROM pg_attribute
           WHERE attrelid = 'public.contact_enquiries'::regclass
             AND attname = 'delivery_status' AND NOT attisdropped
         )
     ) THEN
    RAISE EXCEPTION 'The original notifications migration must be applied before this repair.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_policies
    WHERE schemaname = 'public'
      AND (
        (tablename = 'contact_enquiries'
         AND policyname NOT IN ('contact_enquiries_manager_read'))
        OR
        (tablename = 'notifications'
         AND policyname NOT IN (
           'Authenticated users can insert notifications',
           'Authenticated users can read notifications',
           'Authenticated users can update notifications',
           'notifications_recipient_read',
           'notifications_recipient_update'
         ))
      )
  ) THEN
    RAISE EXCEPTION 'Unexpected notification or contact policy; review it before applying this repair.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_trigger
    WHERE tgrelid IN ('public.contact_enquiries'::regclass, 'public.notifications'::regclass)
      AND NOT tgisinternal
      AND NOT (tgrelid = 'public.contact_enquiries'::regclass
               AND tgname = 'contact_enquiry_notification')
  ) THEN
    RAISE EXCEPTION 'Unexpected notification or contact trigger; review it before applying this repair.';
  END IF;
END;
$$;

-- The original tables must retain their identities and existing primary keys.
DO $$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['contact_enquiries', 'notifications'] LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_attribute AS a
      JOIN pg_index AS i ON i.indrelid = a.attrelid
      WHERE a.attrelid = format('public.%I', table_name)::regclass
        AND a.attname = 'id'
        AND a.atttypid = 'uuid'::regtype
        AND NOT a.attisdropped
        AND i.indisprimary
        AND i.indnkeyatts = 1
        AND i.indkey[0] = a.attnum
    ) THEN
      RAISE EXCEPTION 'public.% must have its existing UUID id primary key.', table_name;
    END IF;
  END LOOP;
END;
$$;

ALTER TABLE public.contact_enquiries
  ADD COLUMN IF NOT EXISTS name text,
  ADD COLUMN IF NOT EXISTS status text,
  ADD COLUMN IF NOT EXISTS is_read boolean,
  ADD COLUMN IF NOT EXISTS created_at timestamptz,
  ADD COLUMN IF NOT EXISTS submission_key uuid,
  ADD COLUMN IF NOT EXISTS first_name text,
  ADD COLUMN IF NOT EXISTS last_name text,
  ADD COLUMN IF NOT EXISTS sender_name text,
  ADD COLUMN IF NOT EXISTS email text,
  ADD COLUMN IF NOT EXISTS phone text,
  ADD COLUMN IF NOT EXISTS organization text,
  ADD COLUMN IF NOT EXISTS service text,
  ADD COLUMN IF NOT EXISTS subject text,
  ADD COLUMN IF NOT EXISTS message text,
  ADD COLUMN IF NOT EXISTS delivery_status text,
  ADD COLUMN IF NOT EXISTS submitted_at timestamptz,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz;

ALTER TABLE public.notifications
  ADD COLUMN IF NOT EXISTS user_id uuid,
  ADD COLUMN IF NOT EXISTS message text,
  ADD COLUMN IF NOT EXISTS type text,
  ADD COLUMN IF NOT EXISTS link text,
  ADD COLUMN IF NOT EXISTS is_read boolean,
  ADD COLUMN IF NOT EXISTS recipient_user_id uuid,
  ADD COLUMN IF NOT EXISTS notification_type text,
  ADD COLUMN IF NOT EXISTS source_type text,
  ADD COLUMN IF NOT EXISTS source_id uuid,
  ADD COLUMN IF NOT EXISTS event_key text,
  ADD COLUMN IF NOT EXISTS title text,
  ADD COLUMN IF NOT EXISTS description text,
  ADD COLUMN IF NOT EXISTS target_path text,
  ADD COLUMN IF NOT EXISTS created_at timestamptz,
  ADD COLUMN IF NOT EXISTS read_at timestamptz;

-- Do not create notifications for historical enquiries during the backfill.
DO $$
DECLARE
  trigger_state "char";
BEGIN
  SELECT tgenabled INTO trigger_state
  FROM pg_trigger
  WHERE tgrelid = 'public.contact_enquiries'::regclass
    AND tgname = 'contact_enquiry_notification'
    AND NOT tgisinternal;

  ALTER TABLE public.contact_enquiries DISABLE TRIGGER contact_enquiry_notification;

  UPDATE public.contact_enquiries
  SET submission_key = COALESCE(submission_key, gen_random_uuid()),
      first_name = COALESCE(first_name, split_part(trim(COALESCE(NULLIF(name, ''), sender_name, '')), ' ', 1)),
      last_name = COALESCE(last_name, regexp_replace(trim(COALESCE(NULLIF(name, ''), sender_name, '')), '^\S+\s*', '')),
      sender_name = COALESCE(sender_name, NULLIF(name, ''), NULLIF(concat_ws(' ', first_name, last_name), ''), ''),
      email = COALESCE(email, ''),
      phone = COALESCE(phone, ''),
      organization = COALESCE(organization, ''),
      service = COALESCE(service, 'General enquiry'),
      subject = COALESCE(subject, 'Website enquiry'),
      message = COALESCE(message, ''),
      delivery_status = COALESCE(
        delivery_status,
        CASE WHEN lower(status) IN ('pending', 'sent', 'failed') THEN lower(status) END,
        'pending'
      ),
      submitted_at = COALESCE(submitted_at, created_at, now()),
      updated_at = COALESCE(updated_at, submitted_at, created_at, now())
  WHERE submission_key IS NULL OR first_name IS NULL OR last_name IS NULL
     OR sender_name IS NULL OR email IS NULL OR phone IS NULL
     OR organization IS NULL OR service IS NULL OR subject IS NULL
     OR message IS NULL OR delivery_status IS NULL OR submitted_at IS NULL
     OR updated_at IS NULL;

  IF trigger_state = 'O' THEN
    ALTER TABLE public.contact_enquiries ENABLE TRIGGER contact_enquiry_notification;
  ELSIF trigger_state = 'R' THEN
    ALTER TABLE public.contact_enquiries ENABLE REPLICA TRIGGER contact_enquiry_notification;
  ELSIF trigger_state = 'A' THEN
    ALTER TABLE public.contact_enquiries ENABLE ALWAYS TRIGGER contact_enquiry_notification;
  END IF;
END;
$$;

UPDATE public.notifications AS n
SET recipient_user_id = u.id
FROM public.users AS u
WHERE n.recipient_user_id IS NULL
  AND n.user_id = u.authentication_id;

UPDATE public.notifications
SET notification_type = COALESCE(
      notification_type,
      CASE
        WHEN lower(type) IN ('consultation_booking', 'contact_enquiry', 'system') THEN lower(type)
        WHEN lower(type) LIKE '%consult%' OR lower(type) LIKE '%booking%' THEN 'consultation_booking'
        WHEN lower(type) LIKE '%contact%' OR lower(type) LIKE '%enquir%' THEN 'contact_enquiry'
        ELSE 'system'
      END
    ),
    event_key = COALESCE(event_key, 'legacy:' || id::text),
    title = COALESCE(title, 'Notification'),
    description = COALESCE(NULLIF(description, ''), message, ''),
    target_path = COALESCE(
      NULLIF(NULLIF(target_path, ''), '#/notifications'),
      NULLIF(link, ''),
      NULLIF(target_path, ''),
      '#/notifications'
    ),
    created_at = COALESCE(created_at, now()),
    read_at = COALESCE(read_at, CASE WHEN is_read THEN COALESCE(created_at, now()) END)
WHERE notification_type IS NULL OR event_key IS NULL OR title IS NULL
   OR description IS NULL OR (description = '' AND COALESCE(message, '') <> '')
   OR target_path IS NULL OR (target_path IN ('', '#/notifications') AND COALESCE(link, '') <> '')
   OR created_at IS NULL
   OR (read_at IS NULL AND is_read IS TRUE);

UPDATE public.notifications
SET source_type = notification_type
WHERE source_type IS NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.notifications AS n
    LEFT JOIN public.users AS u ON u.id = n.recipient_user_id
    WHERE n.recipient_user_id IS NULL OR u.id IS NULL
  ) THEN
    RAISE EXCEPTION 'Some notification recipients cannot be mapped to public.users; no changes were applied.';
  END IF;
END;
$$;

ALTER TABLE public.contact_enquiries
  ALTER COLUMN submission_key SET DEFAULT gen_random_uuid(),
  ALTER COLUMN submission_key SET NOT NULL,
  ALTER COLUMN first_name SET NOT NULL,
  ALTER COLUMN last_name SET NOT NULL,
  ALTER COLUMN sender_name SET NOT NULL,
  ALTER COLUMN email SET NOT NULL,
  ALTER COLUMN phone SET DEFAULT '',
  ALTER COLUMN phone SET NOT NULL,
  ALTER COLUMN organization SET DEFAULT '',
  ALTER COLUMN organization SET NOT NULL,
  ALTER COLUMN service SET NOT NULL,
  ALTER COLUMN subject SET NOT NULL,
  ALTER COLUMN message SET NOT NULL,
  ALTER COLUMN delivery_status SET DEFAULT 'pending',
  ALTER COLUMN delivery_status SET NOT NULL,
  ALTER COLUMN submitted_at SET DEFAULT now(),
  ALTER COLUMN submitted_at SET NOT NULL,
  ALTER COLUMN updated_at SET DEFAULT now(),
  ALTER COLUMN updated_at SET NOT NULL;

ALTER TABLE public.notifications
  ALTER COLUMN recipient_user_id SET NOT NULL,
  ALTER COLUMN notification_type SET NOT NULL,
  ALTER COLUMN source_type SET NOT NULL,
  ALTER COLUMN event_key SET NOT NULL,
  ALTER COLUMN title SET NOT NULL,
  ALTER COLUMN description SET DEFAULT '',
  ALTER COLUMN description SET NOT NULL,
  ALTER COLUMN target_path SET DEFAULT '#/notifications',
  ALTER COLUMN target_path SET NOT NULL,
  ALTER COLUMN created_at SET DEFAULT now(),
  ALTER COLUMN created_at SET NOT NULL;

-- Unknown mandatory columns could make a booking or contact insert fail.
DO $$
DECLARE
  incompatible_column text;
BEGIN
  SELECT format('%s.%I', a.attrelid::regclass, a.attname)
  INTO incompatible_column
  FROM pg_attribute AS a
  WHERE a.attrelid IN ('public.contact_enquiries'::regclass, 'public.notifications'::regclass)
    AND a.attnum > 0 AND NOT a.attisdropped AND a.attnotnull
    AND a.attgenerated = ''
    AND NOT (
      (a.attname = 'id' AND (a.atthasdef OR a.attidentity <> ''))
      OR
      (a.attrelid = 'public.notifications'::regclass
       AND a.attname = 'created_at' AND a.atthasdef)
      OR
      (a.attrelid = 'public.contact_enquiries'::regclass AND a.attname IN (
        'submission_key', 'first_name', 'last_name', 'sender_name', 'email', 'phone',
        'organization', 'service', 'subject', 'message', 'delivery_status', 'submitted_at', 'updated_at'
      ))
      OR
      (a.attrelid = 'public.notifications'::regclass AND a.attname IN (
        'recipient_user_id', 'notification_type', 'source_type', 'event_key', 'title', 'description', 'target_path'
      ))
    )
  LIMIT 1;
  IF incompatible_column IS NOT NULL THEN
    RAISE EXCEPTION 'Required column % is not supplied by the application; review it before repair.', incompatible_column;
  END IF;
END;
$$;

DO $$
DECLARE
  item record;
  existing_definition text;
  expected_definition text;
BEGIN
  FOR item IN
    SELECT * FROM (VALUES
      ('contact_enquiries', 'contact_enquiries_repair_delivery_status_check', 'delivery_status', 'pending', 'sent', 'failed'),
      ('notifications', 'notifications_repair_notification_type_check', 'notification_type', 'consultation_booking', 'contact_enquiry', 'system'),
      ('notifications', 'notifications_repair_source_type_check', 'source_type', 'consultation_booking', 'contact_enquiry', 'system')
    ) AS checks(table_name, constraint_name, column_name, value1, value2, value3)
  LOOP
    expected_definition := format(
      'CHECK ((%I = ANY (ARRAY[%L::text, %L::text, %L::text])))',
      item.column_name, item.value1, item.value2, item.value3
    );
    SELECT pg_get_constraintdef(oid) INTO existing_definition
    FROM pg_constraint
    WHERE conrelid = format('public.%I', item.table_name)::regclass
      AND conname = item.constraint_name
      AND convalidated;
    IF existing_definition IS NULL THEN
      EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (%I IN (%L, %L, %L))',
        item.table_name, item.constraint_name, item.column_name, item.value1, item.value2, item.value3);
    ELSIF existing_definition <> expected_definition THEN
      RAISE EXCEPTION 'Unexpected definition for constraint %; review it before repair.', item.constraint_name;
    END IF;
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.notifications'::regclass
      AND contype = 'f'
      AND conkey = ARRAY[(SELECT attnum FROM pg_attribute
                          WHERE attrelid = 'public.notifications'::regclass
                            AND attname = 'recipient_user_id')]::smallint[]
      AND confrelid = 'public.users'::regclass
      AND confkey = ARRAY[(SELECT attnum FROM pg_attribute
                           WHERE attrelid = 'public.users'::regclass
                             AND attname = 'id')]::smallint[]
      AND confdeltype = 'c'
      AND convalidated
  ) THEN
    ALTER TABLE public.notifications
      ADD CONSTRAINT notifications_repair_recipient_user_id_fkey
      FOREIGN KEY (recipient_user_id) REFERENCES public.users(id) ON DELETE CASCADE;
  END IF;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index AS i
    WHERE i.indrelid = 'public.contact_enquiries'::regclass
      AND i.indisunique AND i.indisvalid AND i.indimmediate
      AND i.indpred IS NULL AND i.indexprs IS NULL AND i.indnkeyatts = 1
      AND i.indkey[0] = (SELECT attnum FROM pg_attribute
                         WHERE attrelid = i.indrelid AND attname = 'submission_key')
  ) THEN
    CREATE UNIQUE INDEX contact_enquiries_repair_submission_key_uidx
      ON public.contact_enquiries (submission_key);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_index AS i
    WHERE i.indrelid = 'public.notifications'::regclass
      AND i.indisunique AND i.indisvalid AND i.indimmediate
      AND i.indpred IS NULL AND i.indexprs IS NULL AND i.indnkeyatts = 2
      AND i.indkey[0] = (SELECT attnum FROM pg_attribute
                         WHERE attrelid = i.indrelid AND attname = 'recipient_user_id')
      AND i.indkey[1] = (SELECT attnum FROM pg_attribute
                         WHERE attrelid = i.indrelid AND attname = 'event_key')
  ) THEN
    CREATE UNIQUE INDEX notifications_repair_recipient_event_uidx
      ON public.notifications (recipient_user_id, event_key);
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS contact_enquiries_submitted_at_idx
  ON public.contact_enquiries (submitted_at DESC) WHERE delivery_status = 'sent';
CREATE INDEX IF NOT EXISTS notifications_recipient_created_at_idx
  ON public.notifications (recipient_user_id, created_at DESC);

ALTER TABLE public.contact_enquiries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.contact_enquiries, public.notifications FROM PUBLIC, anon, authenticated;
DO $$
DECLARE
  col record;
BEGIN
  FOR col IN
    SELECT c.relname, a.attname
    FROM pg_attribute AS a
    JOIN pg_class AS c ON c.oid = a.attrelid
    WHERE c.oid IN ('public.contact_enquiries'::regclass, 'public.notifications'::regclass)
      AND a.attnum > 0 AND NOT a.attisdropped
  LOOP
    EXECUTE format('REVOKE ALL (%I) ON public.%I FROM PUBLIC, anon, authenticated', col.attname, col.relname);
  END LOOP;
END;
$$;

GRANT SELECT ON public.contact_enquiries, public.notifications TO authenticated;
GRANT UPDATE (read_at) ON public.notifications TO authenticated;
GRANT ALL ON public.contact_enquiries, public.notifications TO service_role;

DROP POLICY IF EXISTS "Authenticated users can insert notifications" ON public.notifications;
DROP POLICY IF EXISTS "Authenticated users can read notifications" ON public.notifications;
DROP POLICY IF EXISTS "Authenticated users can update notifications" ON public.notifications;
DROP POLICY IF EXISTS contact_enquiries_manager_read ON public.contact_enquiries;
DROP POLICY IF EXISTS notifications_recipient_read ON public.notifications;
DROP POLICY IF EXISTS notifications_recipient_update ON public.notifications;

CREATE POLICY contact_enquiries_manager_read ON public.contact_enquiries
  FOR SELECT TO authenticated
  USING (public.can_manage() AND delivery_status = 'sent');

CREATE POLICY notifications_recipient_read ON public.notifications
  FOR SELECT TO authenticated
  USING (
    public.can_manage()
    AND recipient_user_id = (
      SELECT u.id FROM public.users AS u
      WHERE u.authentication_id = auth.uid() AND u.active
      LIMIT 1
    )
  );

CREATE POLICY notifications_recipient_update ON public.notifications
  FOR UPDATE TO authenticated
  USING (
    public.can_manage()
    AND recipient_user_id = (
      SELECT u.id FROM public.users AS u
      WHERE u.authentication_id = auth.uid() AND u.active
      LIMIT 1
    )
  )
  WITH CHECK (
    public.can_manage()
    AND recipient_user_id = (
      SELECT u.id FROM public.users AS u
      WHERE u.authentication_id = auth.uid() AND u.active
      LIMIT 1
    )
  );

NOTIFY pgrst, 'reload schema';
COMMIT;
