-- ============================================================================
-- Migration: 20260101000001_butler_baseline_schema.sql
-- Consolidated, 100% idempotent baseline schema for Butler (BYOK & Self-Hosted).
-- Safe to run on both brand-new Supabase projects (`supabase db push`) and
-- existing Butler databases without data loss.
-- ============================================================================

-- 1. Extensions
CREATE EXTENSION IF NOT EXISTS vector;

-- 2. Core User & Connection Tables
CREATE TABLE IF NOT EXISTS public.ha_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  api_url TEXT NOT NULL,
  api_token TEXT NOT NULL,
  fcm_token TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE public.ha_connections ADD COLUMN IF NOT EXISTS fcm_token TEXT;
CREATE INDEX IF NOT EXISTS idx_ha_connections_user_id ON public.ha_connections(user_id);

CREATE TABLE IF NOT EXISTS public.rooms (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_rooms_connection_id ON public.rooms(connection_id);

CREATE TABLE IF NOT EXISTS public.user_settings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
  preferred_language TEXT DEFAULT 'nl',
  theme TEXT DEFAULT 'dark',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_user_settings_user_id ON public.user_settings(user_id);

CREATE TABLE IF NOT EXISTS public.user_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  access_token TEXT NOT NULL,
  refresh_token TEXT,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(user_id, provider)
);

-- 3. Chat History, Suggestions, Automations & Scheduler
CREATE TABLE IF NOT EXISTS public.chat_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  user_message TEXT NOT NULL,
  ai_response TEXT,
  language TEXT DEFAULT 'nl',
  actions_taken JSONB DEFAULT '[]'::jsonb,
  metadata JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE public.chat_history ADD COLUMN IF NOT EXISTS language TEXT DEFAULT 'nl';
ALTER TABLE public.chat_history ADD COLUMN IF NOT EXISTS actions_taken JSONB DEFAULT '[]'::jsonb;
ALTER TABLE public.chat_history ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb;
CREATE INDEX IF NOT EXISTS idx_chat_history_connection_id ON public.chat_history(connection_id);
CREATE INDEX IF NOT EXISTS idx_chat_history_created_at ON public.chat_history(created_at DESC);

CREATE TABLE IF NOT EXISTS public.suggestions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  actions JSONB DEFAULT '[]'::jsonb,
  scheduled_actions JSONB DEFAULT '[]'::jsonb,
  status TEXT DEFAULT 'pending',
  context_key TEXT,
  confidence FLOAT,
  trigger TEXT,
  condition TEXT,
  reasoning TEXT,
  ha_automation JSONB,
  type TEXT DEFAULT 'automation_proposal',
  created_at TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE public.suggestions ADD COLUMN IF NOT EXISTS connection_id UUID REFERENCES public.ha_connections(id) ON DELETE CASCADE;
ALTER TABLE public.suggestions ADD COLUMN IF NOT EXISTS scheduled_actions JSONB DEFAULT '[]'::jsonb;
ALTER TABLE public.suggestions ADD COLUMN IF NOT EXISTS trigger TEXT;
ALTER TABLE public.suggestions ADD COLUMN IF NOT EXISTS condition TEXT;
ALTER TABLE public.suggestions ADD COLUMN IF NOT EXISTS reasoning TEXT;
ALTER TABLE public.suggestions ADD COLUMN IF NOT EXISTS ha_automation JSONB;
ALTER TABLE public.suggestions ADD COLUMN IF NOT EXISTS type TEXT DEFAULT 'automation_proposal';
CREATE INDEX IF NOT EXISTS idx_suggestions_connection_status ON public.suggestions(connection_id, status);

CREATE TABLE IF NOT EXISTS public.automations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL,
  alias TEXT NOT NULL,
  description TEXT,
  last_synced_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(connection_id, entity_id)
);

CREATE TABLE IF NOT EXISTS public.scheduled_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  actions JSONB NOT NULL,
  scheduled_for TIMESTAMPTZ NOT NULL,
  status TEXT DEFAULT 'pending',
  locked_at TIMESTAMPTZ,
  retry_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  executed_at TIMESTAMPTZ,
  error TEXT
);
ALTER TABLE public.scheduled_actions ADD COLUMN IF NOT EXISTS locked_at TIMESTAMPTZ;
ALTER TABLE public.scheduled_actions ADD COLUMN IF NOT EXISTS retry_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.scheduled_actions DROP CONSTRAINT IF EXISTS scheduled_actions_status_check;
ALTER TABLE public.scheduled_actions ADD CONSTRAINT scheduled_actions_status_check
  CHECK (status IN ('pending', 'processing', 'executed', 'failed'));
