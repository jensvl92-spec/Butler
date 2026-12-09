# Butler — AI Personal Assistant & Smart Home Companion

**Butler** is an all-round, voice-first **Android & Web AI personal assistant** that unites **Home Assistant** and everyday productivity into one seamless, proactive companion — designed to be self-hosted and run with **Bring Your Own Key (BYOK)**.

Built with React, TypeScript, Capacitor (custom native Kotlin Android plugins), and a multi-tenant Supabase Edge Functions backend, Butler combines low-latency conversational voice, multimodal camera vision, dynamic energy optimization, native phone control, and Google Workspace integration.

---

## Key Features

### Deep Home Assistant & Proactive Smart Home
- **Full Entity & Service Control:** Natural-language control and diagnostics across all Home Assistant domains (`light`, `switch`, `climate`, `cover`, `lock`, `media_player`, `vacuum`, `sensor`, `scene`, `script`, and custom integrations), paired with an interactive dashboard and live formula-capable ApexCharts graphs.
- **Dual-URL Auto-Switching:** Seamlessly switches between local LAN (`http://192.168.x.x:8123`) and remote HTTPS/Tailscale/Nabu Casa URLs just like the official Home Assistant app.
- **Dynamic Energy Optimization:** Detects dynamic electricity tariffs (Nordpool, Tibber, ENTSO-E, Octopus, EnergyZero, Amber, and generic price sensors) to calculate optimal charging and pre-heating windows, while calibrating real-world charging power (`learn-energy`) and room thermal heating rates (`learn-climate`).
- **Proactive Intelligence & Anti-Nagging Guardrails:** Background workers analyze usage patterns, multi-variable correlations, and sensor anomalies (`analyze-patterns`, `learn-habits`, `detect-anomalies`, `morning-briefing`, `daily-butler`). A deterministic **Tier-0 noise gate** filters raw telemetry at zero LLM cost, while a **3-strikes Proposal Validator** ensures rejected suggestions aren't repeatedly pushed.
- **Multimodal Vision & Live Cameras:** Ultra-low-latency WebRTC live camera and baby monitor viewer (with automatic primary/backup failover and room sensors), plus on-demand AI snapshot analysis (*"Is the baby still asleep?"*, *"Who's at the front door?"*).

### All-Round Everyday Assistant
- **Google Workspace & Productivity:** Search, read, and safely send Gmail (with explicit confirmation guardrails); manage combined Google Calendar & Home Assistant calendars; create and edit Google Docs & Sheets; manage Google Tasks and Home Assistant shopping lists (including bulk recipe ingredient imports).
- **Hands-Free Cooking Mode:** Persistent step-by-step spoken cooking assistant with automatic Android *keep-screen-on*, ingredient portion scaling, and per-step timer extraction.
- **Navigation, Media & Live Search:** Road-network ETA calculations (OSRM) with one-tap Google Maps turn-by-turn launch, Spotify & YouTube playback control, weather forecasts, and live web search.
- **Native Android Device Control:** Custom Kotlin Capacitor plugins for flashlight, media/ring/alarm volume, ringer modes, battery status, native timers & alarms, app launching, contact dialing, and WhatsApp/SMS/Line messaging.
- **Always-Accessible Mobile UX:** Android 14+ compliant floating voice overlay button, home-screen voice & 2×2 live dashboard widgets (temperature, energy, presence), push notifications (FCM), and persistent cross-session personal memory.

### Voice, AI & Security Architecture
- **Studio-Grade Voice Pipeline:** Streaming **Deepgram Nova-3 STT** and **Aura-2 TTS** over authenticated WebSockets (with instant on-device fallback), backed by native 16kHz PCM audio capture with hardware AEC/noise suppression, 2-second pre-buffering, hybrid acoustic-semantic end-of-turn detection, and near-field speaker diarization filtering to reject background TV or nearby conversations.
- **Adaptive Multi-Model Routing (BYOK):** Supports **Google Gemini API** and **OpenRouter** (including Claude and other models) with automatic failover chains and self-escalating reasoning (`consult_deep_reasoner`) — keeping everyday commands fast and inexpensive while escalating complex automation or planning tasks to stronger reasoning models.
- **Dual-Channel Responses:** Separates natural conversational speech (`<spoken>`) from structured visual cards and tables (`<card>`).
- **Multi-Tenant Security:** Strict PostgreSQL Row-Level Security across all tenant tables, JWT-authenticated Edge Functions, HMAC-signed OAuth state, SSRF protection, and explicit guardrails on sensitive actions. See [SECURITY.md](SECURITY.md) for details.

