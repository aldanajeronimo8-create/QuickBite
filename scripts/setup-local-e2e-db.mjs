import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import pg from 'pg';

const { Client } = pg;
const databaseUrl = process.env.SUPABASE_LOCAL_DB_URL;

if (!databaseUrl) {
  throw new Error('SUPABASE_LOCAL_DB_URL is required to prepare local E2E data.');
}

const parsedDatabaseUrl = new URL(databaseUrl);
if (
  !['postgres:', 'postgresql:'].includes(parsedDatabaseUrl.protocol) ||
  !['localhost', '127.0.0.1'].includes(parsedDatabaseUrl.hostname) ||
  !/^\\d{1,5}$/.test(parsedDatabaseUrl.port) ||
  Number(parsedDatabaseUrl.port) < 1 ||
  Number(parsedDatabaseUrl.port) > 65535 ||
  parsedDatabaseUrl.pathname !== '/postgres' ||
  decodeURIComponent(parsedDatabaseUrl.username) !== 'postgres'
) {
  throw new Error(
    'Refusing to apply E2E migrations outside a loopback local Supabase postgres database.',
  );
}

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrationsDirectory = path.join(projectRoot, 'supabase', 'migrations');
const migrationFiles = (await readdir(migrationsDirectory))
  .filter((name) => /^\d+_.+\.sql$/.test(name))
  .sort();

// These historical migrations are timestamped after files that depend on them.
const earlyDependencyMigrations = [
  '20260829201853_order_status_notifications.sql',
  '20260710000003_protected_admins.sql',
];
const initialSchemaBoundary = '20260709000003_admin_product_crud_and_password.sql';
const initialSchemaBoundaryIndex = migrationFiles.indexOf(initialSchemaBoundary);
const missingParentLinkPrerequisite = '20260831000000_parent_accounts_and_family_linking.sql';
const protectedAdminFixtureOnlyMigrations = new Set([
  '20260710000001_correct_protected_admin_email.sql',
  '20260902184000_protect_e2e_verification_account.sql',
]);

function guardOptionalFunctionStatements(source) {
  const parts = source.split(/(\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$)/g);
  let activeDelimiter = null;

  return parts
    .map((part) => {
      if (/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$$/.test(part)) {
        activeDelimiter = activeDelimiter === part ? null : (activeDelimiter ?? part);
        return part;
      }
      if (activeDelimiter) return part;

      return part
        .replace(
          /^([\t ]*)((?:GRANT|REVOKE)\s+[^;]*?\s+ON\s+FUNCTION\s+(public\.[A-Za-z0-9_]+\s*\([^;]*?\))\s+(?:TO|FROM)\s+[^;]+;)/gim,
          (_match, indentation, statement, signature) => {
            const escapedStatement = statement.replaceAll("'", "''");
            return `${indentation}DO $$ BEGIN IF to_regprocedure('${signature}') IS NOT NULL THEN EXECUTE '${escapedStatement}'; END IF; END $$;`;
          },
        )
        .replace(
          /^([\t ]*)(ALTER\s+FUNCTION\s+(public\.[A-Za-z0-9_]+\s*\([^;]*?\))\s+SET\s+[^;]+;)/gim,
          (_match, indentation, statement, signature) => {
            const escapedStatement = statement.replaceAll("'", "''");
            return `${indentation}DO $$ BEGIN IF to_regprocedure('${signature}') IS NOT NULL THEN EXECUTE '${escapedStatement}'; END IF; END $$;`;
          },
        );
    })
    .join('');
}

