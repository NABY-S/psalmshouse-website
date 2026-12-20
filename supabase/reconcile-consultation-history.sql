-- Run only during a maintenance window, after reviewing history and a tested backup.
-- No consultation object, data, or permission is changed by this transaction.
-- The reference catalog fingerprint was generated from the archived SQL on PostgreSQL 17.
-- Changed schema or seed data, or different catalog formatting, requires manual review.
BEGIN ISOLATION LEVEL SERIALIZABLE;
SET LOCAL search_path = pg_catalog, public;

LOCK TABLE supabase_migrations.schema_migrations IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public.consultation_types, public.consultation_settings,
  public.consultation_availability, public.consultation_bookings,
  public.consultation_rate_limits, public.users IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
  legacy_name text;
  legacy_statements text[];
  observed_schema text;
  missing_privilege text;
  is_legacy boolean;
BEGIN
  SELECT name, statements INTO legacy_name, legacy_statements
  FROM supabase_migrations.schema_migrations WHERE version = '20261212';
  is_legacy := FOUND;

  IF is_legacy THEN
    IF EXISTS (
      SELECT 1 FROM supabase_migrations.schema_migrations
      WHERE version IN ('20261212000000', '20261212000100', '20261212000200')
    ) THEN
      RAISE EXCEPTION 'Conflicting replacement migration history; manual review is required.';
    END IF;
    IF legacy_name = 'consultation_bookings' THEN
      IF encode(sha256(convert_to(array_to_string(legacy_statements, E'\n'), 'UTF8')), 'hex')
         IS DISTINCT FROM 'f3d3831d662e7b37ac23bbca3cb5a1c7f2f45d2825726f4340f8cb872f0db6c0' THEN
        RAISE EXCEPTION 'Legacy consultation statements do not match the archived SQL.';
      END IF;
    ELSIF legacy_name = 'grant_service_role_users_select' THEN
      IF encode(sha256(convert_to(array_to_string(legacy_statements, E'\n'), 'UTF8')), 'hex')
         IS DISTINCT FROM '5eb4c7bfdc5cac4da621aa160d8f9c984e681dee26b52f6c802cfc196b3c10a8' THEN
        RAISE EXCEPTION 'Legacy grant statements do not match the archived SQL.';
      END IF;
    ELSE
      RAISE EXCEPTION 'Unrecognized legacy migration history; manual review is required.';
    END IF;
  ELSE
    IF (SELECT count(*) FROM supabase_migrations.schema_migrations
        WHERE (version, name) IN (
          ('20261212000000', 'check_legacy_consultation_history'),
          ('20261212000100', 'consultation_bookings'),
          ('20261212000200', 'grant_service_role_users_select')
        )) <> 3 THEN
      RAISE EXCEPTION 'Expected reconciled migration history was not found; manual review is required.';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM supabase_migrations.schema_migrations
      WHERE version = '20261212000100' AND (
        encode(sha256(convert_to(array_to_string(statements, E'\n'), 'UTF8')), 'hex')
          = 'f3d3831d662e7b37ac23bbca3cb5a1c7f2f45d2825726f4340f8cb872f0db6c0'
        OR statements = ARRAY['-- Consultation SQL effects independently verified by reconciliation.']
      )
    ) THEN
      RAISE EXCEPTION 'Reconciled consultation statements do not match the archived SQL or verification marker.';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM supabase_migrations.schema_migrations
      WHERE version = '20261212000200' AND (
        encode(sha256(convert_to(array_to_string(statements, E'\n'), 'UTF8')), 'hex')
          = '5eb4c7bfdc5cac4da621aa160d8f9c984e681dee26b52f6c802cfc196b3c10a8'
        OR statements = ARRAY['grant select on table public.users to service_role;']
        OR statements = ARRAY['-- Direct service_role SELECT grant independently verified by reconciliation.']
      )
    ) THEN
      RAISE EXCEPTION 'Reconciled grant statements do not match the archived SQL or verification marker.';
    END IF;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pgcrypto')
     OR NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'btree_gist') THEN
    RAISE EXCEPTION 'Required consultation extensions are missing.';
  END IF;

  WITH consultation_tables AS (
    SELECT c.oid, c.relname, c.relrowsecurity, c.relforcerowsecurity
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r'
      AND c.relname IN ('consultation_types', 'consultation_settings',
        'consultation_availability', 'consultation_bookings', 'consultation_rate_limits')
  ), objects AS (
    SELECT 'table' AS kind, t.relname AS name,
      jsonb_build_array(t.relrowsecurity, t.relforcerowsecurity) AS definition
    FROM consultation_tables t
    UNION ALL
    SELECT 'column', t.relname || '.' || a.attname,
      jsonb_build_array(format_type(a.atttypid, a.atttypmod), a.attnotnull,
        a.attidentity, a.attgenerated, co.collname, pg_get_expr(d.adbin, d.adrelid))
    FROM consultation_tables t JOIN pg_attribute a ON a.attrelid = t.oid
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    LEFT JOIN pg_collation co ON co.oid = a.attcollation
    WHERE a.attnum > 0 AND NOT a.attisdropped
      AND NOT (t.relname = 'consultation_bookings' AND a.attname = 'cancellation_token_hash')
    UNION ALL
    SELECT 'constraint', t.relname || '.' || k.conname,
      jsonb_build_array(pg_get_constraintdef(k.oid), k.convalidated, k.condeferrable, k.condeferred)
    FROM consultation_tables t JOIN pg_constraint k ON k.conrelid = t.oid
    WHERE k.conname <> 'consultation_bookings_cancellation_token_hash_format'
    UNION ALL
    SELECT 'index', t.relname || '.' || idx.relname,
      jsonb_build_array(pg_get_indexdef(i.indexrelid), i.indisvalid, i.indisready)
    FROM consultation_tables t JOIN pg_index i ON i.indrelid = t.oid
    JOIN pg_class idx ON idx.oid = i.indexrelid
    WHERE idx.relname <> 'consultation_bookings_cancellation_token_hash_uidx'
    UNION ALL
    SELECT 'trigger', t.relname || '.' || tr.tgname,
      jsonb_build_array(pg_get_triggerdef(tr.oid), tr.tgenabled)
    FROM consultation_tables t JOIN pg_trigger tr ON tr.tgrelid = t.oid
    WHERE NOT tr.tgisinternal AND tr.tgname <> 'consultation_booking_notification'
    UNION ALL
    SELECT 'policy', t.relname || '.' || p.polname,
      jsonb_build_array(p.polcmd, p.polpermissive,
        ARRAY(SELECT coalesce(r.rolname, 'PUBLIC') FROM unnest(p.polroles) role_id
              LEFT JOIN pg_roles r ON r.oid = role_id ORDER BY 1),
        pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid))
    FROM consultation_tables t JOIN pg_policy p ON p.polrelid = t.oid
    UNION ALL
    SELECT 'function', p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
      jsonb_build_array(pg_get_functiondef(p.oid))
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname IN (
      'set_consultation_blocked_range', 'touch_consultation_updated_at',
      'check_consultation_rate_limit', 'get_consultation_slots',
      'get_consultation_calendar', 'create_consultation_booking',
      'reschedule_consultation_booking'
    )
  )
  SELECT encode(sha256(convert_to(
    coalesce(jsonb_agg(jsonb_build_array(kind, name, definition) ORDER BY kind, name)::text, '[]'),
    'UTF8')), 'hex')
  INTO observed_schema FROM objects;

  IF observed_schema IS DISTINCT FROM '37bdbcb1ae7f219129cbb68c09cd9fdaca1f311803cdf723e23df8c912dd9e1e' THEN
    RAISE EXCEPTION 'Consultation SQL effects do not match the verified reference schema (%).', observed_schema;
  END IF;

  WITH required(table_name, role_name, privilege) AS (
    VALUES
      ('consultation_types', 'anon', 'SELECT'),
      ('consultation_types', 'authenticated', 'SELECT'),
      ('consultation_types', 'authenticated', 'INSERT'),
      ('consultation_types', 'authenticated', 'UPDATE'),
      ('consultation_types', 'authenticated', 'DELETE'),
      ('consultation_settings', 'authenticated', 'SELECT'),
      ('consultation_settings', 'authenticated', 'UPDATE'),
      ('consultation_availability', 'authenticated', 'SELECT'),
      ('consultation_availability', 'authenticated', 'INSERT'),
      ('consultation_availability', 'authenticated', 'UPDATE'),
      ('consultation_availability', 'authenticated', 'DELETE'),
      ('consultation_bookings', 'authenticated', 'SELECT'),
      ('consultation_bookings', 'authenticated', 'UPDATE')
    UNION ALL
    SELECT t.name, 'service_role', p.name
    FROM unnest(ARRAY['consultation_types', 'consultation_settings',
      'consultation_availability', 'consultation_bookings']) t(name)
    CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE',
      'TRUNCATE', 'REFERENCES', 'TRIGGER']) p(name)
  )
  SELECT table_name || ':' || role_name || ':' || privilege INTO missing_privilege
  FROM required r
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
    JOIN pg_roles role ON role.oid = a.grantee
    WHERE n.nspname = 'public' AND c.relname = r.table_name
      AND role.rolname = r.role_name AND a.privilege_type = r.privilege
  )
  LIMIT 1;
  IF missing_privilege IS NOT NULL THEN
    RAISE EXCEPTION 'Required direct table grant is missing: %.', missing_privilege;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
    JOIN pg_roles role ON role.oid = a.grantee
    WHERE n.nspname = 'public' AND c.relname = 'users'
      AND role.rolname = 'service_role' AND a.privilege_type = 'SELECT'
  ) THEN
    RAISE EXCEPTION 'The original direct service_role SELECT grant on public.users is missing.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
    LEFT JOIN pg_roles role ON role.oid = a.grantee
    WHERE n.nspname = 'public' AND c.relname = 'consultation_rate_limits'
      AND (a.grantee = 0 OR role.rolname IN ('anon', 'authenticated'))
  ) THEN
    RAISE EXCEPTION 'Consultation rate-limit permissions do not match the original revocations.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname IN (
      'check_consultation_rate_limit', 'get_consultation_slots',
      'get_consultation_calendar', 'create_consultation_booking',
      'reschedule_consultation_booking'
    ) AND (
      NOT EXISTS (
        SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
        JOIN pg_roles role ON role.oid = a.grantee
        WHERE role.rolname = 'service_role' AND a.privilege_type = 'EXECUTE'
      ) OR EXISTS (
        SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
        LEFT JOIN pg_roles role ON role.oid = a.grantee
        WHERE a.grantee = 0 OR role.rolname IN ('anon', 'authenticated')
      )
    )
  ) THEN
    RAISE EXCEPTION 'Consultation function permissions do not match the original grants and revocations.';
  END IF;

  IF NOT EXISTS (
       SELECT 1 FROM public.consultation_settings
       WHERE singleton AND timezone = 'Africa/Accra' AND approval_mode = 'manual'
         AND booking_notice_hours = 24 AND booking_window_days = 60 AND buffer_minutes = 15
         AND administrator_email = 'info@psalmshouse.com'
     )
     OR EXISTS (
       SELECT 1 FROM (VALUES
         ('Initial Discovery Call', 'A focused conversation to understand your needs and identify next steps.', 30, 1),
         ('Business Consultation', 'Practical advice tailored to your organization and its priorities.', 45, 2),
         ('Strategy Session', 'An in-depth working session for strategic questions and decisions.', 60, 3),
         ('Follow-up Consultation', 'Continue a previous discussion and review progress or next steps.', 30, 4)
       ) AS expected(name, description, duration, sort_order)
       WHERE NOT EXISTS (
         SELECT 1 FROM public.consultation_types t
         WHERE t.name = expected.name AND t.description = expected.description
           AND t.duration_minutes = expected.duration AND t.sort_order = expected.sort_order AND t.active
       )
     )
     OR EXISTS (
       SELECT 1 FROM generate_series(1, 5) d
       WHERE NOT EXISTS (
         SELECT 1 FROM public.consultation_availability a
         WHERE a.day_of_week = d AND a.specific_date IS NULL AND a.is_available
           AND a.start_time = time '09:00' AND a.end_time = time '17:00'
       )
     )
     OR EXISTS (
       SELECT 1 FROM public.consultation_bookings b
       WHERE b.blocked_range IS DISTINCT FROM tstzrange(
         b.starts_at - make_interval(mins => b.buffer_minutes),
         b.ends_at + make_interval(mins => b.buffer_minutes), '[)')
     ) THEN
    RAISE EXCEPTION 'Consultation data does not establish the original migration effects.';
  END IF;

  IF is_legacy THEN
    UPDATE supabase_migrations.schema_migrations
    SET version = CASE legacy_name
      WHEN 'consultation_bookings' THEN '20261212000100'
      ELSE '20261212000200'
    END
    WHERE version = '20261212';

    INSERT INTO supabase_migrations.schema_migrations (version, name, statements)
    VALUES ('20261212000000', 'check_legacy_consultation_history',
      ARRAY['-- Legacy history and current SQL effects verified by reconciliation.']);

    IF legacy_name = 'consultation_bookings' THEN
      INSERT INTO supabase_migrations.schema_migrations (version, name, statements)
      VALUES ('20261212000200', 'grant_service_role_users_select',
        ARRAY['-- Direct service_role SELECT grant independently verified by reconciliation.']);
    ELSE
      INSERT INTO supabase_migrations.schema_migrations (version, name, statements)
      VALUES ('20261212000100', 'consultation_bookings',
        ARRAY['-- Consultation SQL effects independently verified by reconciliation.']);
    END IF;
    RAISE NOTICE 'Consultation migration history reconciled.';
  ELSE
    RAISE NOTICE 'Consultation migration history and SQL effects are already reconciled.';
  END IF;
END;
$$;

COMMIT;
