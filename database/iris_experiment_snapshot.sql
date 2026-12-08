-- Apply on the Iris Supabase project after migrate_identity_center.sql.
BEGIN;

CREATE OR REPLACE FUNCTION public.iris_experiment_snapshot()
RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = ''
AS $$
    SELECT jsonb_build_object(
        'captured_at', statement_timestamp(),
        'experiments', COALESCE(jsonb_agg(jsonb_build_object(
            'source_id', e.id,
            'profile_id', u.identity_account_id,
            'recorded_at', e.created_at,
            'kernel', lower(e.kernel),
            'accuracy', e.accuracy,
            'precision', e.precision,
            'recall', e.recall,
            'f1_score', e.f1_score,
            'support_vector_count', e.support_vector_count
        )), '[]'::jsonb)
    )
    FROM public.experiment_history e
    LEFT JOIN public.app_users u ON u.id::text = e.user_id::text;
$$;
REVOKE ALL ON FUNCTION public.iris_experiment_snapshot() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.iris_experiment_snapshot() TO service_role;

COMMIT;
