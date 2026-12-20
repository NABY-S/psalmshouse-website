DO $$
BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NULL THEN
    RAISE EXCEPTION 'Migration history is required before installing consultation migrations.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '20261212'
  ) THEN
    RAISE EXCEPTION 'Legacy consultation migration history must be reconciled before continuing.';
  END IF;

  IF (
    to_regclass('public.consultation_types') IS NOT NULL OR
    to_regclass('public.consultation_settings') IS NOT NULL OR
    to_regclass('public.consultation_availability') IS NOT NULL OR
    to_regclass('public.consultation_bookings') IS NOT NULL OR
    to_regclass('public.consultation_rate_limits') IS NOT NULL OR
    EXISTS (
      SELECT 1
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname IN (
        'set_consultation_blocked_range', 'touch_consultation_updated_at',
        'check_consultation_rate_limit', 'get_consultation_slots',
        'get_consultation_calendar', 'create_consultation_booking',
        'reschedule_consultation_booking'
      )
    )
  ) AND NOT EXISTS (
    SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '20261212000100'
  ) THEN
    RAISE EXCEPTION 'Existing consultation objects have no recorded consultation migration; manual review is required.';
  END IF;
END;
$$;
