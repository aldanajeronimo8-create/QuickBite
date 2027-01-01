import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { URL } from 'node:url';

const { Client } = pg;
const databaseUrl = process.env.SUPABASE_LOCAL_DB_URL;
const studentEmail = process.env.PLAYWRIGHT_E2E_EMAIL?.trim().toLowerCase();
const parentEmail = process.env.PLAYWRIGHT_PARENT_EMAIL?.trim().toLowerCase();
const adminEmail = process.env.PLAYWRIGHT_ADMIN_EMAIL?.trim().toLowerCase();

if (!databaseUrl) throw new Error('SUPABASE_LOCAL_DB_URL is required.');
const parsedUrl = new URL(databaseUrl);
if (
  !['127.0.0.1', 'localhost', '::1'].includes(parsedUrl.hostname) ||
  !/^\d{1,5}$/.test(parsedUrl.port) ||
  Number(parsedUrl.port) < 1 ||
  Number(parsedUrl.port) > 65535 ||
  parsedUrl.pathname !== '/postgres'
) {
  throw new Error('Refusing to run multi-school RLS tests outside a loopback local Supabase postgres database.');
}
if (!studentEmail || !parentEmail || !adminEmail || new Set([studentEmail, parentEmail, adminEmail]).size !== 3) {
  throw new Error('Three distinct synthetic E2E student, parent, and admin emails are required.');
}

const client = new Client({ connectionString: databaseUrl });
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};

