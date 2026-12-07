-- Fresh Iris-SVM installations using Identity Center.
BEGIN;

CREATE TABLE IF NOT EXISTS public.app_users (
    id         TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    name       TEXT NOT NULL,
    role       TEXT DEFAULT 'USER' NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

CREATE TABLE IF NOT EXISTS public.prediction_history (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      TEXT,
    sepal_length NUMERIC NOT NULL,
    sepal_width  NUMERIC NOT NULL,
    petal_length NUMERIC NOT NULL,
    petal_width  NUMERIC NOT NULL,
    prediction   TEXT NOT NULL,
    confidence   NUMERIC DEFAULT 100.0,
    method       TEXT DEFAULT 'Nhập số liệu' NOT NULL,
    created_at   TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

CREATE TABLE IF NOT EXISTS public.experiment_history (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id              TEXT,
    name                 TEXT DEFAULT 'Huấn luyện SVM' NOT NULL,
    kernel               TEXT NOT NULL,
    c_param              NUMERIC NOT NULL,
    gamma_param          NUMERIC,                   -- NULL khi gamma = 'scale'
    degree               INT DEFAULT 3,
    features             JSONB NOT NULL DEFAULT '["Petal Length", "Petal Width"]'::jsonb,
    feature_indices      JSONB NOT NULL DEFAULT '{"sl": 5.1, "sw": 3.5, "pl": 1.4, "pw": 0.2}'::jsonb,
    accuracy             NUMERIC NOT NULL,
    train_accuracy       NUMERIC,
    precision            NUMERIC DEFAULT 0.967,
    recall               NUMERIC DEFAULT 0.967,
    f1_score             NUMERIC DEFAULT 0.967,
    support_vector_count INT DEFAULT 0,
    execution_time_ms    NUMERIC NOT NULL DEFAULT 1.0,
    note                 TEXT,
    created_at           TIMESTAMPTZ DEFAULT NOW() NOT NULL
);


ALTER TABLE public.app_users ADD COLUMN IF NOT EXISTS identity_account_id UUID;
-- Legacy columns remain available for reconciliation if this is an upgrade.
DO $$
BEGIN
    IF EXISTS (SELECT FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'app_users' AND column_name = 'email') THEN
        ALTER TABLE public.app_users ALTER COLUMN email DROP NOT NULL;
        REVOKE SELECT (email), UPDATE (email) ON public.app_users FROM PUBLIC, anon, authenticated;
    END IF;
    IF EXISTS (SELECT FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'app_users' AND column_name = 'password') THEN
        ALTER TABLE public.app_users ALTER COLUMN password DROP NOT NULL;
        REVOKE SELECT (password), UPDATE (password) ON public.app_users FROM PUBLIC, anon, authenticated;
    END IF;
END
$$;
CREATE UNIQUE INDEX IF NOT EXISTS iris_identity_account_uidx
    ON public.app_users (identity_account_id);

DROP FUNCTION IF EXISTS public.register_user(TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.login_user(TEXT, TEXT);
DROP FUNCTION IF EXISTS public.change_password(TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.reset_password_by_email(TEXT, TEXT);
DROP FUNCTION IF EXISTS public.reset_password_by_identity(TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.verify_user_password(TEXT, TEXT);
DROP TRIGGER IF EXISTS trg_hash_app_users_password ON public.app_users;

CREATE TABLE IF NOT EXISTS public.iris_login_attempts (
    state_hash TEXT PRIMARY KEY,
    verifier TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS public.iris_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS iris_login_attempt_expiry_idx ON public.iris_login_attempts(expires_at);
CREATE INDEX IF NOT EXISTS iris_session_expiry_idx ON public.iris_sessions(expires_at);
CREATE INDEX IF NOT EXISTS iris_session_user_idx ON public.iris_sessions(user_id);
CREATE INDEX IF NOT EXISTS iris_predictions_owner_time_idx ON public.prediction_history(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS iris_experiments_owner_time_idx ON public.experiment_history(user_id, created_at DESC);

ALTER TABLE public.app_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prediction_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.experiment_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.iris_login_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.iris_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.app_users, public.prediction_history, public.experiment_history,
    public.iris_login_attempts, public.iris_sessions FROM PUBLIC, anon, authenticated;
-- Table-level REVOKE does not remove grants on individual columns in the legacy schema.
REVOKE SELECT (id, name, role, created_at), UPDATE (id, name, role, created_at)
    ON public.app_users FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.app_users TO service_role;
GRANT SELECT, INSERT, DELETE ON public.prediction_history, public.experiment_history,
    public.iris_login_attempts, public.iris_sessions TO service_role;

-- Stop sending history/profile changes to the legacy browser subscriptions.
DO $$
DECLARE
    item RECORD;
BEGIN
    FOR item IN SELECT tablename FROM pg_publication_tables
        WHERE pubname = 'supabase_realtime' AND schemaname = 'public'
          AND tablename IN ('app_users', 'prediction_history', 'experiment_history')
    LOOP
        EXECUTE format('ALTER PUBLICATION supabase_realtime DROP TABLE public.%I', item.tablename);
    END LOOP;
END
$$;

CREATE OR REPLACE FUNCTION public.iris_begin_login(p_state_hash TEXT, p_verifier TEXT)
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    DELETE FROM public.iris_login_attempts WHERE expires_at <= now();
    INSERT INTO public.iris_login_attempts (state_hash, verifier, expires_at)
    VALUES (p_state_hash, p_verifier, now() + interval '10 minutes');
END;
$$;

CREATE OR REPLACE FUNCTION public.iris_take_login(p_state_hash TEXT)
RETURNS TEXT LANGUAGE sql SET search_path = '' AS $$
    DELETE FROM public.iris_login_attempts
    WHERE state_hash = p_state_hash AND expires_at > now()
    RETURNING verifier;
$$;

CREATE OR REPLACE FUNCTION public.iris_open_session(
    p_account UUID, p_name TEXT, p_token_hash TEXT, p_previous_hash TEXT, p_expires TIMESTAMPTZ
)
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    iris_user_id TEXT;
BEGIN
    IF p_expires <= now() THEN RAISE EXCEPTION 'Identity session expired'; END IF;
    INSERT INTO public.app_users (name, role, identity_account_id)
    VALUES (p_name, 'USER', p_account)
    ON CONFLICT (identity_account_id) DO UPDATE SET name = EXCLUDED.name
    RETURNING id INTO iris_user_id;
    DELETE FROM public.iris_sessions WHERE token_hash = p_previous_hash OR expires_at <= now();
    INSERT INTO public.iris_sessions (token_hash, user_id, expires_at)
    VALUES (p_token_hash, iris_user_id, LEAST(p_expires, now() + interval '8 hours'));
END;
$$;

CREATE OR REPLACE FUNCTION public.iris_session_user(p_token_hash TEXT)
RETURNS JSONB LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT jsonb_build_object(
        'id', u.id, 'name', u.name, 'created_at', u.created_at,
        'role', CASE WHEN u.role = 'ADMIN' THEN 'ADMIN' ELSE 'USER' END
    )
    FROM public.iris_sessions s
    JOIN public.app_users u ON u.id = s.user_id
    WHERE s.token_hash = p_token_hash AND s.expires_at > now()
      AND u.identity_account_id IS NOT NULL;
$$;

CREATE OR REPLACE FUNCTION public.iris_close_session(p_token_hash TEXT)
RETURNS void LANGUAGE sql SET search_path = '' AS $$
    DELETE FROM public.iris_sessions WHERE token_hash = p_token_hash;
$$;

REVOKE ALL ON FUNCTION public.iris_begin_login(TEXT, TEXT), public.iris_take_login(TEXT),
    public.iris_open_session(UUID, TEXT, TEXT, TEXT, TIMESTAMPTZ),
    public.iris_session_user(TEXT), public.iris_close_session(TEXT)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.iris_begin_login(TEXT, TEXT), public.iris_take_login(TEXT),
    public.iris_open_session(UUID, TEXT, TEXT, TEXT, TIMESTAMPTZ),
    public.iris_session_user(TEXT), public.iris_close_session(TEXT) TO service_role;

COMMIT;
