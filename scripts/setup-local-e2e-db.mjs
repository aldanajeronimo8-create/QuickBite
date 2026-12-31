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
  parsedDatabaseUrl.port !== '54322' ||
  parsedDatabaseUrl.pathname !== '/postgres' ||
  decodeURIComponent(parsedDatabaseUrl.username) !== 'postgres'
) {
  throw new Error(
    'Refusing to apply E2E migrations outside local Supabase at 127.0.0.1:54322/postgres.',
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

  if (filename === '20260902123624_harden_function_api_permissions_and_search_paths_v3.sql') {
    prepared = prepared.replace(
      /((?:GRANT|REVOKE)\s+[^;]*?\s+ON\s+FUNCTION\s+(public\.[A-Za-z0-9_]+\s*\([^;]*?\))\s+(?:TO|FROM)\s+[^;]+;)/gi,
      (_match, statement, signature) => {
        const escapedStatement = statement.replaceAll("'", "''");
        return `DO $$ BEGIN IF to_regprocedure('${signature}') IS NOT NULL THEN EXECUTE '${escapedStatement}'; END IF; END $$;`;
      },
    );
    prepared = prepared.replace(
      /(ALTER\s+FUNCTION\s+(public\.[A-Za-z0-9_]+\s*\([^;]*?\))\s+SET\s+[^;]+;)/gi,
      (_match, statement, signature) => {
        const escapedStatement = statement.replaceAll("'", "''");
        return `DO $$ BEGIN IF to_regprocedure('${signature}') IS NOT NULL THEN EXECUTE '${escapedStatement}'; END IF; END $$;`;
      },
    );
  }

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

  if (filename === '20260903043243_connect_rate_limit_hook_and_disable_legacy_password_rpcs.sql') {
    prepared = prepared.replace(
      /((?:GRANT|REVOKE)\s+[^;]*?\s+ON\s+FUNCTION\s+(public\.[A-Za-z0-9_]+\s*\([^;]*?\))\s+(?:TO|FROM)\s+[^;]+;)/gi,
      (_match, statement, signature) => {
        const escapedStatement = statement.replaceAll("'", "''");
        return `DO $$ BEGIN IF to_regprocedure('${signature}') IS NOT NULL THEN EXECUTE '${escapedStatement}'; END IF; END $$;`;
      },
    );
  }

  if (filename === '20260903043605_phase2_security_hardening.sql') {
    prepared = prepared
      .replace(
        /((?:GRANT|REVOKE)\s+[^;]*?\s+ON\s+FUNCTION\s+(public\.[A-Za-z0-9_]+\s*\([^;]*?\))\s+(?:TO|FROM)\s+[^;]+;)/gi,
        (_match, statement, signature) => {
          const escapedStatement = statement.replaceAll("'", "''");
          return `DO $$ BEGIN IF to_regprocedure('${signature}') IS NOT NULL THEN EXECUTE '${escapedStatement}'; END IF; END $$;`;
        },
      )
      .replace(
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

  if (filename === '20260903043736_phase2_cleanup_anon_rpc_warnings.sql') {
    prepared = prepared.replace(
      /((?:GRANT|REVOKE)\s+[^;]*?\s+ON\s+FUNCTION\s+(public\.[A-Za-z0-9_]+\s*\([^;]*?\))\s+(?:TO|FROM)\s+[^;]+;)/gi,
      (_match, statement, signature) => {
        const escapedStatement = statement.replaceAll("'", "''");
        return `DO $$ BEGIN IF to_regprocedure('${signature}') IS NOT NULL THEN EXECUTE '${escapedStatement}'; END IF; END $$;`;
      },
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

  const seed = await readFile(path.join(projectRoot, 'supabase', 'seed.sql'), 'utf8');
  await client.query(seed);
  console.log(
    `Applied ${orderedMigrationFiles.length} local migrations and synthetic E2E seed data.`,
  );
} finally {
  await client.end();
}
