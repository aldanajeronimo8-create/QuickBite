-- Close the student link-code enumeration oracle when the legacy function
-- exists. Some clean local migration histories omit this compatibility RPC.
-- The parent registration UI no longer performs a preflight lookup; codes are
-- checked and consumed atomically by the authenticated linking flow.
DO $migration$
BEGIN
  IF to_regprocedure('public.validate_student_link_code(text)') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.validate_student_link_code(TEXT)
      FROM PUBLIC, anon, authenticated;

    COMMENT ON FUNCTION public.validate_student_link_code(TEXT) IS
      'Legacy compatibility function. Browser execution is revoked; parent registration must redeem codes through the authenticated, transactional link_parent_to_student flow.';
  END IF;
END
$migration$;
