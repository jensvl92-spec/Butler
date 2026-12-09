-- Schedule the Butler scheduler-worker job (runs every minute)
-- Requires `pg_cron` and `pg_net` extensions, plus database settings:
--   ALTER DATABASE postgres SET app.settings.supabase_url = 'https://<YOUR_PROJECT_REF>.supabase.co';
--   ALTER DATABASE postgres SET app.settings.cron_secret  = '<YOUR_CRON_SECRET>';
-- See docs/SMART_BUTLER_SETUP.md for full instructions.

DO $$
DECLARE
  v_url TEXT := current_setting('app.settings.supabase_url', true);
  v_secret TEXT := current_setting('app.settings.cron_secret', true);
BEGIN
  IF v_url IS NOT NULL AND v_url <> '' AND EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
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
        COALESCE(v_secret, '')
      )
    );
  END IF;
END $$;
