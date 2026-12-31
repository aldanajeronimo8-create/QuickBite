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

// This historical migration is timestamped after the first loyalty migration,
// even though loyalty adds a constraint to the notifications table it creates.
const earlyDependencyMigrations = ['20260829201853_order_status_notifications.sql'];
const initialSchemaBoundary = '20260709000003_admin_product_crud_and_password.sql';
const initialSchemaBoundaryIndex = migrationFiles.indexOf(initialSchemaBoundary);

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
    const sql = await readFile(path.join(migrationsDirectory, filename), 'utf8');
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
