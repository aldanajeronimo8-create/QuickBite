-- School-scoped authorization primitive for tenant-aware RLS policies.
-- This helper only evaluates the caller's active membership. It does not
-- assign legacy users to schools or change any existing application policy.

CREATE OR REPLACE FUNCTION public.has_active_school_membership(
  p_school_id UUID,
  p_allowed_roles TEXT[] DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT
    auth.uid() IS NOT NULL
    AND p_school_id IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.school_memberships AS membership
      JOIN public.schools AS school
        ON school.id = membership.school_id
      WHERE membership.school_id = p_school_id
        AND school.status = 'active'
        AND membership.user_id = (SELECT auth.uid())
        AND membership.status = 'active'
        AND (
          p_allowed_roles IS NULL
          OR membership.role = ANY (p_allowed_roles)
        )
    );
$function$;

-- Functions are executable by PUBLIC by default. Restrict this helper to
-- authenticated callers; RLS policies can invoke it as the authenticated role.
REVOKE ALL ON FUNCTION public.has_active_school_membership(UUID, TEXT[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.has_active_school_membership(UUID, TEXT[])
  TO authenticated;

COMMENT ON FUNCTION public.has_active_school_membership(UUID, TEXT[]) IS
  'Returns true only when auth.uid() has an active membership in the requested school and, when supplied, one of the allowed roles. Intended for tenant-aware RLS predicates.';
