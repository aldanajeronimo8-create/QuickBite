-- Harden parent registration completion and make link-code limits race-safe.
-- The redemption RPC is the only browser-accessible path that consumes a code.
-- All mutations remain in the caller's PostgreSQL transaction: invalid codes,
-- expired codes, limit failures, and link failures roll back profile + metadata.
CREATE OR REPLACE FUNCTION public.link_parent_to_student(
  p_student_code text,
  p_relationship text DEFAULT 'Acudiente'::text
)
RETURNS public.parent_student_links
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth
AS $function$
DECLARE
  v_parent uuid := auth.uid();
  v_student uuid;
  v_code_id uuid;
  v_link public.parent_student_links;
  v_parent_count integer;
  v_student_parent_count integer;
  v_relationship text := nullif(trim(p_relationship), '');
BEGIN
  IF v_parent IS NULL OR NOT public.can_use_protected_account() THEN
    RAISE EXCEPTION 'not_authorized';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = v_parent
      AND role IN ('parent', 'both', 'student_parent', 'all')
      AND active = true
  ) THEN
    RAISE EXCEPTION 'parent_role_required';
  END IF;

  IF v_relationship IS NULL THEN
    v_relationship := 'Acudiente';
  END IF;
  IF v_relationship NOT IN (
    'Padre', 'Madre', 'Acudiente', 'Tutor legal',
    'Abuelo/a', 'Tío/a', 'Hermano/a', 'Familiar', 'Otro'
  ) THEN
    RAISE EXCEPTION 'invalid_relationship';
  END IF;

  IF p_student_code IS NULL OR upper(trim(p_student_code)) !~ '^QB-(?:[A-F0-9]{8}|[A-F0-9]{16}) THEN
    RAISE EXCEPTION 'invalid_or_expired_student_code';
  END IF;

  SELECT id, student_user_id
    INTO v_code_id, v_student
  FROM public.family_link_codes
  WHERE code = upper(trim(p_student_code))
    AND used_at IS NULL
    AND expires_at > clock_timestamp()
  FOR UPDATE;

  IF v_code_id IS NULL THEN
    RAISE EXCEPTION 'invalid_or_expired_student_code';
  END IF;
  IF v_student = v_parent THEN
    RAISE EXCEPTION 'invalid_family_link';
  END IF;

  -- Serialize all redemptions involving either account. Locking the code row
  -- alone does not prevent two different codes for one student from exceeding
  -- the family limit, or one parent from exceeding the child limit.
  PERFORM p.id
  FROM public.profiles AS p
  WHERE p.id IN (v_parent, v_student)
  ORDER BY p.id
  FOR UPDATE;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = v_parent
      AND role IN ('parent', 'both', 'student_parent', 'all')
      AND active = true
  ) THEN
    RAISE EXCEPTION 'parent_role_required';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = v_student
      AND role IN ('student', 'both', 'student_parent', 'all')
      AND active = true
  ) THEN
    RAISE EXCEPTION 'invalid_or_expired_student_code';
  END IF;

  SELECT count(*) INTO v_student_parent_count
  FROM public.parent_student_links
  WHERE student_user_id = v_student
    AND active = true
    AND parent_user_id <> v_parent;
  IF v_student_parent_count >= 2 THEN
    RAISE EXCEPTION 'student_parent_limit_reached';
  END IF;

  SELECT count(*) INTO v_parent_count
  FROM public.parent_student_links
  WHERE parent_user_id = v_parent
    AND active = true
    AND student_user_id <> v_student;
  IF v_parent_count >= 4 THEN
    RAISE EXCEPTION 'parent_child_limit_reached';
  END IF;

  INSERT INTO public.parent_student_links (
    parent_user_id, student_user_id, relationship, active
  )
  VALUES (v_parent, v_student, v_relationship, true)
  ON CONFLICT (parent_user_id, student_user_id)
  DO UPDATE SET relationship = EXCLUDED.relationship, active = true
  RETURNING * INTO v_link;

  UPDATE public.family_link_codes
  SET used_at = clock_timestamp(),
      used_by_parent_user_id = v_parent
  WHERE id = v_code_id
    AND used_at IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid_or_expired_student_code';
  END IF;

  RETURN v_link;
END;
$function$;

