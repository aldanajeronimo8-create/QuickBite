-- The tracked migration set uses this table without ever creating it.
-- Supply only its application schema for the isolated synthetic E2E database.
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS grade TEXT,
  ADD COLUMN IF NOT EXISTS student_code TEXT;

ALTER TABLE public.student_data_consents
  ADD COLUMN IF NOT EXISTS data_categories TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS public.parent_student_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  student_user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  relationship TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT parent_student_links_parent_student_unique UNIQUE (parent_user_id, student_user_id)
);

CREATE INDEX IF NOT EXISTS parent_student_links_parent_active_idx
  ON public.parent_student_links (parent_user_id, active, created_at DESC);
CREATE INDEX IF NOT EXISTS parent_student_links_student_active_idx
  ON public.parent_student_links (student_user_id, active, created_at DESC);

ALTER TABLE public.parent_student_links ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.parent_student_links TO authenticated;
GRANT ALL ON public.parent_student_links TO service_role;

-- Parent context and the effective-student helper are referenced but not created by tracked migrations.
CREATE TABLE IF NOT EXISTS public.parent_active_student_context (
  parent_user_id UUID PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  student_user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.parent_active_student_context ENABLE ROW LEVEL SECURITY;
CREATE POLICY parent_active_student_context_select_own
  ON public.parent_active_student_context FOR SELECT TO authenticated USING (parent_user_id = auth.uid());
GRANT SELECT ON public.parent_active_student_context TO authenticated;
GRANT ALL ON public.parent_active_student_context TO service_role;

CREATE OR REPLACE FUNCTION public.effective_student_user_id()
RETURNS UUID
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog, auth
AS $$
  SELECT COALESCE(
    (
      SELECT context.student_user_id
      FROM public.parent_active_student_context AS context
      JOIN public.parent_student_links AS link
        ON link.parent_user_id = context.parent_user_id
       AND link.student_user_id = context.student_user_id
       AND link.active = TRUE
      WHERE context.parent_user_id = auth.uid()
    ),
    auth.uid()
  );
$$;

REVOKE ALL ON FUNCTION public.effective_student_user_id() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.effective_student_user_id() TO authenticated, service_role;

-- Login checks for unfinished parent registration. Synthetic E2E parent accounts
-- are already provisioned and should receive the app's expected validation result.
CREATE OR REPLACE FUNCTION public.complete_pending_parent_registration()
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth
AS $
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'not_authorized';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.profiles
    WHERE id = auth.uid()
      AND role IN ('parent', 'both', 'admin', 'administrator')
  ) THEN
    RAISE EXCEPTION 'invalid_parent_registration';
  END IF;
END;
$;

REVOKE ALL ON FUNCTION public.complete_pending_parent_registration()
FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.complete_pending_parent_registration()
TO authenticated, service_role;

-- These application tables are referenced by the current UI and later SQL,
-- but are absent from the tracked baseline migrations.
CREATE TABLE IF NOT EXISTS public.favorites (
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, product_id)
);

ALTER TABLE public.favorites ENABLE ROW LEVEL SECURITY;
CREATE POLICY favorites_manage_effective_student
  ON public.favorites FOR ALL TO authenticated
  USING (user_id = public.effective_student_user_id() OR public.is_admin())
  WITH CHECK (user_id = public.effective_student_user_id() OR public.is_admin());
GRANT SELECT, INSERT, UPDATE, DELETE ON public.favorites TO authenticated;

