import { createClient } from '@supabase/supabase-js'

const envUrl = (((import.meta as any).env?.VITE_SUPABASE_URL as string) || '').trim().replace(/\/+$/, '')
const envAnonKey = (((import.meta as any).env?.VITE_SUPABASE_ANON_KEY as string) || '').trim()

export const isSupabaseConfigured = Boolean(
  envUrl &&
  envAnonKey &&
  !envUrl.includes('your-project-ref') &&
  !envAnonKey.includes('your-supabase-anon-key')
)

export const supabaseUrl = envUrl
export const supabaseAnonKey = envAnonKey

// Use safe non-routable placeholders if unconfigured so the UI can render setup guidance instead of crashing at import time
export const supabase = createClient(
  isSupabaseConfigured ? envUrl : 'https://unconfigured.supabase.invalid',
  isSupabaseConfigured ? envAnonKey : 'unconfigured-anon-key'
)