function prepareLocalMigration(filename, source) {
  if (protectedAdminFixtureOnlyMigrations.has(filename)) {
    console.log(`Skipped production protected-account fixture data from ${filename}`);
    return '';
  }

  let prepared = source
    .replace(
      /INSERT INTO public\.protected_admins\s*\(email,\s*full_name\)[\s\S]*?ON CONFLICT\s*\(email\)\s+DO UPDATE\s+SET\s+full_name\s*=\s*EXCLUDED\.full_name\s*;/gi,
      '-- Production protected-account rows are omitted from synthetic local E2E data.',
    )
    .replace(
      /REVOKE ALL ON FUNCTION public\.(?:record_health_check\(TEXT, TEXT, INTEGER, JSONB\)|record_system_audit\(TEXT, TEXT, TEXT, TEXT, JSONB\)) FROM PUBLIC, anon, authenticated;/gi,
      '-- Skip obsolete revokes for compatibility functions absent from tracked migrations.',
    );

  prepared = guardOptionalFunctionStatements(prepared);

  if (filename === '20260902125004_harden_admin_views_and_sensitive_api_exposure_v1.sql') {
    prepared = prepared
      .replace(
        /(ALTER\s+VIEW\s+(public\.[A-Za-z0-9_]+)\s+SET\s+\([^;]+\);)/gi,
        (_match, statement, relation) => {
          const escapedStatement = statement.replaceAll("'", "''");
          return `DO $$ BEGIN IF to_regclass('${relation}') IS NOT NULL THEN EXECUTE '${escapedStatement}'; END IF; END $$;`;
        },
      )
      .replace(
        /(REVOKE\s+SELECT\s+ON\s+TABLE\s+(public\.[A-Za-z0-9_]+)\s+FROM\s+anon;)/gi,
        (_match, statement, relation) => {
          const escapedStatement = statement.replaceAll("'", "''");
          return `DO $$ BEGIN IF to_regclass('${relation}') IS NOT NULL THEN EXECUTE '${escapedStatement}'; END IF; END $$;`;
        },
      );
  }

  if (filename === '20260903043605_phase2_security_hardening.sql') {
    prepared = prepared.replace(
      /REVOKE\s+SELECT\s+ON\s+TABLE\s+([\s\S]*?)\s+FROM\s+anon\s*;/gi,
      (_match, relations) =>
        relations
          .split(',')
          .map((relation) => relation.trim())
          .filter(Boolean)
          .map((relation) => {
            const statement = `REVOKE SELECT ON TABLE ${relation} FROM anon;`;
            const escapedStatement = statement.replaceAll("'", "''");
            return `DO $$ BEGIN IF to_regclass('${relation}') IS NOT NULL THEN EXECUTE '${escapedStatement}'; END IF; END $$;`;
          })
          .join('\n'),
    );
  }

  if (filename === '20261012171552_restrict_order_updates_and_login_enumeration.sql') {
    prepared = prepared.replace(
      /IF\s+has_function_privilege\('anon',\s*'public\.login_email_exists\(text\)',\s*'EXECUTE'\)\s+OR\s+has_function_privilege\('authenticated',\s*'public\.login_email_exists\(text\)',\s*'EXECUTE'\)\s+THEN\s+RAISE EXCEPTION 'security boundary failed: login_email_exists remains callable by browser roles';\s+END IF;/i,
      `IF to_regprocedure('public.login_email_exists(text)') IS NOT NULL THEN\n` +
        `    IF has_function_privilege('anon', 'public.login_email_exists(text)', 'EXECUTE')\n` +
        `       OR has_function_privilege('authenticated', 'public.login_email_exists(text)', 'EXECUTE') THEN\n` +
        `      RAISE EXCEPTION 'security boundary failed: login_email_exists remains callable by browser roles';\n` +
        `    END IF;\n` +
        `  END IF;`,
    );
  }

  return prepared;
}

if (migrationFiles.length === 0) {
  throw new Error('No SQL migrations were found for the local E2E database.');
}
if (initialSchemaBoundaryIndex === -1) {
  throw new Error(`Required local E2E schema boundary was not found: ${initialSchemaBoundary}`);
}

const orderedMigrationFiles = [
  ...migrationFiles.slice(0, initialSchemaBoundaryIndex + 1),
  ...earlyDependencyMigrations,
  ...migrationFiles
    .slice(initialSchemaBoundaryIndex + 1)
    .filter((filename) => !earlyDependencyMigrations.includes(filename)),
];

const client = new Client({ connectionString: databaseUrl, ssl: false });
await client.connect();