CREATE TABLE IF NOT EXISTS public.student_dietary_profiles (
  student_user_id UUID PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  allergies TEXT[] NOT NULL DEFAULT '{}',
  restrictions TEXT[] NOT NULL DEFAULT '{}',
  notes TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.student_dietary_profiles ENABLE ROW LEVEL SECURITY;
CREATE POLICY student_dietary_profiles_manage_related
  ON public.student_dietary_profiles FOR ALL TO authenticated
  USING (student_user_id = public.effective_student_user_id() OR public.is_admin())
  WITH CHECK (student_user_id = public.effective_student_user_id() OR public.is_admin());
GRANT SELECT, INSERT, UPDATE, DELETE ON public.student_dietary_profiles TO authenticated;

-- Wallet migrations also use these tables without creating their base schema.
CREATE TABLE IF NOT EXISTS public.wallet_accounts (
  user_id UUID PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  balance NUMERIC(12, 2) NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.wallet_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  amount NUMERIC(12, 2) NOT NULL,
  balance_after NUMERIC(12, 2) NOT NULL,
  type TEXT NOT NULL,
  description TEXT NOT NULL,
  reference_id TEXT,
  order_id UUID REFERENCES public.orders(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.wallet_topup_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
  method TEXT NOT NULL DEFAULT 'manual',
  reference TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  reviewed_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  rejection_reason TEXT,
  comment TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS wallet_transactions_user_created_idx
  ON public.wallet_transactions (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS wallet_topup_requests_user_created_idx
  ON public.wallet_topup_requests (user_id, created_at DESC);

ALTER TABLE public.wallet_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wallet_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wallet_topup_requests ENABLE ROW LEVEL SECURITY;

CREATE POLICY wallet_accounts_select_related
  ON public.wallet_accounts FOR SELECT TO authenticated
  USING (
    user_id = auth.uid()
    OR public.is_admin()
    OR EXISTS (
      SELECT 1 FROM public.parent_student_links AS link
      WHERE link.parent_user_id = auth.uid()
        AND link.student_user_id = wallet_accounts.user_id
        AND link.active = TRUE
    )
  );

CREATE POLICY wallet_transactions_select_related
  ON public.wallet_transactions FOR SELECT TO authenticated
  USING (
    user_id = auth.uid()
    OR public.is_admin()
    OR EXISTS (
      SELECT 1 FROM public.parent_student_links AS link
      WHERE link.parent_user_id = auth.uid()
        AND link.student_user_id = wallet_transactions.user_id
        AND link.active = TRUE
    )
  );

CREATE POLICY wallet_topup_requests_select_related
  ON public.wallet_topup_requests FOR SELECT TO authenticated
  USING (
    user_id = auth.uid()
    OR public.is_admin()
    OR EXISTS (
      SELECT 1 FROM public.parent_student_links AS link
      WHERE link.parent_user_id = auth.uid()
        AND link.student_user_id = wallet_topup_requests.user_id
        AND link.active = TRUE
    )
  );

GRANT SELECT ON public.wallet_accounts, public.wallet_transactions, public.wallet_topup_requests TO authenticated;
GRANT ALL ON public.wallet_accounts, public.wallet_transactions, public.wallet_topup_requests TO service_role;

-- The application calls this RPC and a later migration grants it, but the
-- tracked migration history never defines it. PL/pgSQL resolves the wallet
-- tables when first called, after the later wallet migrations have run.
CREATE OR REPLACE FUNCTION public.list_admin_wallet_topup_requests(p_limit INTEGER DEFAULT 100)
RETURNS TABLE (
  id UUID,
  user_id UUID,
  amount NUMERIC,
  method TEXT,
  reference TEXT,
  comment TEXT,
  status TEXT,
  rejection_reason TEXT,
  created_at TIMESTAMPTZ,
  reviewed_at TIMESTAMPTZ,
  reviewed_by UUID,
  full_name TEXT,
  email TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_admin() THEN
    RAISE EXCEPTION 'not_authorized';
  END IF;

  RETURN QUERY
  SELECT request.id, request.user_id, request.amount, request.method,
         request.reference, request.comment, request.status,
         request.rejection_reason, request.created_at, request.reviewed_at,
         request.reviewed_by, profile.full_name, profile.email
  FROM public.wallet_topup_requests AS request
  LEFT JOIN public.profiles AS profile ON profile.id = request.user_id
  ORDER BY request.created_at DESC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
END;
$$;

REVOKE ALL ON FUNCTION public.list_admin_wallet_topup_requests(INTEGER)
FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_admin_wallet_topup_requests(INTEGER)
TO authenticated, service_role;

-- A later tracked migration creates an allergen RPC without creating its table.
CREATE TABLE IF NOT EXISTS public.product_allergens (
  product_id UUID NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  allergen TEXT NOT NULL CHECK (length(trim(allergen)) BETWEEN 1 AND 120),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (product_id, allergen)
);

ALTER TABLE public.product_allergens ENABLE ROW LEVEL SECURITY;
CREATE POLICY product_allergens_select_authenticated
  ON public.product_allergens FOR SELECT TO authenticated USING (TRUE);
GRANT SELECT ON public.product_allergens TO authenticated;
GRANT ALL ON public.product_allergens TO service_role;

-- Several order migrations refer to pickup slots before the table's migration.
CREATE TABLE IF NOT EXISTS public.pickup_slots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
  starts_at TIME NOT NULL,
  ends_at TIME NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  max_orders INTEGER CHECK (max_orders IS NULL OR max_orders > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT pickup_slots_time_range CHECK (starts_at < ends_at)
);

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS student_comment TEXT,
  ADD COLUMN IF NOT EXISTS ready_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancellation_reason TEXT,
  ADD COLUMN IF NOT EXISTS scheduled_for TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS pickup_slot_id UUID REFERENCES public.pickup_slots(id) ON DELETE RESTRICT;
