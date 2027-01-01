-- Additive multi-school identity foundation.
-- This migration intentionally does not assign existing data to a school or
-- change existing application RLS policies. Tenant data backfill and policy
-- conversion require a separately verified ownership map.

CREATE TABLE IF NOT EXISTS public.schools (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 160),
  slug TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT schools_slug_format CHECK (slug = lower(slug) AND slug ~ '^[a-z0-9]+([a-z0-9-]*[a-z0-9])?$'),
  CONSTRAINT schools_slug_unique UNIQUE (slug)
);

CREATE TABLE IF NOT EXISTS public.school_memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES public.schools(id) ON DELETE RESTRICT,
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('school_admin', 'staff', 'student', 'parent')),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('invited', 'active', 'suspended', 'revoked')),
  created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT school_memberships_school_user_unique UNIQUE (school_id, user_id)
);

CREATE INDEX IF NOT EXISTS school_memberships_user_status_idx
  ON public.school_memberships (user_id, status, school_id);

CREATE INDEX IF NOT EXISTS school_memberships_school_status_role_idx
  ON public.school_memberships (school_id, status, role, user_id);

DROP TRIGGER IF EXISTS schools_touch_updated_at ON public.schools;
CREATE TRIGGER schools_touch_updated_at
  BEFORE UPDATE ON public.schools
  FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

DROP TRIGGER IF EXISTS school_memberships_touch_updated_at ON public.school_memberships;
CREATE TRIGGER school_memberships_touch_updated_at
  BEFORE UPDATE ON public.school_memberships
  FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

ALTER TABLE public.schools ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.school_memberships ENABLE ROW LEVEL SECURITY;

-- Browsers can only discover schools where the current user has an active
-- membership. The membership policy below exposes only the caller's own rows.
DROP POLICY IF EXISTS schools_select_active_membership ON public.schools;
CREATE POLICY schools_select_active_membership
  ON public.schools
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.school_memberships AS membership
      WHERE membership.school_id = schools.id
        AND membership.user_id = (SELECT auth.uid())
        AND membership.status = 'active'
        AND schools.status = 'active'
    )
  );

DROP POLICY IF EXISTS school_memberships_select_own ON public.school_memberships;
CREATE POLICY school_memberships_select_own
  ON public.school_memberships
  FOR SELECT
  TO authenticated
  USING (user_id = (SELECT auth.uid()));

-- No direct browser writes. School provisioning and membership administration
-- will be implemented later through separately reviewed, school-authorized RPCs.
REVOKE ALL ON TABLE public.schools FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.school_memberships FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.schools TO authenticated;
GRANT SELECT ON TABLE public.school_memberships TO authenticated;
GRANT ALL ON TABLE public.schools TO service_role;
GRANT ALL ON TABLE public.school_memberships TO service_role;

COMMENT ON TABLE public.schools IS
  'School tenant registry. Existing QuickBite data is not assigned by this migration.';
COMMENT ON TABLE public.school_memberships IS
  'User-to-school authorization edge. Browser roles can read only their own membership rows; writes are server-controlled.';
