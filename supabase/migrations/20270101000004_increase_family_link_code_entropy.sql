-- New family-link codes carry 64 bits of entropy. Continue accepting
-- already-issued 8-hex-character codes until their existing expiry.
CREATE OR REPLACE FUNCTION public.get_or_create_student_code(
  p_force_new boolean DEFAULT false,
  p_student_user_id uuid DEFAULT NULL::uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_user uuid := coalesce(p_student_user_id, v_actor);
  v_role text;
  v_email text;
  v_code text;
  v_expires_at timestamptz;
  v_protected boolean := false;
BEGIN
  IF v_actor IS NULL OR NOT public.can_use_protected_account() THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  SELECT role, lower(email)
    INTO v_role, v_email
  FROM public.profiles
  WHERE id = v_user
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'student_not_found';
  END IF;

  IF v_user <> v_actor
     AND NOT public.is_linked_parent(v_user)
     AND NOT public.is_admin() THEN
    RAISE EXCEPTION 'not_authorized';
  END IF;

  IF v_role NOT IN ('student', 'both', 'student_parent', 'all') THEN
    RAISE EXCEPTION 'student_only';
  END IF;

  v_protected := public.is_protected_admin_email(v_email);

  IF NOT coalesce(p_force_new, false) THEN
    SELECT flc.code, flc.expires_at
      INTO v_code, v_expires_at
    FROM public.family_link_codes AS flc
    WHERE flc.student_user_id = v_user
      AND flc.used_at IS NULL
      AND flc.expires_at > clock_timestamp()
    ORDER BY flc.created_at DESC
    LIMIT 1;
  END IF;

  IF v_code IS NULL THEN
    LOOP
      v_code := 'QB-' || upper(substr(replace(pg_catalog.gen_random_uuid()::text, '-', ''), 1, 16));
      EXIT WHEN NOT EXISTS (
        SELECT 1 FROM public.profiles WHERE student_code = v_code
      ) AND NOT EXISTS (
        SELECT 1 FROM public.family_link_codes WHERE code = v_code
      );
    END LOOP;

    v_expires_at := clock_timestamp() + interval '30 days';
    IF NOT v_protected THEN
      UPDATE public.profiles
      SET student_code = v_code, updated_at = clock_timestamp()
      WHERE id = v_user;
    END IF;

    INSERT INTO public.family_link_codes(student_user_id, code, expires_at)
    VALUES (v_user, v_code, v_expires_at);
  ELSIF NOT v_protected THEN
    UPDATE public.profiles
    SET student_code = v_code, updated_at = clock_timestamp()
    WHERE id = v_user
      AND student_code IS DISTINCT FROM v_code;
  END IF;

  RETURN jsonb_build_object('code', v_code, 'expires_at', v_expires_at);
END;
$function$;

REVOKE ALL ON FUNCTION public.get_or_create_student_code(boolean, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_or_create_student_code(boolean, uuid)
  TO authenticated, service_role;

COMMENT ON FUNCTION public.get_or_create_student_code(boolean, uuid) IS
  'Creates 64-bit-entropy family-link codes for new redemptions. Existing unexpired 8-hex-character codes remain valid until consumed or expired.';