CREATE INDEX IF NOT EXISTS idx_scheduled_actions_pending
  ON public.scheduled_actions(scheduled_for) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS public.scheduler_logs (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, NOW()),
  level TEXT DEFAULT 'info',
  message TEXT,
  details JSONB
);

-- 4. Memory & Proposal Guardrails
CREATE TABLE IF NOT EXISTS public.memories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  embedding VECTOR(1536),
  type TEXT DEFAULT 'general',
  metadata JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE public.memories ADD COLUMN IF NOT EXISTS connection_id UUID REFERENCES public.ha_connections(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_memories_connection ON public.memories(connection_id);

CREATE TABLE IF NOT EXISTS public.user_memories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  metadata JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_user_memories_connection ON public.user_memories(connection_id);

CREATE TABLE IF NOT EXISTS public.denied_proposals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  count INT DEFAULT 1,
  reason TEXT,
  last_denied TIMESTAMPTZ DEFAULT NOW(),
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_denied_proposals_connection ON public.denied_proposals(connection_id);

CREATE TABLE IF NOT EXISTS public.short_term_memory (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  context_type TEXT NOT NULL,
  context_key TEXT,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  expires_at TIMESTAMPTZ DEFAULT NOW() + INTERVAL '24 hours'
);
CREATE INDEX IF NOT EXISTS idx_short_term_memory_connection ON public.short_term_memory(connection_id);
CREATE INDEX IF NOT EXISTS idx_short_term_memory_type ON public.short_term_memory(connection_id, context_type);
CREATE INDEX IF NOT EXISTS idx_short_term_memory_expires ON public.short_term_memory(expires_at);

-- 5. Device Mirroring, History & MCP Catalog
CREATE TABLE IF NOT EXISTS public.device_inventory (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  state TEXT,
  friendly_name TEXT,
  room TEXT,
  attributes JSONB DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(connection_id, entity_id)
);
CREATE INDEX IF NOT EXISTS idx_device_inventory_connection ON public.device_inventory(connection_id);
CREATE INDEX IF NOT EXISTS idx_device_inventory_domain ON public.device_inventory(domain);

CREATE TABLE IF NOT EXISTS public.device_states (
  entity_id TEXT NOT NULL,
  connection_id UUID NOT NULL REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  state TEXT,
  attributes JSONB DEFAULT '{}'::jsonb,
  last_updated TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (connection_id, entity_id)
);

CREATE TABLE IF NOT EXISTS public.device_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL,
  state TEXT NOT NULL,
  attributes JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE public.device_history ADD COLUMN IF NOT EXISTS connection_id UUID REFERENCES public.ha_connections(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_device_history_entity_time ON public.device_history(entity_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_device_history_connection ON public.device_history(connection_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.mcp_tools (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'tool',
  category TEXT,
  description TEXT NOT NULL,
  when_to_use TEXT,
  parameters JSONB DEFAULT '[]'::jsonb,
  returns TEXT,
  examples JSONB DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(connection_id, name)
);
CREATE INDEX IF NOT EXISTS idx_mcp_tools_connection ON public.mcp_tools(connection_id);
CREATE INDEX IF NOT EXISTS idx_mcp_tools_type ON public.mcp_tools(type);

CREATE TABLE IF NOT EXISTS public.agents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL DEFAULT 'agent',
  description TEXT NOT NULL,
  when_to_use TEXT NOT NULL,
  input TEXT,
  output TEXT,
  examples JSONB DEFAULT '[]'::jsonb,
  tags TEXT[] DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS public.mcp_resources (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  resource_type TEXT NOT NULL,
  name TEXT NOT NULL,
  display_name TEXT,
  domain TEXT,
  room TEXT,
  description TEXT,
  state TEXT,
  metadata JSONB DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(connection_id, resource_type, name)
);
CREATE INDEX IF NOT EXISTS idx_mcp_resources_connection ON public.mcp_resources(connection_id);
CREATE INDEX IF NOT EXISTS idx_mcp_resources_type ON public.mcp_resources(resource_type);
CREATE INDEX IF NOT EXISTS idx_mcp_resources_domain ON public.mcp_resources(domain);
CREATE INDEX IF NOT EXISTS idx_mcp_resources_room ON public.mcp_resources(room);

CREATE TABLE IF NOT EXISTS public.mcp_raw_sync (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL UNIQUE REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  entity_count INT DEFAULT 0,
  service_domains TEXT[] DEFAULT '{}',
  toon_devices TEXT,
  toon_tools TEXT,
  toon_agents TEXT,
  accumulated_devices JSONB DEFAULT '[]'::jsonb,
  accumulated_tools JSONB DEFAULT '[]'::jsonb,
  synced_at TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE public.mcp_raw_sync ADD COLUMN IF NOT EXISTS toon_devices TEXT;
ALTER TABLE public.mcp_raw_sync ADD COLUMN IF NOT EXISTS toon_tools TEXT;
ALTER TABLE public.mcp_raw_sync ADD COLUMN IF NOT EXISTS toon_agents TEXT;
ALTER TABLE public.mcp_raw_sync ADD COLUMN IF NOT EXISTS accumulated_devices JSONB DEFAULT '[]'::jsonb;
ALTER TABLE public.mcp_raw_sync ADD COLUMN IF NOT EXISTS accumulated_tools JSONB DEFAULT '[]'::jsonb;

-- 6. Smart Home Learning: Climate, Energy, Anomalies, Habits, Panic & Preferences
CREATE TABLE IF NOT EXISTS public.climate_heating_rates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  room TEXT NOT NULL,
  room_temp_bucket INT NOT NULL,
  room_humidity_bucket TEXT NOT NULL,
  outside_temp_bucket INT NOT NULL,
  outside_humidity_bucket TEXT NOT NULL,
  avg_heating_rate FLOAT NOT NULL,
  sample_count INT DEFAULT 1,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  last_updated TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(connection_id, room, room_temp_bucket, room_humidity_bucket, outside_temp_bucket, outside_humidity_bucket)
);
CREATE INDEX IF NOT EXISTS idx_climate_rates_lookup
  ON public.climate_heating_rates(connection_id, room, room_temp_bucket, outside_temp_bucket);

CREATE TABLE IF NOT EXISTS public.room_adjacency_factors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  room TEXT NOT NULL,
  adjacent_room TEXT NOT NULL,
  heat_loss_factor FLOAT DEFAULT 1.0,
  sample_count INT DEFAULT 1,
  last_updated TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(connection_id, room, adjacent_room)
);

CREATE TABLE IF NOT EXISTS public.energy_schedules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  device_entity_id TEXT NOT NULL,
  start_time TIMESTAMPTZ NOT NULL,
  duration_minutes INT NOT NULL,
  avg_price_scheduled FLOAT,
  avg_price_avoided FLOAT,
  estimated_savings FLOAT,
  price_unit TEXT DEFAULT '€/kWh',
  status TEXT DEFAULT 'pending',
  automation_ids TEXT[],
  target_percent INT,
  battery_entity_id TEXT,
  source_type TEXT DEFAULT 'grid',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);
ALTER TABLE public.energy_schedules ADD COLUMN IF NOT EXISTS target_percent INT;
ALTER TABLE public.energy_schedules ADD COLUMN IF NOT EXISTS battery_entity_id TEXT;
ALTER TABLE public.energy_schedules ADD COLUMN IF NOT EXISTS source_type TEXT DEFAULT 'grid';
CREATE INDEX IF NOT EXISTS idx_energy_schedules_connection ON public.energy_schedules(connection_id, status);

CREATE TABLE IF NOT EXISTS public.charging_params (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  device_entity_id TEXT NOT NULL,
  battery_capacity_kwh FLOAT DEFAULT 75.0,
  avg_charging_speed_kw FLOAT DEFAULT 11.0,
  sample_count INT DEFAULT 0,
  last_updated TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(connection_id, device_entity_id)
);

CREATE TABLE IF NOT EXISTS public.anomaly_baselines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL,
  entity_type TEXT,
  mean_value FLOAT NOT NULL,
  stddev FLOAT NOT NULL,
  min_value FLOAT,
  max_value FLOAT,
  sample_count INT DEFAULT 0,
  last_updated TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(connection_id, entity_id)
);
CREATE INDEX IF NOT EXISTS idx_anomaly_baselines_connection ON public.anomaly_baselines(connection_id);

CREATE TABLE IF NOT EXISTS public.anomaly_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL,
  detected_value FLOAT NOT NULL,
  baseline_mean FLOAT NOT NULL,
  baseline_stddev FLOAT NOT NULL,
  deviation_sigma FLOAT NOT NULL,
  severity TEXT DEFAULT 'warning',
  message TEXT,
  acknowledged BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_anomaly_events_connection ON public.anomaly_events(connection_id);
CREATE INDEX IF NOT EXISTS idx_anomaly_events_created ON public.anomaly_events(created_at DESC);

CREATE TABLE IF NOT EXISTS public.behavior_patterns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL,
  service TEXT NOT NULL,
  day_of_week INT,
  hour INT NOT NULL,
  minute_bucket INT DEFAULT 0,
  occurrence_count INT DEFAULT 1,
  last_occurred TIMESTAMPTZ DEFAULT NOW(),
  confidence FLOAT DEFAULT 0.0,
  suppressed BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(connection_id, entity_id, service, day_of_week, hour)
);
CREATE INDEX IF NOT EXISTS idx_behavior_patterns_connection ON public.behavior_patterns(connection_id);
CREATE INDEX IF NOT EXISTS idx_behavior_patterns_time ON public.behavior_patterns(hour, day_of_week);