REVOKE ALL ON FUNCTION public.link_parent_to_student(text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.link_parent_to_student(text, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.complete_pending_parent_registration()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_email text;
  v_name text;
  v_code text;
  v_relationship text;
  v_profile_id uuid;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'not_authorized';
  END IF;

  -- Serialize retries so a second request observes the cleared metadata after
  -- the first successful redemption rather than racing on a consumed code.
  SELECT lower(u.email),
         COALESCE(u.raw_user_meta_data ->> 'full_name', ''),
         upper(trim(u.raw_user_meta_data ->> 'pending_student_code')),
         COALESCE(u.raw_user_meta_data ->> 'pending_relationship', 'Padre')
    INTO v_email, v_name, v_code, v_relationship
  FROM auth.users AS u
  WHERE u.id = v_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid_parent_registration';
  END IF;
  IF v_code IS NULL OR v_code = '' THEN
    RETURN;
  END IF;
  IF v_code !~ '^QB-(?:[A-F0-9]{8}|[A-F0-9]{16}) OR v_name = '' OR v_email IS NULL THEN
    RAISE EXCEPTION 'invalid_parent_registration';
  END IF;

  INSERT INTO public.profiles AS existing (id, email, full_name, role)
  VALUES (v_user_id, v_email, v_name, 'parent')
  ON CONFLICT (id) DO UPDATE
    SET email = EXCLUDED.email,
        full_name = EXCLUDED.full_name,
        role = CASE WHEN existing.role = 'both' THEN 'both' ELSE 'parent' END,
        updated_at = clock_timestamp()
    WHERE existing.role IN ('parent', 'both')
  RETURNING id INTO v_profile_id;

  IF v_profile_id IS NULL THEN
    RAISE EXCEPTION 'parent_profile_role_conflict';
  END IF;

  PERFORM public.link_parent_to_student(v_code, v_relationship);

  UPDATE auth.users
  SET raw_user_meta_data = COALESCE(raw_user_meta_data, '{}'::jsonb)
      - 'pending_student_code' - 'pending_relationship',
      updated_at = clock_timestamp()
  WHERE id = v_user_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.complete_pending_parent_registration()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_pending_parent_registration()
  TO authenticated;

COMMENT ON FUNCTION public.link_parent_to_student(text, text) IS
  'Authenticated, transactional family-code redemption. Locks both account rows to serialize family limits and consumes a valid code exactly once.';
COMMENT ON FUNCTION public.complete_pending_parent_registration() IS
  'Completes a pending parent signup atomically. Invalid/expired codes or link failures roll back the profile write and preserve pending metadata for authenticated retry.';
 THEN
    RAISE EXCEPTION 'invalid_or_expired_student_code';
  END IF;

  SELECT id, student_user_id
    INTO v_code_id, v_student
  FROM public.family_link_codes
  WHERE code = upper(trim(p_student_code))
    AND used_at IS NULL
    AND expires_at > clock_timestamp()
  FOR UPDATE;

  IF v_code_id IS NULL THEN
    RAISE EXCEPTION 'invalid_or_expired_student_code';
  END IF;
  IF v_student = v_parent THEN
    RAISE EXCEPTION 'invalid_family_link';
  END IF;

  -- Serialize all redemptions involving either account. Locking the code row
  -- alone does not prevent two different codes for one student from exceeding
  -- the family limit, or one parent from exceeding the child limit.
  PERFORM p.id
  FROM public.profiles AS p
  WHERE p.id IN (v_parent, v_student)
  ORDER BY p.id
  FOR UPDATE;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = v_parent
      AND role IN ('parent', 'both', 'student_parent', 'all')
      AND active = true
  ) THEN
    RAISE EXCEPTION 'parent_role_required';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = v_student
      AND role IN ('student', 'both', 'student_parent', 'all')
      AND active = true
  ) THEN
    RAISE EXCEPTION 'invalid_or_expired_student_code';
  END IF;

  SELECT count(*) INTO v_student_parent_count
  FROM public.parent_student_links
  WHERE student_user_id = v_student
    AND active = true
    AND parent_user_id <> v_parent;
  IF v_student_parent_count >= 2 THEN
    RAISE EXCEPTION 'student_parent_limit_reached';
  END IF;

  SELECT count(*) INTO v_parent_count
  FROM public.parent_student_links
  WHERE parent_user_id = v_parent
    AND active = true
    AND student_user_id <> v_student;
  IF v_parent_count >= 4 THEN
    RAISE EXCEPTION 'parent_child_limit_reached';
  END IF;

  INSERT INTO public.parent_student_links (
    parent_user_id, student_user_id, relationship, active
  )
  VALUES (v_parent, v_student, v_relationship, true)
  ON CONFLICT (parent_user_id, student_user_id)
  DO UPDATE SET relationship = EXCLUDED.relationship, active = true
  RETURNING * INTO v_link;

  UPDATE public.family_link_codes
  SET used_at = clock_timestamp(),
      used_by_parent_user_id = v_parent
  WHERE id = v_code_id
    AND used_at IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid_or_expired_student_code';
  END IF;

  RETURN v_link;
