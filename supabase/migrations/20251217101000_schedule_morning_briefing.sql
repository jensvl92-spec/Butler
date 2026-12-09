-- Schedule Daily Butler Morning Briefing (07:00 UTC) and Night Watch (22:00 UTC)
-- Uses database settings instead of hardcoded URLs or keys:
--   ALTER DATABASE postgres SET app.settings.supabase_url = 'https://<YOUR_PROJECT_REF>.supabase.co';
--   ALTER DATABASE postgres SET app.settings.cron_secret  = '<YOUR_CRON_SECRET>';

DO $$
DECLARE
  v_url TEXT := current_setting('app.settings.supabase_url', true);
  v_secret TEXT := current_setting('app.settings.cron_secret', true);
BEGIN
  IF v_url IS NOT NULL AND v_url <> '' AND v_secret IS NOT NULL AND v_secret <> ''
     AND EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'morning-briefing-job') THEN
      PERFORM cron.unschedule('morning-briefing-job');
    END IF;
    PERFORM cron.schedule(
      'morning-briefing-job',
      '0 7 * * *',
      format(
        $job$
        SELECT net.http_post(
          url := %L,
          headers := jsonb_build_object(
            'Content-Type', 'application/json',
            'x-cron-secret', %L
          ),
          body := '{"mode": "morning_briefing"}'::jsonb
        ) AS request_id;
        $job$,
        rtrim(v_url, '/') || '/functions/v1/daily-butler',
        v_secret
      )
    );

    IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'night-watch-job') THEN
      PERFORM cron.unschedule('night-watch-job');
    END IF;
    PERFORM cron.schedule(
      'night-watch-job',
      '0 22 * * *',
      format(
        $job$
        SELECT net.http_post(
          url := %L,
          headers := jsonb_build_object(
            'Content-Type', 'application/json',
            'x-cron-secret', %L
          ),
          body := '{"mode": "night_watch"}'::jsonb
        ) AS request_id;
        $job$,
        rtrim(v_url, '/') || '/functions/v1/daily-butler',
        v_secret
      )
    );
  END IF;
END $$;