try {
  await client.connect();
  await client.query('BEGIN');

  const identities = await client.query(
    'SELECT id, lower(email) AS email FROM public.profiles WHERE lower(email) = ANY($1::text[])',
    [[studentEmail, parentEmail, adminEmail]],
  );
  const userByEmail = new Map(identities.rows.map((row) => [row.email, row.id]));
  const studentId = userByEmail.get(studentEmail);
  const parentId = userByEmail.get(parentEmail);
  const adminId = userByEmail.get(adminEmail);
  assert(studentId, 'Synthetic E2E student profile was not found.');
  assert(parentId, 'Synthetic E2E parent profile was not found.');
  assert(adminId, 'Synthetic E2E admin profile was not found.');

  const schoolA = randomUUID();
  const schoolB = randomUUID();
  await client.query(
    'INSERT INTO public.schools (id, name, slug) VALUES ($1, $2, $3), ($4, $5, $6)',
    [schoolA, 'E2E Colegio A', `e2e-a-${schoolA.slice(0, 8)}`, schoolB, 'E2E Colegio B', `e2e-b-${schoolB.slice(0, 8)}`],
  );
  await client.query(
    'INSERT INTO public.school_memberships (school_id, user_id, role) VALUES ($1, $2, $3), ($4, $5, $6), ($1, $7, $8)',
    [schoolA, studentId, 'student', schoolB, parentId, 'parent', adminId, 'school_admin'],
  );

  await client.query('SET LOCAL ROLE authenticated');
  await client.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [studentId]);
  await client.query(
    "SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true)",
    [studentId],
  );

  const studentSchools = await client.query('SELECT id FROM public.schools ORDER BY id');
  assert(studentSchools.rowCount === 1 && studentSchools.rows[0].id === schoolA,
    'Student from school A can see another school or cannot see its own school.');
  const studentMemberships = await client.query('SELECT school_id, role FROM public.school_memberships');
  assert(studentMemberships.rowCount === 1
    && studentMemberships.rows[0].school_id === schoolA
    && studentMemberships.rows[0].role === 'student',
  'Student can see a membership belonging to another school/user.');
  const studentCrossSchool = await client.query(
    'SELECT count(*)::int AS count FROM public.school_memberships WHERE school_id = $1',
    [schoolB],
  );
  assert(studentCrossSchool.rows[0].count === 0, 'Student can read school B membership rows.');

  const studentAuthorization = await client.query(
    'SELECT public.has_active_school_membership($1, ARRAY[\'student\']) AS own_school, public.has_active_school_membership($2, NULL) AS other_school, public.has_active_school_membership($1, ARRAY[\'parent\']) AS wrong_role',
    [schoolA, schoolB],
  );
  assert(studentAuthorization.rows[0].own_school === true,
    'Student membership helper rejected the student\'s own active school.');
  assert(studentAuthorization.rows[0].other_school === false,
    'Student membership helper authorized a different school.');
  assert(studentAuthorization.rows[0].wrong_role === false,
    'Student membership helper accepted a role the student does not hold.');

  await client.query('RESET ROLE');
  await client.query('SET LOCAL ROLE authenticated');
  await client.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [parentId]);
  await client.query(
    "SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true)",
    [parentId],
  );

  const parentSchools = await client.query('SELECT id FROM public.schools ORDER BY id');
  assert(parentSchools.rowCount === 1 && parentSchools.rows[0].id === schoolB,
    'Parent from school B can see another school or cannot see its own school.');
  const parentMemberships = await client.query('SELECT school_id, role FROM public.school_memberships');
  assert(parentMemberships.rowCount === 1
    && parentMemberships.rows[0].school_id === schoolB
    && parentMemberships.rows[0].role === 'parent',
  'Parent can see a membership belonging to another school/user.');

  const parentAuthorization = await client.query(
    'SELECT public.has_active_school_membership($1, ARRAY[\'parent\']) AS own_school, public.has_active_school_membership($2, NULL) AS other_school, public.has_active_school_membership($1, ARRAY[\'school_admin\']) AS wrong_role',
    [schoolB, schoolA],
  );
  assert(parentAuthorization.rows[0].own_school === true,
    'Parent membership helper rejected the parent\'s own active school.');
  assert(parentAuthorization.rows[0].other_school === false,
    'Parent membership helper authorized a different school.');
  assert(parentAuthorization.rows[0].wrong_role === false,
    'Parent membership helper accepted a role the parent does not hold.');

  await client.query('RESET ROLE');
  await client.query('SET LOCAL ROLE authenticated');
  await client.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [adminId]);
  await client.query(
    "SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true)",
    [adminId],
  );

  const adminSchools = await client.query('SELECT id FROM public.schools ORDER BY id');
  assert(adminSchools.rowCount === 1 && adminSchools.rows[0].id === schoolA,
    'School admin from school A can see another school or cannot see its own school.');
  const adminMemberships = await client.query('SELECT school_id, role FROM public.school_memberships');
  assert(adminMemberships.rowCount === 1
    && adminMemberships.rows[0].school_id === schoolA
    && adminMemberships.rows[0].role === 'school_admin',
  'School admin can see a membership belonging to another school/user.');

  // An active membership must not keep a suspended or archived tenant accessible.
  await client.query('RESET ROLE');
  await client.query("UPDATE public.schools SET status = 'suspended' WHERE id = $1", [schoolB]);
  await client.query('SET LOCAL ROLE authenticated');
  await client.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [parentId]);
  await client.query(
    "SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true)",
    [parentId],
  );
  const suspendedSchoolRows = await client.query('SELECT id FROM public.schools');
  assert(suspendedSchoolRows.rowCount === 0,
    'Parent can still discover a suspended school.');
  const suspendedSchoolAuthorization = await client.query(
    'SELECT public.has_active_school_membership($1, ARRAY[\\'parent\\']) AS allowed',
    [schoolB],
  );
  assert(suspendedSchoolAuthorization.rows[0].allowed === false,
    'An active membership incorrectly authorizes access to a suspended school.');
  await client.query('RESET ROLE');
  await client.query("UPDATE public.schools SET status = 'active' WHERE id = $1", [schoolB]);

  const adminAuthorization = await client.query(
    'SELECT public.has_active_school_membership($1, ARRAY[\'school_admin\']) AS own_school, public.has_active_school_membership($2, NULL) AS other_school, public.has_active_school_membership($1, ARRAY[\'staff\']) AS wrong_role',
    [schoolA, schoolB],
  );
  assert(adminAuthorization.rows[0].own_school === true,
    'School admin membership helper rejected the admin\'s own active school.');
  assert(adminAuthorization.rows[0].other_school === false,
    'School admin membership helper authorized a different school.');
  assert(adminAuthorization.rows[0].wrong_role === false,
    'School admin membership helper accepted a role the admin does not hold.');

  const writePrivileges = await client.query(
    "SELECT " +
      "has_table_privilege('authenticated', 'public.schools', 'INSERT') OR " +
      "has_table_privilege('authenticated', 'public.schools', 'UPDATE') OR " +
      "has_table_privilege('authenticated', 'public.schools', 'DELETE') AS can_write_schools, " +
      "has_table_privilege('authenticated', 'public.school_memberships', 'INSERT') OR " +
      "has_table_privilege('authenticated', 'public.school_memberships', 'UPDATE') OR " +
      "has_table_privilege('authenticated', 'public.school_memberships', 'DELETE') AS can_write_memberships",
  );
  assert(!writePrivileges.rows[0].can_write_schools && !writePrivileges.rows[0].can_write_memberships,
    'Browser role unexpectedly has direct INSERT, UPDATE, or DELETE access to school tenancy tables.');

  const functionPrivileges = await client.query(
    "SELECT has_function_privilege('anon', 'public.has_active_school_membership(uuid,text[])', 'EXECUTE') AS anon_can_execute, has_function_privilege('authenticated', 'public.has_active_school_membership(uuid,text[])', 'EXECUTE') AS authenticated_can_execute, CASE WHEN to_regprocedure('public.validate_student_link_code(text)') IS NULL THEN false ELSE has_function_privilege('anon', 'public.validate_student_link_code(text)', 'EXECUTE') END AS anon_can_validate_parent_code, CASE WHEN to_regprocedure('public.validate_student_link_code(text)') IS NULL THEN false ELSE has_function_privilege('authenticated', 'public.validate_student_link_code(text)', 'EXECUTE') END AS authenticated_can_validate_parent_code, has_function_privilege('anon', 'public.link_parent_to_student(text,text)', 'EXECUTE') AS anon_can_link_parent, has_function_privilege('authenticated', 'public.link_parent_to_student(text,text)', 'EXECUTE') AS authenticated_can_link_parent, has_function_privilege('anon', 'public.complete_pending_parent_registration()', 'EXECUTE') AS anon_can_complete_parent, has_function_privilege('authenticated', 'public.complete_pending_parent_registration()', 'EXECUTE') AS authenticated_can_complete_parent, has_function_privilege('anon', 'public.complete_parent_registration(text,text)', 'EXECUTE') AS anon_can_complete_parent_direct, has_function_privilege('authenticated', 'public.complete_parent_registration(text,text)', 'EXECUTE') AS authenticated_can_complete_parent_direct, has_function_privilege('anon', 'public.get_or_create_student_code(boolean,uuid)', 'EXECUTE') AS anon_can_generate_student_code, has_function_privilege('authenticated', 'public.get_or_create_student_code(boolean,uuid)', 'EXECUTE') AS authenticated_can_generate_student_code",
  );
  assert(!functionPrivileges.rows[0].anon_can_execute && functionPrivileges.rows[0].authenticated_can_execute,
    'School membership helper execute grants are not restricted to authenticated users.');
  assert(!functionPrivileges.rows[0].anon_can_validate_parent_code && !functionPrivileges.rows[0].authenticated_can_validate_parent_code,
    'Student link-code validation remains executable by a browser role; the code-enumeration oracle must be closed.');
  assert(!functionPrivileges.rows[0].anon_can_link_parent && functionPrivileges.rows[0].authenticated_can_link_parent,
    'Family-code redemption must be callable only by authenticated users.');
  assert(!functionPrivileges.rows[0].anon_can_complete_parent && functionPrivileges.rows[0].authenticated_can_complete_parent,
    'Pending parent registration completion must be callable only by authenticated users.');
  assert(!functionPrivileges.rows[0].anon_can_complete_parent_direct && functionPrivileges.rows[0].authenticated_can_complete_parent_direct,
    'Direct parent registration completion must be callable only by authenticated users.');
  assert(!functionPrivileges.rows[0].anon_can_generate_student_code && functionPrivileges.rows[0].authenticated_can_generate_student_code,
    'Student family-code generation must be callable only by authenticated users.');

  await client.query("SELECT set_config('request.jwt.claim.sub', '', true)");
  await client.query("SELECT set_config('request.jwt.claims', '{\"role\":\"authenticated\"}', true)");
  const unauthenticatedResult = await client.query(
    'SELECT public.has_active_school_membership($1, NULL) AS allowed',
    [schoolA],
  );
  assert(unauthenticatedResult.rows[0].allowed === false,
    'School membership helper authorized a request without an authenticated user id.');

  console.log('Multi-school RLS and authorization passed: school A/B isolation, role scoping, unauthenticated denial, and browser write denial.');
} finally {
  try {
    await client.query('ROLLBACK');
  } catch {
    // The transaction may already have ended after a failed connection.
  }
  await client.end();
}
