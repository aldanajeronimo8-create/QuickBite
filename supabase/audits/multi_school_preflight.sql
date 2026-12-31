-- Ritena multi-school preflight inventory.
-- READ ONLY: safe to run against production for metadata inspection or locally.
-- This file deliberately contains no DDL, DML, role changes, or policy changes.

-- 1) Public tables: RLS state, forced RLS, and policy counts.
SELECT
  t.tablename AS table_name,
  c.relrowsecurity AS rls_enabled,
  c.relforcerowsecurity AS force_rls,
  COUNT(p.policyname)::integer AS policy_count
FROM pg_tables AS t
JOIN pg_class AS c ON c.relname = t.tablename
JOIN pg_namespace AS n ON n.oid = c.relnamespace AND n.nspname = t.schemaname
LEFT JOIN pg_policies AS p
  ON p.schemaname = t.schemaname AND p.tablename = t.tablename
WHERE t.schemaname = 'public'
GROUP BY t.tablename, c.relrowsecurity, c.relforcerowsecurity
ORDER BY t.tablename;

-- 2) Existing tenant-key coverage (expected to be empty before tenant rollout).
SELECT table_name, column_name, data_type, is_nullable
FROM information_schema.columns
WHERE table_schema = 'public'
  AND column_name IN ('school_id', 'tenant_id', 'organization_id')
ORDER BY table_name, column_name;

-- 3) RLS policies. Review both USING and WITH CHECK, not just policy names.
SELECT schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check
FROM pg_policies
WHERE schemaname = 'public'
ORDER BY tablename, cmd, policyname;

-- 4) Exposed SECURITY DEFINER functions and their grants/search_path.
-- An EXECUTE grant is not automatically a vulnerability: inspect the function
-- body for caller authorization and the least-privilege requirements.
SELECT
  p.oid::regprocedure AS function_signature,
  p.proconfig AS function_settings,
  has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_can_execute,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_can_execute,
  has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role_can_execute,
  pg_get_functiondef(p.oid) AS definition
FROM pg_proc AS p
JOIN pg_namespace AS n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.prokind = 'f'
  AND p.prosecdef
ORDER BY p.proname, p.oid::regprocedure::text;

-- 5) Views and whether security_invoker is enabled.
SELECT
  c.relname AS view_name,
  c.reloptions,
  pg_get_viewdef(c.oid, true) AS definition
FROM pg_class AS c
JOIN pg_namespace AS n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind IN ('v', 'm')
ORDER BY c.relname;

-- 6) Trigger inventory. Trigger functions must be reviewed for tenant context.
SELECT
  event_object_table AS table_name,
  trigger_name,
  event_manipulation,
  action_timing,
  action_statement
FROM information_schema.triggers
WHERE trigger_schema = 'public'
ORDER BY event_object_table, trigger_name, event_manipulation;

-- 7) Foreign keys. Tenant rollout must preserve same-school parent/child links.
SELECT
  conrelid::regclass AS source_table,
  conname AS constraint_name,
  confrelid::regclass AS referenced_table,
  pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE contype = 'f'
  AND connamespace = 'public'::regnamespace
ORDER BY conrelid::regclass::text, conname;

-- 8) Summary counts for audit snapshots.
SELECT jsonb_build_object(
  'public_tables', (SELECT count(*) FROM pg_tables WHERE schemaname = 'public'),
  'public_views', (SELECT count(*) FROM pg_views WHERE schemaname = 'public'),
  'public_policies', (SELECT count(*) FROM pg_policies WHERE schemaname = 'public'),
  'public_triggers', (SELECT count(*) FROM information_schema.triggers WHERE trigger_schema = 'public'),
  'public_functions', (
    SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prokind = 'f'
  ),
  'public_security_definer_functions', (
    SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prokind = 'f' AND p.prosecdef
  ),
  'tables_without_tenant_key', (
    SELECT count(*) FROM pg_tables t
    WHERE t.schemaname = 'public'
      AND NOT EXISTS (
        SELECT 1 FROM information_schema.columns c
        WHERE c.table_schema = 'public' AND c.table_name = t.tablename
          AND c.column_name IN ('school_id', 'tenant_id', 'organization_id')
      )
  )
) AS preflight_summary;
