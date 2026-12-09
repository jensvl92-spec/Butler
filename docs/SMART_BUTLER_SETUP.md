# Smart Butler Setup Guide

To enable proactive suggestions, background learning workers, scheduled automations, and push notifications on your own Supabase project, follow these steps.

---

## 1. Set Supabase Edge Function Secrets

Configure the required backend secrets on your Supabase project:

```bash
supabase secrets set \
  CRON_SECRET="<GENERATE_A_STRONG_RANDOM_SECRET>" \
  OAUTH_STATE_SECRET="<GENERATE_A_SECOND_RANDOM_SECRET>" \
  GEMINI_API_KEY="<YOUR_GEMINI_API_KEY>"
```

Optional integrations:
```bash
# Streaming Voice (Deepgram Nova-3 STT & Aura-2 TTS)
supabase secrets set DEEPGRAM_API_KEY="<YOUR_DEEPGRAM_API_KEY>"

# Google Workspace OAuth (Gmail, Calendar, Docs, Sheets, Tasks)
supabase secrets set \
  GOOGLE_CLIENT_ID="<YOUR_GOOGLE_CLIENT_ID>" \
  GOOGLE_CLIENT_SECRET="<YOUR_GOOGLE_CLIENT_SECRET>"

# Spotify OAuth
supabase secrets set \
  SPOTIFY_CLIENT_ID="<YOUR_SPOTIFY_CLIENT_ID>" \
  SPOTIFY_CLIENT_SECRET="<YOUR_SPOTIFY_CLIENT_SECRET>"
```

---

## 2. Configure Home Assistant Webhooks (The Eyes)

To forward Home Assistant state events to your `proactive-butler` Edge Function, add a `rest_command` to your `configuration.yaml` (using your `CRON_SECRET` via `x-cron-secret` — never embed your `SERVICE_ROLE_KEY`):

```yaml
rest_command:
  send_butler_event:
    url: "https://<YOUR_PROJECT_REF>.supabase.co/functions/v1/proactive-butler"
    method: POST
    headers:
      x-cron-secret: !secret butler_cron_secret
      Content-Type: "application/json"
    payload: >-
      {
        "event_type": "{{ event_type }}",
        "timestamp": "{{ now().isoformat() }}",
        "connection_id": "<YOUR_CONNECTION_UUID_FROM_DB>"
        {% if entity_id is defined %}, "entity_id": "{{ entity_id }}" {% endif %}
        {% if state is defined %}, "state": "{{ state }}" {% endif %}
        {% if attributes is defined %}, "attributes": {{ attributes | tojson }} {% endif %}
      }
    verify_ssl: true
```

Add `butler_cron_secret: "<YOUR_CRON_SECRET>"` to your Home Assistant `secrets.yaml`.

### Recommended Trigger Automations
Forward high-signal events (noisy telemetry is automatically filtered by Butler's Tier-0 gate):
- Arriving / leaving home (`person.*`)
- Sunset / sunrise (`sun.sun`)
- Door / lock / alarm state changes
- Climate & presence changes

---

## 3. Setup Push Notifications (Firebase HTTP v1)

To receive proactive alerts and morning briefings when the Android app is closed:

1. **Firebase Console:** Create a project and register an Android app with package ID `com.aiha.app`.
2. **Client Config:** Download `google-services.json` and place it in `android/app/google-services.json` (this file is git-ignored).
3. **Server Secret:** Generate a Firebase Admin Service Account JSON key (Project Settings → Service Accounts → Generate new private key) and store it as a Supabase secret:
   ```bash
   supabase secrets set FIREBASE_SERVICE_ACCOUNT='<PASTE_MINIFIED_SERVICE_ACCOUNT_JSON>'
   ```

---

## 4. Enable Scheduled Background Workers (`pg_cron` + `pg_net`)

Enable the `pg_cron` and `pg_net` extensions in **Supabase Dashboard → Database → Extensions**, then configure your project URL and cron secret once in the SQL Editor (never commit these values to Git):

```sql
ALTER DATABASE postgres SET app.settings.supabase_url = 'https://<YOUR_PROJECT_REF>.supabase.co';
ALTER DATABASE postgres SET app.settings.cron_secret  = '<YOUR_CRON_SECRET>';
```

You can then schedule any of Butler's background workers (`scheduler-worker`, `daily-butler`, `learn-climate`, `learn-energy`, `learn-habits`, `analyze-patterns`, `detect-anomalies`, `morning-briefing`) using `x-cron-secret`:

```sql
SELECT cron.schedule(
  'analyze-habits-weekly',
  '0 0 * * 0', -- Every Sunday at midnight UTC
  $$
  SELECT net.http_post(
    url := rtrim(current_setting('app.settings.supabase_url'), '/') || '/functions/v1/analyze-patterns',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', current_setting('app.settings.cron_secret')
    )
  ) AS request_id;
  $$
);
```
