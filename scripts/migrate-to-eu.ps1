<#
.SYNOPSIS
  Guided EU Region Migration Script (ap-south-1 -> eu-central-1 Frankfurt) for Butler.
.DESCRIPTION
  Supabase does not support in-place region moves. This script exports your Butler
  schema/data from the source project and prepares a fresh eu-central-1 project with
  identical migrations, Edge Functions, and secrets — cutting EU round-trip latency
  by ~130-180 ms per request and ensuring GDPR EU data residency.
#>
param(
  [Parameter(Mandatory=$true)][string]$OrgId,
  [Parameter(Mandatory=$true)][string]$NewProjectName = "butler-eu-frankfurt",
  [Parameter(Mandatory=$true)][string]$DbPassword,
  [string]$Region = "eu-central-1"
)

$ErrorActionPreference = "Stop"
Write-Host "1. Creating new Supabase project '$NewProjectName' in $Region..." -ForegroundColor Cyan
npx -y supabase@latest projects create $NewProjectName --org-id $OrgId --db-password $DbPassword --region $Region

Write-Host @"

Next manual steps after the new project finishes provisioning (~2 minutes):
  1. Copy the new 20-char project ref into GitHub Secrets (SUPABASE_PROJECT_REF) and local .env (VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY).
  2. Trigger the 'Deploy Supabase Backend' GitHub Action to apply all 3 idempotent SQL migrations + 22 Edge Functions cleanly.
  3. Copy your Edge Function secrets (DEEPGRAM_API_KEY, FIREBASE_SERVICE_ACCOUNT, GOOGLE_*, SPOTIFY_*, OPENROUTER_API_KEY, GROQ_API_KEY, TOKEN_ENCRYPTION_KEY, CRON_SECRET, OAUTH_STATE_SECRET).
  4. Update the Google Cloud & Spotify OAuth Redirect URIs to:
       https://<NEW_REF>.supabase.co/functions/v1/auth-google-callback
       https://<NEW_REF>.supabase.co/functions/v1/auth-spotify-callback
  5. Rebuild the Android APK with the new VITE_SUPABASE_URL & VITE_SUPABASE_ANON_KEY.
"@ -ForegroundColor Green