CREATE TABLE IF NOT EXISTS public.context_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL,
  service TEXT,
  service_data JSONB DEFAULT '{}'::jsonb,
  outdoor_temp FLOAT,
  outdoor_weather TEXT,
  presence_state TEXT,
  user_destination TEXT,
  hour_of_day INT NOT NULL,
  day_of_week INT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_context_snapshots_conn_entity ON public.context_snapshots(connection_id, entity_id);
CREATE INDEX IF NOT EXISTS idx_context_snapshots_created ON public.context_snapshots(created_at DESC);

CREATE TABLE IF NOT EXISTS public.behavior_correlations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  trigger_entity_id TEXT NOT NULL,
  trigger_state TEXT NOT NULL,
  conditions JSONB NOT NULL DEFAULT '{}'::jsonb,
  action_entity_id TEXT NOT NULL,
  action_service TEXT NOT NULL,
  action_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurrence_count INT DEFAULT 1,
  confidence FLOAT DEFAULT 0.5,
  auto_executable BOOLEAN DEFAULT FALSE,
  suppressed BOOLEAN DEFAULT FALSE,
  last_triggered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(connection_id, trigger_entity_id, trigger_state, action_entity_id, action_service)
);
CREATE INDEX IF NOT EXISTS idx_correlations_lookup ON public.behavior_correlations(connection_id, trigger_entity_id, trigger_state);
CREATE INDEX IF NOT EXISTS idx_correlations_confidence ON public.behavior_correlations(confidence DESC);

