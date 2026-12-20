BEGIN;

CREATE TABLE public.event_payment_returns (
  flow_id text PRIMARY KEY CHECK (flow_id ~ '^[0-9a-f]{32}$'),
  token_hash text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  payment_id uuid NOT NULL REFERENCES public.event_payments(id) ON DELETE RESTRICT,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '15 minutes')
);

CREATE INDEX event_payment_returns_expiry_idx ON public.event_payment_returns (expires_at);
ALTER TABLE public.event_payment_returns ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.event_payment_returns FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.begin_event_payment_return(p_reference text, p_flow_id text, p_token_hash text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  DELETE FROM public.event_payment_returns WHERE expires_at <= now();
  INSERT INTO public.event_payment_returns (flow_id, token_hash, payment_id)
  SELECT p_flow_id, p_token_hash, id
  FROM public.event_payments WHERE provider_reference = p_reference;
  RETURN FOUND;
END;
$$;

CREATE FUNCTION public.read_event_payment_return(p_flow_id text, p_token_hash text)
RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT jsonb_build_object('reference', p.provider_reference, 'event_slug', e.slug)
  FROM public.event_payment_returns AS r
  JOIN public.event_payments AS p ON p.id = r.payment_id
  JOIN public.registrations AS registration ON registration.id = p.registration_id
  LEFT JOIN public.events AS e ON e.id = registration.event_id
  WHERE r.flow_id = p_flow_id AND r.token_hash = p_token_hash AND r.expires_at > now();
$$;

REVOKE ALL ON FUNCTION public.begin_event_payment_return(text, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.read_event_payment_return(text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.begin_event_payment_return(text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.read_event_payment_return(text, text) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
