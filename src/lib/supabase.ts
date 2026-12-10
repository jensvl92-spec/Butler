import { createClient } from '@supabase/supabase-js'
import { Capacitor } from '@capacitor/core'
import { Preferences } from '@capacitor/preferences'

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

/**
 * Hybrid Native-Safe Auth Storage Adapter (Capacitor Preferences + localStorage)
 *
 * On Android WebView, localStorage can be evicted across app updates or WebView cache
 * resets. Mirroring the Supabase auth session into Android's native SharedPreferences
 * (@capacitor/preferences) ensures the user stays permanently signed in — and their
 * Google Workspace & Spotify OAuth links stay permanently intact — across restarts
 * and APK updates.
 */
const capacitorHybridStorage = {
  async getItem(key: string): Promise<string | null> {
    try {
      const localVal = window.localStorage.getItem(key)
      if (localVal !== null) return localVal
    } catch { }

    if (Capacitor.isNativePlatform()) {
      try {
        const { value } = await Preferences.get({ key })
        if (value !== null) {
          try { window.localStorage.setItem(key, value) } catch { }
          return value
        }
      } catch { }
    }
    return null
  },

  async setItem(key: string, value: string): Promise<void> {
    try { window.localStorage.setItem(key, value) } catch { }
    if (Capacitor.isNativePlatform()) {
      try { await Preferences.set({ key, value }) } catch { }
    }
  },

  async removeItem(key: string): Promise<void> {
    try { window.localStorage.removeItem(key) } catch { }
    if (Capacitor.isNativePlatform()) {
      try { await Preferences.remove({ key }) } catch { }
    }
  }
}

// Use safe non-routable placeholders if unconfigured so the UI can render setup guidance instead of crashing at import time
export const supabase = createClient(
  isSupabaseConfigured ? envUrl : 'https://unconfigured.supabase.invalid',
  isSupabaseConfigured ? envAnonKey : 'unconfigured-anon-key',
  {
    auth: {
      storage: capacitorHybridStorage,
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true
    }
  }
)
