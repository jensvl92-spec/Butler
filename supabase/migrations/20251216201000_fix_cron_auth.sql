-- Re-register scheduler-worker-job using x-cron-secret from database settings (no hardcoded secrets)
-- Configure once in SQL Editor:
--   ALTER DATABASE postgres SET app.settings.supabase_url = 'https://<YOUR_PROJECT_REF>.supabase.co';
--   ALTER DATABASE postgres SET app.settings.cron_secret  = '<YOUR_CRON_SECRET>';

DO $$
DECLARE
  v_url TEXT := current_setting('app.settings.supabase_url', true);
  v_secret TEXT := current_setting('app.settings.cron_secret', true);
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'scheduler-worker-job') THEN
      PERFORM cron.unschedule('scheduler-worker-job');
    END IF;

    IF v_url IS NOT NULL AND v_url <> '' AND v_secret IS NOT NULL AND v_secret <> '' THEN
      PERFORM cron.schedule(
        'scheduler-worker-job',
        '* * * * *',
        format(
          $job$
          SELECT net.http_post(
            url := %L,
            headers := jsonb_build_object(
              'Content-Type', 'application/json',
              'x-cron-secret', %L
            )
          ) AS request_id;
          $job$,
          rtrim(v_url, '/') || '/functions/v1/scheduler-worker',
          v_secret
        )
      );
    END IF;
  END IF;
END $$;
