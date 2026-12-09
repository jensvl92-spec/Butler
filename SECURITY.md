# Security Policy

## Architecture & Tenant Isolation

Butler is designed for safe **Bring Your Own Key (BYOK)** and self-hosted multi-tenant deployments:

- **Strict Row-Level Security (RLS):** All user/connection data tables in PostgreSQL enforce strict tenant isolation via `public.user_owns_connection(connection_id)` (`ha_connections.user_id = auth.uid()`).
- **Authenticated Edge Functions:** Every protected Supabase Edge Function verifies a real Supabase user JWT via `verifyRequestAuth()` (anonymous `anon_key` requests are rejected) and verifies ownership of the requested `connection_id`.
- **HMAC-Signed OAuth State:** Google and Spotify OAuth callbacks validate short-lived (15-minute TTL) HMAC-SHA256 signed state tokens to prevent CSRF and account takeover.
- **Server-Side OAuth Secrets:** Client secrets (`GOOGLE_CLIENT_SECRET`, `SPOTIFY_CLIENT_SECRET`, `DEEPGRAM_API_KEY`) stay exclusively in Supabase Edge Function secrets and never ship in the Android/web bundle.
- **SSRF Protection:** Backend Home Assistant HTTP requests validate target URLs against cloud metadata endpoints and loopback addresses (`isSafeExternalUrl`).
- **Action Guardrails:** Sensitive outbound actions (such as sending emails via Gmail) require explicit user confirmation, and proactive automation proposals pass through a 3-strikes anti-nagging validator.

## Self-Hosting & BYOK Best Practices

1. **Never commit secrets:** Keep `.env`, `android/app/google-services.json`, and Android signing keystores (`*.keystore`, `*.jks`) out of Git (enforced via `.gitignore`).
2. **Use `CRON_SECRET` for scheduled jobs:** Never hardcode your Supabase `SERVICE_ROLE_KEY` or `sb_secret_*` key in SQL files. Configure `app.settings.cron_secret` in your database and set the matching `CRON_SECRET` Edge Function secret.
3. **Rotate leaked credentials immediately:** If an API key, Home Assistant Long-Lived Access Token, or Supabase key is ever exposed, revoke and regenerate it immediately in the provider dashboard.
4. **Local Network Cleartext Traffic:** `AndroidManifest.xml` enables `usesCleartextTraffic="true"` solely so users can connect to local-network Home Assistant instances over `http://192.168.x.x:8123`. For external access, always use HTTPS (e.g., Nabu Casa, reverse proxy with TLS, or Tailscale HTTPS).

## Reporting a Vulnerability

If you discover a security vulnerability in Butler, please **do not open a public GitHub issue**. Instead, report it privately via GitHub Security Advisories on this repository so it can be investigated and patched responsibly.
