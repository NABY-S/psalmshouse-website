-- Read-only inspection only. Compare definitions with an isolated reference
-- database built from this repository's baseline and ordered migrations.
-- Marker presence is not proof that a migration ran or that all effects match.
BEGIN TRANSACTION READ ONLY;

SELECT version, name, cardinality(statements) AS statement_count,
  encode(sha256(convert_to(array_to_string(statements, E'\n'), 'UTF8')), 'hex') AS statements_sha256
FROM supabase_migrations.schema_migrations
ORDER BY version;

WITH expected(version, kind, relation_name, object_name) AS (
  VALUES
    ('20261212000100', 'table', '', 'consultation_types'),
    ('20261212000100', 'table', '', 'consultation_settings'),
    ('20261212000100', 'table', '', 'consultation_availability'),
    ('20261212000100', 'table', '', 'consultation_bookings'),
    ('20261212000100', 'table', '', 'consultation_rate_limits'),
    ('20261212000100', 'rls', '', 'consultation_types'),
    ('20261212000100', 'rls', '', 'consultation_bookings'),
    ('20261212000100', 'function', '', 'create_consultation_booking(uuid,text,text,text,text,text,text,timestamp with time zone)'),
    ('20261212000200', 'grant', 'users', 'service_role:SELECT'),
    ('20261212181000', 'column', 'consultation_bookings', 'cancellation_token_hash'),
    ('20261212181000', 'constraint', 'consultation_bookings', 'consultation_bookings_cancellation_token_hash_format'),
    ('20261212181000', 'index', '', 'consultation_bookings_cancellation_token_hash_uidx'),
    ('20261212181000', 'function', '', 'cancel_consultation_booking(text)'),
    ('20261212181000', 'function', '', 'create_consultation_booking_with_cancellation(uuid,text,text,text,text,text,text,timestamp with time zone,text)'),
    ('20261212181000', 'function_grant', 'cancel_consultation_booking(text)', 'service_role:EXECUTE'),
    ('20261215170000', 'table', '', 'contact_enquiries'),
    ('20261215170000', 'table', '', 'notifications'),
    ('20261215170000', 'table', '', 'contact_submission_rate_limits'),
    ('20261215170000', 'column', 'contact_enquiries', 'submission_key'),
    ('20261215170000', 'column', 'notifications', 'recipient_user_id'),
    ('20261215170000', 'rls', '', 'contact_enquiries'),
    ('20261215170000', 'rls', '', 'notifications'),
    ('20261215170000', 'grant', 'contact_enquiries', 'authenticated:SELECT'),
    ('20261215170000', 'grant', 'notifications', 'authenticated:SELECT'),
    ('20261215170000', 'function', '', 'check_contact_submission_rate_limit(text)'),
    ('20261215170000', 'function', '', 'notify_consultation_booking_created()'),
    ('20261215170000', 'function', '', 'notify_contact_enquiry_delivered()'),
    ('20261215170000', 'trigger', 'consultation_bookings', 'consultation_booking_notification'),
    ('20261215170000', 'trigger', 'contact_enquiries', 'contact_enquiry_notification'),
    ('20261219220000', 'column', 'contact_enquiries', 'delivery_status'),
    ('20261219220000', 'column', 'notifications', 'read_at'),
    ('20261219220000', 'policy', 'contact_enquiries', 'contact_enquiries_manager_read'),
    ('20261219220000', 'policy', 'notifications', 'notifications_recipient_read'),
    ('20261219220000', 'policy', 'notifications', 'notifications_recipient_update'),
    ('20261219220000', 'index', '', 'contact_enquiries_submitted_at_idx'),
    ('20261219220000', 'index', '', 'notifications_recipient_created_at_idx'),
    ('20261219233000', 'table', '', 'event_payments'),
    ('20261219233000', 'table', '', 'event_attendees'),
    ('20261219233000', 'table', '', 'event_tickets'),
    ('20261219233000', 'table', '', 'event_refunds'),
    ('20261219233000', 'table', '', 'event_payment_webhooks'),
    ('20261219233000', 'table', '', 'event_payment_audit'),
    ('20261219233000', 'rls', '', 'event_payments'),
    ('20261219233000', 'rls', '', 'event_refunds'),
    ('20261219233000', 'policy', 'event_payments', 'event_payments_manager_read'),
    ('20261219233000', 'policy', 'event_refunds', 'event_refunds_manager_read'),
    ('20261219233000', 'trigger', 'registrations', 'registrations_snapshot_event'),
    ('20261219233000', 'trigger', 'registrations', 'registrations_protect_payment_fields'),
    ('20261219233100', 'column', 'registrations', 'registration_request_id'),
    ('20261219233100', 'index', '', 'registrations_request_id_uidx'),
    ('20261219233100', 'index', '', 'event_payments_provider_transaction_uidx'),
    ('20261219233100', 'function', '', 'reserve_event_registration(uuid,text,text,text,jsonb,text,text,uuid)'),
    ('20261219233100', 'trigger', 'registrations', 'registrations_protect_request_id'),
    ('20261219233200', 'index', '', 'event_refunds_provider_refund_id_uidx'),
    ('20261219233200', 'function', '', 'request_event_refund(uuid,bigint,text,text,uuid)'),
    ('20261219233200', 'function', '', 'record_event_refund_status(text,text,bigint,text,text,text,text)'),
    ('20261219233200', 'function_grant', 'request_event_refund(uuid,bigint,text,text,uuid)', 'service_role:EXECUTE'),
    ('20261219233300', 'function', '', 'record_verified_event_payment(text,text,bigint,text,text,text)'),
    ('20261219233300', 'function', '', 'record_event_payment_initialization_failure(text)'),
    ('20261219233400', 'table', '', 'event_payment_returns'),
    ('20261219233400', 'rls', '', 'event_payment_returns'),
    ('20261219233400', 'index', '', 'event_payment_returns_expiry_idx'),
    ('20261219233400', 'function', '', 'begin_event_payment_return(text,text,text)'),
    ('20261219233400', 'function', '', 'read_event_payment_return(text,text)')
), observed AS (
  SELECT e.*, CASE kind
    WHEN 'table' THEN EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = object_name AND c.relkind IN ('r', 'p')
    )
    WHEN 'index' THEN EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = object_name AND c.relkind IN ('i', 'I')
    )
    WHEN 'rls' THEN EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = object_name AND c.relrowsecurity
    )
    WHEN 'column' THEN EXISTS (
      SELECT 1 FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = relation_name
        AND a.attname = object_name AND a.attnum > 0 AND NOT a.attisdropped
    )
    WHEN 'constraint' THEN EXISTS (
      SELECT 1 FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = relation_name AND k.conname = object_name
    )
    WHEN 'trigger' THEN EXISTS (
      SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = relation_name
        AND t.tgname = object_name AND NOT t.tgisinternal
    )
    WHEN 'policy' THEN EXISTS (
      SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public'
        AND p.tablename = relation_name AND p.policyname = object_name
    )
    WHEN 'function' THEN to_regprocedure('public.' || object_name) IS NOT NULL
    WHEN 'grant' THEN EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
      JOIN pg_roles r ON r.oid = a.grantee
      WHERE n.nspname = 'public' AND c.relname = relation_name
        AND r.rolname = split_part(object_name, ':', 1)
        AND a.privilege_type = split_part(object_name, ':', 2)
    )
    WHEN 'function_grant' THEN EXISTS (
      SELECT 1 FROM pg_proc p
      CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      JOIN pg_roles r ON r.oid = a.grantee
      WHERE p.oid = to_regprocedure('public.' || relation_name)
        AND r.rolname = split_part(object_name, ':', 1)
        AND a.privilege_type = split_part(object_name, ':', 2)
    )
  END AS present
  FROM expected e
)
SELECT version,
  EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations m WHERE m.version = o.version) AS recorded,
  count(*) FILTER (WHERE present) AS markers_present,
  count(*) AS markers_checked,
  coalesce(array_agg(kind || ':' || CASE WHEN relation_name = '' THEN '' ELSE relation_name || '.' END || object_name
    ORDER BY kind, relation_name, object_name) FILTER (WHERE NOT present), ARRAY[]::text[]) AS missing_markers,
  CASE
    WHEN EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations m WHERE m.version = o.version)
      AND count(*) FILTER (WHERE present) < count(*)
      THEN 'recorded; missing inspected markers; partial state or drift requires review'
    WHEN EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations m WHERE m.version = o.version)
      THEN 'recorded; effects require verification'
    WHEN count(*) FILTER (WHERE present) = count(*)
      THEN 'unrecorded; inspected markers present; definitions and effects unresolved'
    WHEN count(*) FILTER (WHERE present) = 0
      THEN 'unrecorded; no inspected markers; history and effects unresolved'
    ELSE 'unrecorded; some inspected markers missing; partial state or drift requires review'
  END AS assessment
