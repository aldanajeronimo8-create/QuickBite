-- New parent signups submit the family code only in this authenticated RPC
-- body. Do not persist bearer codes in raw_user_meta_data (which is user-editable
-- and may be copied into JWT user_metadata claims).
CREATE OR REPLACE FUNCTION public.complete_parent_registration(
  p_student_code text,
  p_relationship text DEFAULT 'Padre'::text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_email text;
  v_name text;
  v_profile_id uuid;
  v_code text := upper(trim(p_student_code));
  v_relationship text := COALESCE(NULLIF(trim(p_relationship), ''), 'Padre');
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'not_authorized';
  END IF;

  -- Serialize completion requests for this Auth identity.
  SELECT lower(u.email), COALESCE(u.raw_user_meta_data ->> 'full_name', '')
    INTO v_email, v_name
  FROM auth.users AS u
  WHERE u.id = v_user_id
  FOR UPDATE;

  IF NOT FOUND OR v_name = '' OR v_email IS NULL THEN
    RAISE EXCEPTION 'invalid_parent_registration';
  END IF;

  IF v_code IS NULL OR v_code !~ '^QB-(?:[A-F0-9]{8}|[A-F0-9]{16})$' THEN
    RAISE EXCEPTION 'invalid_or_expired_student_code';
  END IF;

  INSERT INTO public.profiles AS existing (id, email, full_name, role)
  VALUES (v_user_id, v_email, v_name, 'parent')
  ON CONFLICT (id) DO UPDATE
    SET email = EXCLUDED.email,
        full_name = EXCLUDED.full_name,
        role = CASE WHEN existing.role IN ('both', 'student_parent') THEN existing.role ELSE 'parent' END,
        updated_at = clock_timestamp()
    WHERE existing.role IN ('parent', 'both', 'student_parent')
  RETURNING id INTO v_profile_id;

  IF v_profile_id IS NULL THEN
    RAISE EXCEPTION 'parent_profile_role_conflict';
  END IF;

  PERFORM public.link_parent_to_student(v_code, v_relationship);

  -- Clear any legacy pending fields after a successful migration from the
  -- previous metadata-based signup flow.
  UPDATE auth.users
  SET raw_user_meta_data = COALESCE(raw_user_meta_data, '{}'::jsonb)
      - 'pending_student_code' - 'pending_relationship',
      updated_at = clock_timestamp()
  WHERE id = v_user_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.complete_parent_registration(text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_parent_registration(text, text)
  TO authenticated;

COMMENT ON FUNCTION public.complete_parent_registration(text, text) IS
  'Atomically creates/updates a parent profile and redeems a family code supplied in the authenticated request body. New parent codes are not stored in user_metadata or JWT claims.';
