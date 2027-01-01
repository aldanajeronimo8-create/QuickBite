-- PostgREST runs db_pre_request after impersonating the request's JWT role.
-- Keep the SECURITY DEFINER hook outside the exposed Data API schemas while
-- granting the roles that PostgREST may use enough access to invoke it.
CREATE SCHEMA IF NOT EXISTS quickbite_private;

REVOKE ALL ON SCHEMA quickbite_private
FROM PUBLIC, authenticator, anon, authenticated, service_role;
GRANT USAGE ON SCHEMA quickbite_private
TO authenticator, anon, authenticated, service_role;

ALTER FUNCTION public.db_pre_request() SET SCHEMA quickbite_private;
ALTER FUNCTION quickbite_private.db_pre_request()
SET search_path = pg_catalog, public;

REVOKE ALL ON FUNCTION quickbite_private.db_pre_request()
FROM PUBLIC, authenticator, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION quickbite_private.db_pre_request()
TO authenticator, anon, authenticated, service_role;

ALTER ROLE authenticator
SET pgrst.db_pre_request = 'quickbite_private.db_pre_request';
NOTIFY pgrst, 'reload config';