FROM observed o
GROUP BY version ORDER BY version;

-- Full definitions for comparison; includes no application rows or secret values.
WITH relevant_tables AS (
  SELECT c.oid, c.relname, c.relrowsecurity, c.relforcerowsecurity, c.relacl, c.relowner
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
    AND c.relname IN ('users', 'events', 'registrations', 'consultation_types',
      'consultation_settings', 'consultation_availability', 'consultation_bookings',
      'consultation_rate_limits', 'contact_enquiries', 'notifications',
      'contact_submission_rate_limits', 'event_payments', 'event_attendees',
      'event_tickets', 'event_refunds', 'event_payment_webhooks',
      'event_payment_audit', 'event_payment_returns')
), objects AS (
  SELECT 'table' AS kind, t.relname AS name,
    jsonb_build_array(t.relrowsecurity, t.relforcerowsecurity, t.relacl::text, pg_get_userbyid(t.relowner)) AS definition
  FROM relevant_tables t
  UNION ALL
  SELECT 'column', t.relname || '.' || a.attname,
    jsonb_build_array(format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attidentity,
      a.attgenerated, pg_get_expr(d.adbin, d.adrelid), a.attacl::text)
  FROM relevant_tables t JOIN pg_attribute a ON a.attrelid = t.oid
  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE a.attnum > 0 AND NOT a.attisdropped
  UNION ALL
  SELECT 'constraint', t.relname || '.' || k.conname,
    jsonb_build_array(pg_get_constraintdef(k.oid), k.convalidated, k.condeferrable, k.condeferred)
  FROM relevant_tables t JOIN pg_constraint k ON k.conrelid = t.oid
  UNION ALL
  SELECT 'index', t.relname || '.' || i.relname,
    jsonb_build_array(pg_get_indexdef(i.oid), x.indisvalid, x.indisready)
  FROM relevant_tables t JOIN pg_index x ON x.indrelid = t.oid JOIN pg_class i ON i.oid = x.indexrelid
  UNION ALL
  SELECT 'trigger', t.relname || '.' || tr.tgname, jsonb_build_array(pg_get_triggerdef(tr.oid), tr.tgenabled)
  FROM relevant_tables t JOIN pg_trigger tr ON tr.tgrelid = t.oid WHERE NOT tr.tgisinternal
  UNION ALL
  SELECT 'policy', t.relname || '.' || p.polname,
    jsonb_build_array(p.polcmd, p.polpermissive,
      ARRAY(SELECT coalesce(r.rolname, 'PUBLIC') FROM unnest(p.polroles) role_id
        LEFT JOIN pg_roles r ON r.oid = role_id ORDER BY 1),
      pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid))
  FROM relevant_tables t JOIN pg_policy p ON p.polrelid = t.oid
  UNION ALL
  SELECT 'function', p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
    jsonb_build_array(pg_get_functiondef(p.oid), p.proacl::text, pg_get_userbyid(p.proowner))
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.prokind = 'f'
    AND (p.proname ~ '(consultation|contact|notification|registration|payment|refund|ticket|event)'
      OR p.proname IN ('can_manage', 'current_role_name'))
)
SELECT kind, name, definition FROM objects ORDER BY kind, name;

SELECT extname, extversion FROM pg_extension WHERE extname IN ('pgcrypto', 'btree_gist') ORDER BY extname;
COMMIT;
