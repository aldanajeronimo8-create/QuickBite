-- Close the student link-code enumeration oracle.
-- The parent registration UI no longer performs a preflight lookup. The code
-- is checked and consumed atomically by link_parent_to_student() after the
-- parent authenticates. Keep this function unavailable to all browser roles.
REVOKE ALL ON FUNCTION public.validate_student_link_code(TEXT)
  FROM PUBLIC, anon, authenticated;

COMMENT ON FUNCTION public.validate_student_link_code(TEXT) IS
  'Legacy compatibility function. Browser execution is revoked; parent registration must redeem codes through the authenticated, transactional link_parent_to_student flow.';