---

## Quick Start (BYOK & Self-Hosted)

### Prerequisites
- **Node.js 20+** and `npm`
- A free [Supabase](https://supabase.com/) project (for auth, storage, RLS, and Edge Functions)
- A **Google Gemini API key** (`AIzaSy...`) or **OpenRouter API key** (`sk-or-v1-...`)
- A **Home Assistant** instance with a Long-Lived Access Token
- *(Optional for Android APK builds)* **Android Studio / JDK 17+**

### 1. Clone & Configure Environment
```bash
git clone https://github.com/jensvl92-spec/Butler.git
cd Butler
npm install
cp .env.example .env
```

Edit `.env` and add your own Supabase project URL and anon key:
```env
VITE_SUPABASE_URL=https://your-project-ref.supabase.co
VITE_SUPABASE_ANON_KEY=your-supabase-anon-key
```

### 2. Deploy Database & Edge Functions (Supabase)
Install the [Supabase CLI](https://supabase.com/docs/guides/cli), link your project, push migrations, and deploy the Edge Functions:
```bash
supabase login
supabase link --project-ref <YOUR_PROJECT_REF>
supabase db push

# Deploy all Edge Functions
for fn in supabase/functions/*/; do
  name=$(basename "$fn")
  [ "$name" = "_shared" ] && continue
  supabase functions deploy "$name"
done
```

Set the optional backend secrets you want to enable (see `.env.example` for the full list):
```bash
supabase secrets set \
  GEMINI_API_KEY="AIzaSy..." \
  DEEPGRAM_API_KEY="..." \
  CRON_SECRET="$(openssl rand -hex 32)" \
  OAUTH_STATE_SECRET="$(openssl rand -hex 32)"
```

For proactive Home Assistant webhooks, scheduled cron jobs, and Firebase push notifications, follow [docs/SMART_BUTLER_SETUP.md](docs/SMART_BUTLER_SETUP.md).

### 3. Run Locally (Web)
```bash
npm run dev
```
Sign up inside the app, connect your Home Assistant URL & Long-Lived Access Token, and enter your **Gemini** or **OpenRouter** API key in **Settings -> AI Model & API Keys**.

### 4. Build for Android
```bash
npm run build
npx cap sync android
```
Then open `android/` in Android Studio or build a debug APK directly:
```bash
cd android && ./gradlew assembleDebug
```
*(On Windows, you can also run `build_apk.bat`.)*

> **Push Notifications (Optional):** To enable Firebase Cloud Messaging on Android, download your own `google-services.json` from Firebase Console and place it in `android/app/google-services.json` (git-ignored). Without it, Butler builds and runs cleanly with push notifications safely disabled.

---

## Project Structure

```text
├── android/                  # Capacitor Android app & custom Kotlin plugins
│   └── app/src/main/java/com/aiha/app/
│       ├── DeviceControlPlugin.kt       # Flashlight, volume, ringer, apps, dialer, battery
│       ├── NativeAudioCapturePlugin.kt  # 16kHz PCM capture + hardware DSP + near-field gate
│       ├── NativeWebSocketPlugin.kt     # Native WS bridge for LAN/HTTP Home Assistant
│       ├── FloatingButtonService.kt     # Android 14+ floating voice overlay button
│       ├── ButlerDashboardWidget.kt     # 2x2 live HA dashboard widget
│       └── TimerPlugin.kt               # Native Android timers & alarms
├── src/
│   ├── components/           # Dashboard, AIChat, LiveCameraPlayer, Graphs, Settings, Auth
│   ├── lib/
│   │   ├── hooks/            # useAIChatLogic, useDeepgramVoice
│   │   └── services/         # clientOrchestrator, modelRegistry, cookingService,
│   │                         # deviceControlService, googleWorkspaceService, proactiveWorkers
│   └── utils/                # HA REST/WebSocket APIs, turnDetector, speechUtils, graphData
├── supabase/
│   ├── functions/            # 21 Deno Edge Functions (voice, proactive AI, energy, OAuth, MCP)
│   └── migrations/           # PostgreSQL schema & strict multi-tenant RLS migrations
└── docs/                     # Proactive Home Assistant & cron setup guide
```

---

## License

Licensed under the [MIT License](LICENSE).
