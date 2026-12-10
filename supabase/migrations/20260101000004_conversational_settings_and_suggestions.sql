-- ============================================================================
-- Migration: 20260101000004_conversational_settings_and_suggestions.sql
-- SOTA Conversational Settings, Onboarding & Habit-Based Setup Suggestions:
--   1. Keep `update_wallet_guardrails` as SECURITY INVOKER (0 Advisor warnings!)
--      paired with owner-scoped RLS + a BEFORE trigger (`protect_wallet_balance`)
--      so authenticated users can adjust their own daily/monthly caps & BYOK mode
--      while NEVER being able to tamper with prepaid `balance_micro_usd`.
--   2. Extend `user_settings` with onboarding state, active situation profile,
--      and proactive setup suggestion opt-in.
--   3. Create `setup_suggestions` table for deduplicated habit-based setup tips.
--   4. Create `settings_change_audit` table for reversible undo history.
-- 100% idempotent & Supabase Security/Performance Advisor clean.
-- ============================================================================

-- 1. Balance-tamper-proof wallet guardrails (SECURITY INVOKER + trigger protection)
CREATE OR REPLACE FUNCTION public.protect_wallet_balance()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF COALESCE(current_setting('request.jwt.claim.role', true), current_user) <> 'service_role' THEN
    IF TG_OP = 'INSERT' AND COALESCE(NEW.balance_micro_usd, 0) <> 0 THEN
      RAISE EXCEPTION 'Cannot initialize non-zero wallet balance directly';
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.balance_micro_usd IS DISTINCT FROM OLD.balance_micro_usd THEN
      RAISE EXCEPTION 'Wallet balance can only be modified server-side';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_wallet_balance ON public.user_wallets;
CREATE TRIGGER trg_protect_wallet_balance
  BEFORE INSERT OR UPDATE ON public.user_wallets
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_wallet_balance();

DO $$
DECLARE pol RECORD;
BEGIN
  FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'user_wallets' LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.user_wallets', pol.policyname);
  END LOOP;
  CREATE POLICY user_wallets_service_all ON public.user_wallets
    FOR ALL TO service_role USING (true) WITH CHECK (true);
  CREATE POLICY user_wallets_owner_select ON public.user_wallets
    FOR SELECT TO authenticated
    USING ((SELECT auth.uid()) = user_id);
  CREATE POLICY user_wallets_owner_insert ON public.user_wallets
    FOR INSERT TO authenticated
    WITH CHECK ((SELECT auth.uid()) = user_id AND balance_micro_usd = 0);
  CREATE POLICY user_wallets_owner_update ON public.user_wallets
    FOR UPDATE TO authenticated
    USING ((SELECT auth.uid()) = user_id)
    WITH CHECK ((SELECT auth.uid()) = user_id);
END $$;

CREATE OR REPLACE FUNCTION public.update_wallet_guardrails(
  p_daily_limit_micro_usd BIGINT,
  p_monthly_limit_micro_usd BIGINT,
  p_byok_mode BOOLEAN
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := (SELECT auth.uid());
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;
  IF p_daily_limit_micro_usd < 0 OR p_monthly_limit_micro_usd < 0 THEN
    RAISE EXCEPTION 'Spend limits must be non-negative';
  END IF;

  INSERT INTO public.user_wallets (user_id, balance_micro_usd, daily_limit_micro_usd, monthly_limit_micro_usd, byok_mode, updated_at)
  VALUES (v_uid, 0, p_daily_limit_micro_usd, p_monthly_limit_micro_usd, p_byok_mode, NOW())
  ON CONFLICT (user_id) DO UPDATE
    SET daily_limit_micro_usd = EXCLUDED.daily_limit_micro_usd,
        monthly_limit_micro_usd = EXCLUDED.monthly_limit_micro_usd,
        byok_mode = EXCLUDED.byok_mode,
        updated_at = NOW();
END;
$$;
REVOKE ALL ON FUNCTION public.update_wallet_guardrails(BIGINT, BIGINT, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_wallet_guardrails(BIGINT, BIGINT, BOOLEAN) TO authenticated, service_role;

-- 2. Extend `user_settings` (reuse existing unique index `user_settings_user_id_key` — drop any duplicate)
ALTER TABLE public.user_settings
  ADD COLUMN IF NOT EXISTS onboarding_completed BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS onboarding_completed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS active_profile TEXT NOT NULL DEFAULT 'balanced',
  ADD COLUMN IF NOT EXISTS proactive_suggestions_opt_in BOOLEAN NOT NULL DEFAULT true;

DROP INDEX IF EXISTS public.idx_user_settings_user_id_unique;

-- 3. Habit-Based Proactive Setup Suggestions table
CREATE TABLE IF NOT EXISTS public.setup_suggestions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  connection_id UUID REFERENCES public.ha_connections(id) ON DELETE CASCADE,
  suggestion_key TEXT NOT NULL,
  title TEXT NOT NULL,
  rationale TEXT NOT NULL,
  evidence_count INTEGER NOT NULL DEFAULT 1,
  proposed_changes JSONB NOT NULL DEFAULT '[]'::jsonb,
  secure_setup_target TEXT,
  estimated_cost_note TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'dismissed', 'snoozed')),
  snoozed_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_setup_suggestions_user_key UNIQUE (user_id, suggestion_key)
);

CREATE INDEX IF NOT EXISTS idx_setup_suggestions_user_pending
  ON public.setup_suggestions (user_id, created_at DESC)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_setup_suggestions_connection_id
  ON public.setup_suggestions (connection_id)
  WHERE connection_id IS NOT NULL;

ALTER TABLE public.setup_suggestions ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE pol RECORD;
BEGIN
  FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'setup_suggestions' LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.setup_suggestions', pol.policyname);
  END LOOP;
  CREATE POLICY setup_suggestions_service_all ON public.setup_suggestions
    FOR ALL TO service_role USING (true) WITH CHECK (true);
  CREATE POLICY setup_suggestions_owner_all ON public.setup_suggestions
    FOR ALL TO authenticated
    USING ((SELECT auth.uid()) = user_id)
    WITH CHECK ((SELECT auth.uid()) = user_id);
END $$;

-- 4. Reversible Settings Change Audit table (powers cross-session Undo & transparency)
CREATE TABLE IF NOT EXISTS public.settings_change_audit (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'chat' CHECK (source IN ('onboarding', 'chat', 'profile', 'suggestion', 'undo', 'manual')),
  summary TEXT NOT NULL,
  previous_values JSONB NOT NULL DEFAULT '{}'::jsonb,
  new_values JSONB NOT NULL DEFAULT '{}'::jsonb,
  undone BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_settings_change_audit_user_time
  ON public.settings_change_audit (user_id, created_at DESC);

ALTER TABLE public.settings_change_audit ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE pol RECORD;
BEGIN
  FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'settings_change_audit' LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.settings_change_audit', pol.policyname);
  END LOOP;
  CREATE POLICY settings_change_audit_service_all ON public.settings_change_audit
    FOR ALL TO service_role USING (true) WITH CHECK (true);
  CREATE POLICY settings_change_audit_owner_all ON public.settings_change_audit
    FOR ALL TO authenticated
    USING ((SELECT auth.uid()) = user_id)
    WITH CHECK ((SELECT auth.uid()) = user_id);
END $$;