CREATE TABLE IF NOT EXISTS public.panic_config (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL UNIQUE REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  enabled BOOLEAN DEFAULT TRUE,
  country_code TEXT DEFAULT 'BE',
  emergency_contacts JSONB DEFAULT '[]'::jsonb,
  door_locks JSONB DEFAULT '[]'::jsonb,
  light_entities JSONB DEFAULT '[]'::jsonb,
  alarm_entity TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.user_preferences (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL UNIQUE REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  briefing_enabled BOOLEAN DEFAULT TRUE,
  briefing_time TIME DEFAULT '07:00',
  briefing_include_weather BOOLEAN DEFAULT TRUE,
  briefing_include_energy BOOLEAN DEFAULT TRUE,
  briefing_include_calendar BOOLEAN DEFAULT FALSE,
  briefing_speak_aloud BOOLEAN DEFAULT TRUE,
  timezone TEXT DEFAULT 'Europe/Brussels',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 7. Seed Default Specialist Agents & Global MCP Tools (idempotent)
INSERT INTO public.agents (name, type, description, when_to_use, input, output, examples, tags) VALUES
('personal_assistant', 'agent', 'Handles personal life management: calendar, email, weather, music, tasks.', 'User asks about meetings, emails, weather forecast, playing music, or to-do items.', 'Natural language request about personal tasks', 'Response with information or confirmation of action taken', '["What''s my next meeting?"]', ARRAY['calendar', 'email', 'weather', 'music', 'tasks', 'personal']),
('automation_creator', 'agent', 'Creates new Home Assistant automations from user intent.', 'User wants something to happen automatically, on schedule, or in response to triggers.', 'Description of desired automation behavior', 'Generated automation YAML (requires user confirmation)', '["Turn on lights at sunset"]', ARRAY['automation', 'create', 'schedule', 'trigger']),
('automation_handler', 'agent', 'Enables, disables, or manually triggers existing automations.', 'User wants to control an existing automation''s runtime state.', 'Automation name and desired action', 'Confirmation of automation state change', '["Disable the morning routine"]', ARRAY['automation', 'enable', 'disable', 'trigger', 'toggle']),
('automation_engineer', 'agent', 'Proactively suggests new automations based on observed usage patterns.', 'System detects repetitive behavior that could be automated.', 'Pattern analysis results from analyzer agent', 'Automation proposal (checked against denied proposals first)', '["Propose coffee machine automation"]', ARRAY['automation', 'suggest', 'proactive', 'patterns']),
('analyzer', 'agent', 'Analyzes device history to find patterns, routines, and anomalies.', 'User asks why something happens, wants to see patterns, or needs behavior analysis.', 'Device history data or user question about patterns', 'List of detected patterns with confidence scores', '["Show me my routines"]', ARRAY['analyze', 'patterns', 'history', 'why', 'routines']),
('proposal_validator', 'agent', 'Checks if an automation proposal was previously denied by the user.', 'Before proposing any automation to the user (prevents nagging).', 'Proposed automation text', 'ALLOW, WARN, or REJECT', '["Validate automation proposal"]', ARRAY['validate', 'proposal', 'denied', 'check'])
ON CONFLICT (name) DO UPDATE SET
  description = EXCLUDED.description,
  when_to_use = EXCLUDED.when_to_use,
  input = EXCLUDED.input,
  output = EXCLUDED.output,
  examples = EXCLUDED.examples,
  tags = EXCLUDED.tags;

INSERT INTO public.mcp_tools (connection_id, name, type, category, description, when_to_use, parameters, returns, examples) VALUES
(NULL, 'get_lights', 'tool', 'devices', 'Returns all light entities with their current state.', 'User mentions lights, lamps, or brightness.', '[{"name": "room", "type": "string", "optional": true}]', 'Array of light states', '[]'),
(NULL, 'get_switches', 'tool', 'devices', 'Returns all switch entities with their current state.', 'User mentions switches, plugs, or appliances.', '[{"name": "room", "type": "string", "optional": true}]', 'Array of switch states', '[]'),
(NULL, 'get_climate', 'tool', 'devices', 'Returns climate devices with temperature and mode.', 'User mentions temperature, heating, cooling, or thermostat.', '[{"name": "room", "type": "string", "optional": true}]', 'Array of climate states', '[]'),
(NULL, 'get_covers', 'tool', 'devices', 'Returns cover entities (blinds, garage doors, curtains).', 'User mentions blinds, curtains, or garage doors.', '[{"name": "room", "type": "string", "optional": true}]', 'Array of cover states', '[]'),
(NULL, 'search_devices', 'tool', 'devices', 'Searches devices by name, description, or function.', 'User refers to a device by nickname or room.', '[{"name": "query", "type": "string", "required": true}]', 'Matching devices', '[]'),
(NULL, 'execute_ha_service', 'tool', 'actions', 'Executes a Home Assistant service on one or more entities.', 'Control devices after identifying them.', '[{"name": "entity_id", "type": "string", "required": true}, {"name": "service", "type": "string", "required": true}]', 'Execution result', '[]'),
(NULL, 'save_memory', 'tool', 'memory', 'Stores a user preference, alias, or fact.', 'User asks to remember a preference or alias.', '[{"name": "text", "type": "string", "required": true}]', 'Confirmation', '[]'),
(NULL, 'search_memory', 'tool', 'memory', 'Retrieves stored user preferences and facts.', 'Need context about user preferences or past instructions.', '[{"name": "query", "type": "string", "required": true}]', 'Relevant memories', '[]'),
(NULL, 'get_automations', 'tool', 'automation', 'Returns Home Assistant automations with state.', 'User asks about automations or routines.', '[{"name": "filter", "type": "string", "optional": true}]', 'Array of automations', '[]')
ON CONFLICT (connection_id, name) DO NOTHING;
