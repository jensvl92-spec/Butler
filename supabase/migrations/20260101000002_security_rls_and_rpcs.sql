-- ============================================================================
-- Migration: 20260101000002_security_rls_and_rpcs.sql
-- Strict multi-tenant Row-Level Security, tenant-scoped RPCs, Realtime, and
-- optional secret-free pg_cron job registration. 100% idempotent.
-- ============================================================================

-- 1. Security Helper Functions
-- SECURITY INVOKER is safe and non-recursive here because ha_connections RLS checks user_id directly.
CREATE OR REPLACE FUNCTION public.user_owns_connection(p_connection_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.ha_connections c
    WHERE c.id = p_connection_id
      AND c.user_id = (SELECT auth.uid())
  );
$$;
REVOKE ALL ON FUNCTION public.user_owns_connection(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.user_owns_connection(UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.set_app_user(p_user_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM set_config('app.current_user_id', p_user_id::text, false);
END;
$$;
REVOKE ALL ON FUNCTION public.set_app_user(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_app_user(UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.cleanup_expired_short_term_memory()
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM public.short_term_memory WHERE expires_at < NOW();
END;
$$;
REVOKE ALL ON FUNCTION public.cleanup_expired_short_term_memory() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_short_term_memory() TO service_role;

-- 2. Tenant-Scoped Semantic Memory Search RPC (fixes cross-tenant memory leakage)
DROP FUNCTION IF EXISTS public.match_memories(VECTOR(1536), FLOAT, INT);
DROP FUNCTION IF EXISTS public.match_memories(VECTOR(1536), FLOAT, INT, UUID);

CREATE OR REPLACE FUNCTION public.match_memories(
  query_embedding VECTOR(1536),
  match_threshold FLOAT,
  match_count INT,
  filter_connection_id UUID
)
RETURNS TABLE (
  id UUID,
  connection_id UUID,
  content TEXT,
  similarity FLOAT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF filter_connection_id IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    m.id,
    m.connection_id,
    m.content,
    1 - (m.embedding <=> query_embedding) AS similarity
  FROM public.memories m
  WHERE m.connection_id = filter_connection_id
    AND m.embedding IS NOT NULL
    AND 1 - (m.embedding <=> query_embedding) > match_threshold
  ORDER BY m.embedding <=> query_embedding
  LIMIT match_count;
END;
$$;

REVOKE ALL ON FUNCTION public.match_memories(VECTOR(1536), FLOAT, INT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.match_memories(VECTOR(1536), FLOAT, INT, UUID) TO service_role;

-- 3. Strict RLS on User-Owned Tables (`ha_connections`, `user_settings`, `user_tokens`, `agents`)
DO $$
DECLARE
  pol RECORD;
BEGIN
  -- ha_connections
  ALTER TABLE public.ha_connections ENABLE ROW LEVEL SECURITY;
  FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ha_connections' LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.ha_connections', pol.policyname);
  END LOOP;
  CREATE POLICY ha_connections_service_all ON public.ha_connections FOR ALL TO service_role USING (true) WITH CHECK (true);
  CREATE POLICY ha_connections_owner_all ON public.ha_connections FOR ALL TO authenticated USING ((SELECT auth.uid()) = user_id) WITH CHECK ((SELECT auth.uid()) = user_id);

  -- user_settings
  ALTER TABLE public.user_settings ENABLE ROW LEVEL SECURITY;
  FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'user_settings' LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.user_settings', pol.policyname);
  END LOOP;
  CREATE POLICY user_settings_service_all ON public.user_settings FOR ALL TO service_role USING (true) WITH CHECK (true);
  CREATE POLICY user_settings_owner_all ON public.user_settings FOR ALL TO authenticated USING ((SELECT auth.uid()) = user_id) WITH CHECK ((SELECT auth.uid()) = user_id);

  -- user_tokens
  ALTER TABLE public.user_tokens ENABLE ROW LEVEL SECURITY;
  FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'user_tokens' LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.user_tokens', pol.policyname);
  END LOOP;
  CREATE POLICY user_tokens_service_all ON public.user_tokens FOR ALL TO service_role USING (true) WITH CHECK (true);
  CREATE POLICY user_tokens_owner_all ON public.user_tokens FOR ALL TO authenticated USING ((SELECT auth.uid()) = user_id) WITH CHECK ((SELECT auth.uid()) = user_id);

  -- Missing FK index on scheduled_actions & drop legacy duplicate index on chat_history
  CREATE INDEX IF NOT EXISTS idx_scheduled_actions_connection_id ON public.scheduled_actions (connection_id);
  DROP INDEX IF EXISTS public.idx_chat_history_connection;

  -- agents (read-only catalog for authenticated users, managed by service_role)
  ALTER TABLE public.agents ENABLE ROW LEVEL SECURITY;
  FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'agents' LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.agents', pol.policyname);
  END LOOP;
  CREATE POLICY agents_service_all ON public.agents FOR ALL TO service_role USING (true) WITH CHECK (true);
  CREATE POLICY agents_auth_read ON public.agents FOR SELECT TO authenticated USING (true);
END $$;

-- 4. Strict Tenant RLS across ALL Connection-Scoped Tables (including room_adjacency_factors & rooms)
DO $$
DECLARE
  tbl TEXT;
  pol RECORD;
  conn_tables TEXT[] := ARRAY[
    'rooms',
    'suggestions',
    'automations',
    'scheduled_actions',
    'chat_history',
    'user_memories',
    'denied_proposals',
    'user_preferences',
    'device_states',
    'device_inventory',
    'mcp_raw_sync',
    'mcp_tools',
    'mcp_resources',
    'behavior_patterns',
    'behavior_correlations',
    'context_snapshots',
    'anomaly_baselines',
    'anomaly_events',
    'energy_schedules',
    'charging_params',
    'climate_heating_rates',
    'room_adjacency_factors',
    'short_term_memory',
    'panic_config',
    'memories',
    'device_history'
  ];
BEGIN
  FOREACH tbl IN ARRAY conn_tables LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = tbl
    ) THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);

      FOR pol IN
        SELECT policyname FROM pg_policies
        WHERE schemaname = 'public' AND tablename = tbl
      LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', pol.policyname, tbl);
      END LOOP;

      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true)',
        tbl || '_service_role_all', tbl
      );

      IF tbl IN ('mcp_tools', 'mcp_resources') THEN
        EXECUTE format(
          'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (connection_id IS NULL OR public.user_owns_connection(connection_id))',
          tbl || '_auth_select', tbl
        );
        EXECUTE format(
          'CREATE POLICY %I ON public.%I FOR INSERT TO authenticated WITH CHECK (public.user_owns_connection(connection_id))',
          tbl || '_auth_insert', tbl
        );
        EXECUTE format(
          'CREATE POLICY %I ON public.%I FOR UPDATE TO authenticated USING (public.user_owns_connection(connection_id)) WITH CHECK (public.user_owns_connection(connection_id))',
          tbl || '_auth_update', tbl
        );
        EXECUTE format(
          'CREATE POLICY %I ON public.%I FOR DELETE TO authenticated USING (public.user_owns_connection(connection_id))',
          tbl || '_auth_delete', tbl
        );
      ELSE
        EXECUTE format(
          'CREATE POLICY %I ON public.%I FOR ALL TO authenticated USING (public.user_owns_connection(connection_id)) WITH CHECK (public.user_owns_connection(connection_id))',
          tbl || '_auth_owner_all', tbl
        );
      END IF;
    END IF;
  END LOOP;
END $$;

-- 5. Lock Down scheduler_logs (service_role only)
DO $$
DECLARE
  pol RECORD;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'scheduler_logs') THEN
    ALTER TABLE public.scheduler_logs ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'scheduler_logs' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.scheduler_logs', pol.policyname);
    END LOOP;
    CREATE POLICY scheduler_logs_service_only ON public.scheduler_logs
      FOR ALL TO service_role USING (true) WITH CHECK (true);
  END IF;
END $$;

-- 6. Enable Supabase Realtime on suggestions
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'suggestions'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.suggestions;
    END IF;
  END IF;
END $$;

-- 7. Optional Secret-Free pg_cron Scheduling (runs only if pg_cron, pg_net & DB settings exist)
DO $$
DECLARE
  v_url TEXT := current_setting('app.settings.supabase_url', true);
  v_secret TEXT := current_setting('app.settings.cron_secret', true);
BEGIN
  IF v_url IS NOT NULL AND v_url <> ''
     AND v_secret IS NOT NULL AND v_secret <> ''
     AND EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron')
     AND EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_net') THEN

    -- Clean up any existing jobs before re-registering idempotently
    PERFORM cron.unschedule(jobname)
    FROM cron.job
    WHERE jobname IN ('scheduler-worker-job', 'learn-climate-job', 'morning-briefing-job', 'night-watch-job');

    PERFORM cron.schedule(
      'scheduler-worker-job',
      '* * * * *',
      format(
        $job$SELECT net.http_post(url := %L, headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', %L)) AS request_id;$job$,
        rtrim(v_url, '/') || '/functions/v1/scheduler-worker',
        v_secret
      )
    );

    PERFORM cron.schedule(
      'learn-climate-job',
      '0 3 * * *',
      format(
        $job$SELECT net.http_post(url := %L, headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', %L)) AS request_id;$job$,
        rtrim(v_url, '/') || '/functions/v1/learn-climate',
        v_secret
      )
    );

    PERFORM cron.schedule(
      'morning-briefing-job',
      '0 7 * * *',
      format(
        $job$SELECT net.http_post(url := %L, headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', %L), body := '{"mode": "morning_briefing"}'::jsonb) AS request_id;$job$,
        rtrim(v_url, '/') || '/functions/v1/daily-butler',
        v_secret
      )
    );

    PERFORM cron.schedule(
      'night-watch-job',
      '0 22 * * *',
      format(
        $job$SELECT net.http_post(url := %L, headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', %L), body := '{"mode": "night_watch"}'::jsonb) AS request_id;$job$,
        rtrim(v_url, '/') || '/functions/v1/daily-butler',
        v_secret
      )
    );
  END IF;
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;