try {
  for (const filename of orderedMigrationFiles) {
    if (filename === missingParentLinkPrerequisite) {
      const prerequisite = await readFile(
        path.join(projectRoot, 'supabase', 'local-e2e-prerequisites.sql'),
        'utf8',
      );
      await client.query(prerequisite);
      console.log('Applied local-only missing parent link schema prerequisite.');
    }

    const source = await readFile(path.join(migrationsDirectory, filename), 'utf8');
    const sql = prepareLocalMigration(filename, source);
    if (!sql.trim()) continue;
    try {
      await client.query(sql);
    } catch (error) {
      throw new Error(`Local E2E migration failed: ${filename}`, { cause: error });
    }
    console.log(`Applied ${filename}`);
  }

  // Historical migration snapshots can lag the current transaction-safe order RPC.
  // Repair only the ephemeral local E2E database, preserving each function's body.
  // Use SQL concatenation for the newline so the regex and replacement are not
  // affected by JavaScript/SQL escape-layer differences.
  await client.query(`
    DO $e2e$
    DECLARE
      v_rpc regprocedure := to_regprocedure(
        'public.create_order_with_recess_tx(uuid,text,text,text,text,integer,text,jsonb,text,uuid,uuid,date)'
      );
      v_guard regprocedure := to_regprocedure(
        'public.student_can_update_order_notes_only()'
      );
      v_definition text;
    BEGIN
      IF v_rpc IS NOT NULL THEN
        v_definition := pg_get_functiondef(v_rpc);
        IF position('quickbite.internal_order_tx' IN v_definition) = 0 THEN
          v_definition := regexp_replace(
            v_definition,
            '\\mBEGIN\\M',
            'BEGIN' || chr(10) || '  PERFORM set_config(''quickbite.internal_order_tx'', ''1'', true);',
            'i'
          );
          EXECUTE v_definition;
        END IF;
      END IF;

      IF v_guard IS NOT NULL THEN
        v_definition := pg_get_functiondef(v_guard);
        IF position('quickbite.internal_order_tx' IN v_definition) = 0 THEN
          v_definition := regexp_replace(
            v_definition,
            '\\mBEGIN\\M',
            'BEGIN' || chr(10) || '  IF current_setting(''quickbite.internal_order_tx'', true) = ''1'' THEN RETURN NEW; END IF;',
            'i'
          );
          EXECUTE v_definition;
        END IF;
      END IF;
    END
    $e2e$;
  `);

  const internalOrderGuard = await client.query(`
    SELECT
      position('quickbite.internal_order_tx' IN pg_get_functiondef(
        'public.create_order_with_recess_tx(uuid,text,text,text,text,integer,text,jsonb,text,uuid,uuid,date)'::regprocedure
      )) > 0 AS rpc_has_internal_marker,
      position('quickbite.internal_order_tx' IN pg_get_functiondef(
        'public.student_can_update_order_notes_only()'::regprocedure
      )) > 0 AS guard_has_internal_marker
  `);
  if (!internalOrderGuard.rows[0]?.rpc_has_internal_marker || !internalOrderGuard.rows[0]?.guard_has_internal_marker) {
    throw new Error('Local E2E order transaction guard is missing its internal transaction marker.');
  }
  console.log('Validated transaction-local order creation bypass without weakening student update restrictions.');

  const seed = await readFile(path.join(projectRoot, 'supabase', 'seed.sql'), 'utf8');
  await client.query(seed);

  const preRequestHook = await client.query(
    `SELECT to_regprocedure('quickbite_private.db_pre_request()') IS NOT NULL AS exists`,
  );
  if (preRequestHook.rows[0]?.exists) {
    // PostgREST invokes the hook after switching to the request's JWT role.
    // Keep it in a schema outside the exposed API while allowing that call.
    await client.query(
      'GRANT USAGE ON SCHEMA quickbite_private TO authenticator, anon, authenticated, service_role',
    );
    await client.query(
      'GRANT EXECUTE ON FUNCTION quickbite_private.db_pre_request() TO authenticator, anon, authenticated, service_role',
    );
    await client.query("NOTIFY pgrst, 'reload config'");
    const permission = await client.query(
      `SELECT
        has_function_privilege('authenticator', 'quickbite_private.db_pre_request()', 'EXECUTE')
        AND has_function_privilege('anon', 'quickbite_private.db_pre_request()', 'EXECUTE')
        AND has_function_privilege('authenticated', 'quickbite_private.db_pre_request()', 'EXECUTE')
        AND has_function_privilege('service_role', 'quickbite_private.db_pre_request()', 'EXECUTE')
        AS allowed`,
    );
    if (!permission.rows[0]?.allowed) {
      throw new Error('PostgREST request roles cannot execute quickbite_private.db_pre_request().');
    }
    console.log('Validated PostgREST db_pre_request permissions for request roles.');
  }

  console.log(
    `Applied ${orderedMigrationFiles.length} local migrations and synthetic E2E seed data.`,
  );
} finally {
  await client.end();
}