END;
$function$;

REVOKE ALL ON FUNCTION public.link_parent_to_student(text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.link_parent_to_student(text, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.complete_pending_parent_registration()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_email text;
  v_name text;
  v_code text;
  v_relationship text;
  v_profile_id uuid;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'not_authorized';
  END IF;

  -- Serialize retries so a second request observes the cleared metadata after
  -- the first successful redemption rather than racing on a consumed code.
  SELECT lower(u.email),
         COALESCE(u.raw_user_meta_data ->> 'full_name', ''),
         upper(trim(u.raw_user_meta_data ->> 'pending_student_code')),
         COALESCE(u.raw_user_meta_data ->> 'pending_relationship', 'Padre')
    INTO v_email, v_name, v_code, v_relationship
  FROM auth.users AS u
  WHERE u.id = v_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid_parent_registration';
  END IF;
  IF v_code IS NULL OR v_code = '' THEN
    RETURN;
  END IF;
  IF v_code !~ '^QB-[A-Z0-9]{8}$' OR v_name = '' OR v_email IS NULL THEN
    RAISE EXCEPTION 'invalid_parent_registration';
  END IF;

  INSERT INTO public.profiles AS existing (id, email, full_name, role)
  VALUES (v_user_id, v_email, v_name, 'parent')
  ON CONFLICT (id) DO UPDATE
    SET email = EXCLUDED.email,
        full_name = EXCLUDED.full_name,
        role = CASE WHEN existing.role = 'both' THEN 'both' ELSE 'parent' END,
        updated_at = clock_timestamp()
    WHERE existing.role IN ('parent', 'both')
  RETURNING id INTO v_profile_id;

  IF v_profile_id IS NULL THEN
    RAISE EXCEPTION 'parent_profile_role_conflict';
  END IF;

  PERFORM public.link_parent_to_student(v_code, v_relationship);

  UPDATE auth.users
  SET raw_user_meta_data = COALESCE(raw_user_meta_data, '{}'::jsonb)
      - 'pending_student_code' - 'pending_relationship',
      updated_at = clock_timestamp()
  WHERE id = v_user_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.complete_pending_parent_registration()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_pending_parent_registration()
  TO authenticated;

COMMENT ON FUNCTION public.link_parent_to_student(text, text) IS
  'Authenticated, transactional family-code redemption. Locks both account rows to serialize family limits and consumes a valid code exactly once.';
COMMENT ON FUNCTION public.complete_pending_parent_registration() IS
  'Completes a pending parent signup atomically. Invalid/expired codes or link failures roll back the profile write and preserve pending metadata for authenticated retry.';
 OR v_name = '' OR v_email IS NULL THEN
    RAISE EXCEPTION 'invalid_parent_registration';
  END IF;

  INSERT INTO public.profiles AS existing (id, email, full_name, role)
  VALUES (v_user_id, v_email, v_name, 'parent')
  ON CONFLICT (id) DO UPDATE
    SET email = EXCLUDED.email,
        full_name = EXCLUDED.full_name,
        role = CASE WHEN existing.role = 'both' THEN 'both' ELSE 'parent' END,
        updated_at = clock_timestamp()
    WHERE existing.role IN ('parent', 'both')
  RETURNING id INTO v_profile_id;

  IF v_profile_id IS NULL THEN
    RAISE EXCEPTION 'parent_profile_role_conflict';
  END IF;

  PERFORM public.link_parent_to_student(v_code, v_relationship);

  UPDATE auth.users
  SET raw_user_meta_data = COALESCE(raw_user_meta_data, '{}'::jsonb)
      - 'pending_student_code' - 'pending_relationship',
      updated_at = clock_timestamp()
  WHERE id = v_user_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.complete_pending_parent_registration()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_pending_parent_registration()
  TO authenticated;

COMMENT ON FUNCTION public.link_parent_to_student(text, text) IS
  'Authenticated, transactional family-code redemption. Locks both account rows to serialize family limits and consumes a valid code exactly once.';
COMMENT ON FUNCTION public.complete_pending_parent_registration() IS
  'Completes a pending parent signup atomically. Invalid/expired codes or link failures roll back the profile write and preserve pending metadata for authenticated retry.';
 THEN
    RAISE EXCEPTION 'invalid_or_expired_student_code';
  END IF;

  SELECT id, student_user_id
    INTO v_code_id, v_student
  FROM public.family_link_codes
  WHERE code = upper(trim(p_student_code))
    AND used_at IS NULL
    AND expires_at > clock_timestamp()
  FOR UPDATE;

  IF v_code_id IS NULL THEN
    RAISE EXCEPTION 'invalid_or_expired_student_code';
  END IF;
  IF v_student = v_parent THEN
    RAISE EXCEPTION 'invalid_family_link';
  END IF;

  -- Serialize all redemptions involving either account. Locking the code row
  -- alone does not prevent two different codes for one student from exceeding
  -- the family limit, or one parent from exceeding the child limit.
  PERFORM p.id
  FROM public.profiles AS p
  WHERE p.id IN (v_parent, v_student)
  ORDER BY p.id
  FOR UPDATE;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = v_parent
      AND role IN ('parent', 'both', 'student_parent', 'all')
      AND active = true
  ) THEN
    RAISE EXCEPTION 'parent_role_required';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = v_student
      AND role IN ('student', 'both', 'student_parent', 'all')
      AND active = true
  ) THEN
    RAISE EXCEPTION 'invalid_or_expired_student_code';
  END IF;

  SELECT count(*) INTO v_student_parent_count
  FROM public.parent_student_links
  WHERE student_user_id = v_student
    AND active = true
    AND parent_user_id <> v_parent;
  IF v_student_parent_count >= 2 THEN
    RAISE EXCEPTION 'student_parent_limit_reached';
  END IF;

  SELECT count(*) INTO v_parent_count
  FROM public.parent_student_links
  WHERE parent_user_id = v_parent
    AND active = true
    AND student_user_id <> v_student;
  IF v_parent_count >= 4 THEN
    RAISE EXCEPTION 'parent_child_limit_reached';
  END IF;

  INSERT INTO public.parent_student_links (
    parent_user_id, student_user_id, relationship, active
  )
  VALUES (v_parent, v_student, v_relationship, true)
  ON CONFLICT (parent_user_id, student_user_id)
  DO UPDATE SET relationship = EXCLUDED.relationship, active = true
  RETURNING * INTO v_link;

  UPDATE public.family_link_codes
  SET used_at = clock_timestamp(),
      used_by_parent_user_id = v_parent
  WHERE id = v_code_id
    AND used_at IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid_or_expired_student_code';
  END IF;

  RETURN v_link;
END;
$function$;

REVOKE ALL ON FUNCTION public.link_parent_to_student(text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.link_parent_to_student(text, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.complete_pending_parent_registration()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_email text;
  v_name text;
  v_code text;
  v_relationship text;
  v_profile_id uuid;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'not_authorized';
  END IF;

  -- Serialize retries so a second request observes the cleared metadata after
  -- the first successful redemption rather than racing on a consumed code.
  SELECT lower(u.email),
         COALESCE(u.raw_user_meta_data ->> 'full_name', ''),
         upper(trim(u.raw_user_meta_data ->> 'pending_student_code')),
         COALESCE(u.raw_user_meta_data ->> 'pending_relationship', 'Padre')
    INTO v_email, v_name, v_code, v_relationship
  FROM auth.users AS u
  WHERE u.id = v_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid_parent_registration';
  END IF;
  IF v_code IS NULL OR v_code = '' THEN
    RETURN;
  END IF;
  IF v_code !~ '^QB-[A-Z0-9]{8}$' OR v_name = '' OR v_email IS NULL THEN
    RAISE EXCEPTION 'invalid_parent_registration';
  END IF;

  INSERT INTO public.profiles AS existing (id, email, full_name, role)
  VALUES (v_user_id, v_email, v_name, 'parent')
  ON CONFLICT (id) DO UPDATE
    SET email = EXCLUDED.email,
        full_name = EXCLUDED.full_name,
        role = CASE WHEN existing.role = 'both' THEN 'both' ELSE 'parent' END,
        updated_at = clock_timestamp()
    WHERE existing.role IN ('parent', 'both')
  RETURNING id INTO v_profile_id;

  IF v_profile_id IS NULL THEN
    RAISE EXCEPTION 'parent_profile_role_conflict';
  END IF;

  PERFORM public.link_parent_to_student(v_code, v_relationship);

  UPDATE auth.users
  SET raw_user_meta_data = COALESCE(raw_user_meta_data, '{}'::jsonb)
      - 'pending_student_code' - 'pending_relationship',
      updated_at = clock_timestamp()
  WHERE id = v_user_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.complete_pending_parent_registration()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_pending_parent_registration()
  TO authenticated;

COMMENT ON FUNCTION public.link_parent_to_student(text, text) IS
  'Authenticated, transactional family-code redemption. Locks both account rows to serialize family limits and consumes a valid code exactly once.';
COMMENT ON FUNCTION public.complete_pending_parent_registration() IS
  'Completes a pending parent signup atomically. Invalid/expired codes or link failures roll back the profile write and preserve pending metadata for authenticated retry.';
